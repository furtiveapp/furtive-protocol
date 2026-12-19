import { DELEGATE_ABI } from '@spicenet-io/spiceflow-core'
import { relayerService, type AcceptedActionStatus } from '@spicenet-io/spiceflow-ui'
import { isHash, type Address } from 'viem'
import { client } from '../lib/furtive'
import { USDG } from '../lib/config'
import { ethTag, readDelivery, reconcileFunding, type Delivery } from './delivery'
import type { Review } from './quote'

export async function verifyDelivery(tx: string, executor: Address, recipient: Address, review?: Review) {
  if (!isHash(tx) || await client.getChainId() !== 4663) throw Error('Check the Robinhood Chain receipt.')
  const receipt = await client.getTransactionReceipt({ hash: tx })
  const block = await client.getBlock({ blockNumber: receipt.blockNumber })
  if (block.hash !== receipt.blockHash) throw Error('Waiting for the original payout block.')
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
  const [current, unused] = await Promise.all([
    client.getBalance({ address: recipient, blockNumber: head }),
    Promise.all([client.getBalance(prior), client.getTransactionCount(prior)])
      .then(([wei, nonce]) => wei === 0n && nonce === 0, () => false),
  ])
  if (current !== balance) throw Error('Deposit balance changed.')
  const start = unused && prior.blockNumber > firstFlowBlock ? prior.blockNumber : firstFlowBlock

  // Recipient-only log filters cover every executor but allow at most 30,000
  // blocks per query. Batch a few at a time and never skip an unreadable range.
  let toBlock = head
  while (toBlock >= start) {
    signal?.throwIfAborted()
    const pages = []
    while (pages.length < 6 && toBlock >= start) {
      const fromBlock = toBlock - 29_999n < start ? start : toBlock - 29_999n
      pages.push(client.getLogs({ event, args: { to: recipient }, fromBlock, toBlock, strict: true }))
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
  return 'direct'
}
