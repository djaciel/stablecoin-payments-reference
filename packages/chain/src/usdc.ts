import { type Address, type Hex, type Log, type TransactionReceipt, decodeEventLog, getAbiItem, getAddress, parseAbi } from 'viem'
import type { ChainClient } from './clients'

/**
 * Circle's official testnet USDC on Base Sepolia. Any other contract can emit a Transfer with
 * the same shape, so this address is half the settlement check.
 */
export const USDC_ADDRESS: Address = getAddress('0x036CbD53842c5426634e7929541eC2318f3dCF7e')

export const ERC20_ABI = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
])

/** The event every inbound query filters on, pulled out of the ABI so it is written once. */
const TRANSFER_EVENT = getAbiItem({ abi: ERC20_ABI, name: 'Transfer' })

export interface ExpectedTransfer {
  readonly from: Address
  readonly to: Address
  readonly amount: bigint
}

/** A USDC Transfer as the chain recorded it: who, how much, and where to find it again. */
export interface ObservedTransfer {
  readonly from: Address
  readonly to: Address
  readonly amount: bigint
  readonly blockNumber: bigint
  readonly txHash: Hex
  /** Position inside the transaction. With the hash it is the event's unique name. */
  readonly logIndex: number
}

export interface TransferQuery {
  /** Every address being watched. One request covers all of them, not one request each. */
  readonly addresses: readonly Address[]
  readonly fromBlock: bigint
  readonly toBlock: bigint
}

/**
 * The widest range asked for in one `eth_getLogs`. `https://sepolia.base.org` refuses more
 * (`-32614 eth_getLogs is limited to a 200 range`, measured 2026-12-29) and has lowered this
 * limit before, so a scan that starts failing with that error is fixed here.
 */
export const MAX_BLOCKS_PER_REQUEST = 200n

/**
 * Every USDC transfer that arrived at one of these addresses in this block range, oldest first.
 *
 * The range is read in pieces the node accepts, one after the other. If one piece fails the whole
 * call fails: a partial answer would let the watcher move past blocks it never read.
 */
export async function findTransfersTo(client: ChainClient, query: TransferQuery): Promise<ObservedTransfer[]> {
  const found: ObservedTransfer[] = []
  for (let from = query.fromBlock; from <= query.toBlock; from += MAX_BLOCKS_PER_REQUEST) {
    const last = from + MAX_BLOCKS_PER_REQUEST - 1n
    const toBlock = last < query.toBlock ? last : query.toBlock
    found.push(...(await readTransfers(client, { ...query, fromBlock: from, toBlock })))
  }
  return found
}

/**
 * ONE `eth_getLogs` whatever the number of addresses: the `to` topic takes a list and the
 * node does the filtering. `address` pins the query to the official contract: the first of the
 * three settlement checks.
 */
async function readTransfers(client: ChainClient, query: TransferQuery): Promise<ObservedTransfer[]> {
  const logs = await client.getLogs({
    address: USDC_ADDRESS,
    event: TRANSFER_EVENT,
    args: { to: [...query.addresses] },
    fromBlock: query.fromBlock,
    toBlock: query.toBlock,
    // Drops anything whose arguments did not decode, so `args` below is complete.
    strict: true,
  })

  return logs.map((log) => ({
    from: log.args.from,
    to: log.args.to,
    amount: log.args.value,
    blockNumber: log.blockNumber,
    txHash: log.transactionHash,
    logIndex: log.logIndex,
  }))
}

/**
 * Finds the Transfer event that proves a payment landed. A receipt with status "success" is
 * NOT proof: a transaction can succeed while transferring nothing, or to somebody else, or
 * emitting a Transfer from a lookalike contract. Three checks, all equality — official
 * contract, exact destination, exact amount — and it throws with what it saw instead, which
 * the caller must treat as "not paid" rather than "probably fine".
 */
export function findSettlementLog<L extends Log>(logs: readonly L[], expected: ExpectedTransfer): L {
  // Check 1, which is also why an unrelated log in the same receipt is harmless.
  const fromOfficialContract = logs.filter((log) => getAddress(log.address) === USDC_ADDRESS)

  if (fromOfficialContract.length === 0) {
    throw new Error(
      `no log came from the official USDC contract (${USDC_ADDRESS}). The transaction did something, but not this transfer.`,
    )
  }

  const transfers = fromOfficialContract.flatMap((log) => {
    const decoded = decodeTransfer(log)
    return decoded === undefined ? [] : [{ log, ...decoded }]
  })

  // Checks 2 and 3: no tolerance, no "at least", no address compare beyond the checksum.
  const match = transfers.find(
    (transfer) =>
      transfer.from === getAddress(expected.from) &&
      transfer.to === getAddress(expected.to) &&
      transfer.value === expected.amount,
  )

  if (match === undefined) {
    const seen = transfers.map((t) => `${t.from} → ${t.to}: ${t.value}`).join('; ')
    throw new Error(
      `the official contract emitted no Transfer of ${expected.amount} from ${expected.from} to ${expected.to}. Seen instead: ${seen === '' ? 'no Transfer events at all' : seen}`,
    )
  }

  return match.log
}

/** Where a sent payment stands, read from its receipt and the final block. Only `paid` settles. */
export type PaidVerdict =
  | { readonly outcome: 'not-landed' }
  | { readonly outcome: 'not-final'; readonly blockNumber: bigint; readonly finalBlock: bigint }
  | { readonly outcome: 'reverted'; readonly blockNumber: bigint; readonly finalBlock: bigint }
  | { readonly outcome: 'paid'; readonly blockNumber: bigint; readonly finalBlock: bigint; readonly log: TransactionReceipt['logs'][number] }

/** The three facts of a receipt the verdict reads. A full viem receipt fits. */
export type LandedTransaction = Pick<TransactionReceipt, 'status' | 'blockNumber' | 'logs'>

/**
 * "Paid", both conditions, in order: wait for finality, then look in the logs.
 * `finalBlock` is `finalBlockNumber()`, never `latest`. A mismatch throws `findSettlementLog`'s
 * error: a final transaction without the expected event is not paid, and never will be.
 */
export function paidVerdict(
  receipt: LandedTransaction | undefined,
  finalBlock: bigint,
  expected: ExpectedTransfer,
): PaidVerdict {
  if (receipt === undefined) {
    return { outcome: 'not-landed' }
  }
  const { blockNumber } = receipt
  // Checked before the status too: a block that is not final can still be replaced, reverted or not.
  if (blockNumber > finalBlock) {
    return { outcome: 'not-final', blockNumber, finalBlock }
  }
  if (receipt.status === 'reverted') {
    return { outcome: 'reverted', blockNumber, finalBlock }
  }
  // If it is not there, it is not paid.
  return { outcome: 'paid', blockNumber, finalBlock, log: findSettlementLog(receipt.logs, expected) }
}

/** Logs from other events share the same shape and simply fail to decode; those are not errors. */
function decodeTransfer(log: Log): { from: Address; to: Address; value: bigint } | undefined {
  try {
    const decoded = decodeEventLog({ abi: ERC20_ABI, data: log.data, topics: log.topics })
    if (decoded.eventName !== 'Transfer') {
      return undefined
    }
    return { from: decoded.args.from, to: decoded.args.to, value: decoded.args.value }
  } catch {
    return undefined
  }
}

/**
 * `blockNumber` pins the read to one block: the public RPC is load balanced and its nodes lag
 * each other, so two reads without it can come from two heights and quietly disagree.
 */
export function readUsdcBalance(client: ChainClient, address: Address, blockNumber?: bigint): Promise<bigint> {
  return client.readContract({
    address: USDC_ADDRESS,
    abi: ERC20_ABI,
    functionName: 'balanceOf',
    args: [address],
    ...(blockNumber === undefined ? {} : { blockNumber }),
  })
}
