import { DELEGATE_ABI } from '@spicenet-io/spiceflow-core'
import { relayerService, type AcceptedActionStatus } from '@spicenet-io/spiceflow-ui'
import { isHash, type Address, type Hash } from 'viem'
import { client, retryEthRead } from '../lib/furtive'
import { storeKey, USDG } from '../lib/config'
import { ethTag, readDelivery, reconcileFunding, type Delivery } from './delivery'
import type { Review } from './quote'

export async function verifyDelivery(tx: string, executor: Address, recipient: Address, review?: Review) {
  if (!isHash(tx)) throw Error('Check the Robinhood Chain receipt.')
  const read = async () => {
    if (await client.getChainId() !== 4663) throw Error('Check the Robinhood Chain receipt.')
    const receipt = await client.getTransactionReceipt({ hash: tx })
    const block = await client.getBlock({ blockNumber: receipt.blockNumber })
    if (block.hash !== receipt.blockHash) throw Error('Waiting for the original payout block.')
    return receipt
  }
  // Only a newly accepted payout may be ahead of the RPC serving this read.
  const receipt = review ? await retryEthRead(read) : await read()
  const paid = readDelivery(receipt, tx, USDG, executor, recipient, review)
  // A confirmed legacy USDG payout must not trigger an ETH vault move.
  return paid?.reserve !== undefined ? paid : null
}

// Pending actions and ambiguous submissions remain owned by useSpiceSupply.
// It has no host callback after a reload. Check the last payout and preserve
// any unpaid funding on the original action, even after a suffix cancellation.
export function previousFunding(actions: AcceptedActionStatus[], executor: Address, recipient: Address, signal: AbortSignal) {
  return reconcileFunding(actions, executor, signal,
    hash => verifyDelivery(hash, executor, recipient),
    id => relayerService.getIntentRecoveryStatus(id, 0, { signal }))
}

// Robinhood block 141000000 (2026-12-18 08:52 UTC) predates the first
// Furtive ETH tag. Older direct deposits need no archive node.
const firstFlowBlock = 141_000_000n

type Range = [from: bigint, to: bigint]
type FinalBlock = { number: bigint; hash: Hash }

// Normally this is one continuous range. Leave gaps at pages with tagged
// payments so their receipts and private credit are always checked again.
async function loadClearRanges(key: string, finalized: FinalBlock): Promise<Range[]> {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return []
    const { block, hash, ranges } = JSON.parse(raw)
    if (!Number.isSafeInteger(block) || block < firstFlowBlock || block > finalized.number ||
        !isHash(hash) || !Array.isArray(ranges)) return []
    const clear: Range[] = []
    let previous = firstFlowBlock - 1n
    for (const range of ranges) {
      if (!Array.isArray(range) || range.length !== 2) return []
      const [from, to] = range
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) ||
          from <= previous || from > to || to > block) return []
      clear.push([BigInt(from), BigInt(to)])
      previous = BigInt(to)
    }
    const anchor = BigInt(block) === finalized.number ? finalized : await client.getBlock({ blockNumber: BigInt(block) })
    return anchor.number === BigInt(block) && anchor.hash === hash ? clear : []
  } catch {
    return [] // Storage and old block headers are optional.
  }
}

function saveClearRanges(key: string, finalized: FinalBlock, ranges: Range[]) {
  const merged: [number, number][] = []
  for (const [from, to] of ranges.sort((a, b) => Number(a[0] - b[0]))) {
    const last = merged.at(-1)
    if (last && last[1] + 1 === Number(from)) last[1] = Number(to)
    else merged.push([Number(from), Number(to)])
  }
  try {
    localStorage.setItem(key, JSON.stringify({ block: Number(finalized.number), hash: finalized.hash, ranges: merged }))
  } catch { /* A blocked or full store only costs another scan. */ }
}

export async function classifyArrival(
  recipient: Address, balance: bigint, credit: (paid: Delivery) => Promise<bigint>, signal?: AbortSignal,
): Promise<'flow' | 'direct'> {
  signal?.throwIfAborted()
  const [head, chain] = await Promise.all([client.getBlockNumber({ cacheTime: 0 }), client.getChainId()])
  if (chain !== 4663 || head < firstFlowBlock) throw Error('Check the Robinhood Chain history.')
  const event = DELEGATE_ABI.find(e => e.type === 'event' && e.name === 'CallExecuted')!
  // A previously empty deposit account with zero nonce has neither kept nor
  // spent an earlier ETH payout. This shortcut is optional on pruned nodes.
  const prior = { address: recipient, blockNumber: head - 2_048n }
  const [current, unused, block] = await Promise.all([
    client.getBalance({ address: recipient, blockNumber: head }),
    Promise.all([client.getBalance(prior), client.getTransactionCount(prior)])
      .then(([wei, nonce]) => wei === 0n && nonce === 0, () => false),
    client.getBlock({ blockTag: 'finalized' }).catch(() => null),
  ])
  if (current !== balance) throw Error('Deposit balance changed.')
  const start = unused && prior.blockNumber > firstFlowBlock ? prior.blockNumber : firstFlowBlock
  const finalized = block && block.number >= firstFlowBlock && block.number <= head && isHash(block.hash) ? block : null
  const key = storeKey(`furtive.flow-clear.v1.${chain}.${ethTag}.${recipient.toLowerCase()}`)
  const cached = finalized ? await loadClearRanges(key, finalized) : []
  const clear = [...cached]
  const saved = clear.length

  // Recipient-only log filters cover every executor but allow at most 30,000
  // blocks per query. Batch a few at a time and never skip an unreadable range.
  let toBlock = head
  while (toBlock >= start) {
    signal?.throwIfAborted()
    const pages = []
    while (pages.length < 6 && toBlock >= start) {
      const known = cached.at(-1)
      if (known && toBlock === known[1]) {
        toBlock = known[0] - 1n
        cached.pop()
        continue
      }
      const floor = known && known[1] >= start ? known[1] + 1n : start
      const fromBlock = toBlock - 29_999n < floor ? floor : toBlock - 29_999n
      const end = toBlock
      pages.push(client.getLogs({ event, args: { to: recipient }, fromBlock, toBlock, strict: true }).then(logs => {
        if (finalized && fromBlock <= finalized.number && !logs.some(l => l.removed || l.args.data.startsWith(ethTag)))
          clear.push([fromBlock, end < finalized.number ? end : finalized.number])
        return logs
      }))
      toBlock = fromBlock - 1n
    }
    for (const logs of await Promise.all(pages)) {
      for (const log of logs.reverse()) {
        if (log.removed || !log.args.data.startsWith(ethTag)) continue
        signal?.throwIfAborted()
        const paid = await verifyDelivery(log.transactionHash, log.address, recipient)
        // A spent nonce or a newer successful payment cannot clear this one.
        if (!paid || paid.reserve === undefined || await credit(paid) !== paid.amount - paid.reserve) return 'flow'
      }
    }
  }
  signal?.throwIfAborted()
  if (await client.getBalance({ address: recipient }) !== balance) throw Error('Deposit balance changed.')
  signal?.throwIfAborted()
  if (finalized && clear.length > saved) saveClearRanges(key, finalized, clear)
  return 'direct'
}
