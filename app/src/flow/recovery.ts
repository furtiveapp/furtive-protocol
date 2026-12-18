import { DELEGATE_ABI } from '@spicenet-io/spiceflow-core'
import { relayerService, type AcceptedActionStatus } from '@spicenet-io/spiceflow-ui'
import { isHash, type Address } from 'viem'
import { client } from '../lib/furtive'
import { GAS_RESERVE, USDG } from '../lib/config'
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

// Before the ordinary Add funds watcher sweeps a new balance, check for a
// pending Flow payment to this account. The public RPC permits 30k blocks
// for an indexed recipient across all executors.
export async function classifyArrival(
  recipient: Address, balance: bigint, credit: (paid: Delivery) => Promise<bigint>,
): Promise<'flow' | 'direct' | 'older'> {
  const toBlock = await client.getBlockNumber({ cacheTime: 0 })
  const event = DELEGATE_ABI.find(e => e.type === 'event' && e.name === 'CallExecuted')!
  const fromBlock = toBlock - 29_999n
  const [logs, current] = await Promise.all([
    client.getLogs({ event, args: { to: recipient }, fromBlock, toBlock, strict: true }),
    client.getBalance({ address: recipient, blockNumber: toBlock }),
  ])
  if (current !== balance) throw Error('Deposit balance changed.')
  const arrivals = logs.filter(l => !l.removed && l.args.data.startsWith(ethTag))
  for (const l of arrivals.reverse()) {
    const paid = await verifyDelivery(l.transactionHash, l.address, recipient)
    // A revert or an unrelated transaction can also consume the nonce.
    // Only a verified private note allows the ordinary watcher to resume.
    if (!paid || paid.reserve === undefined || await credit(paid) !== paid.amount - paid.reserve) return 'flow'
  }
  // The public node retains balances for fewer blocks than indexed logs.
  // Only auto-move a recent direct arrival with a known starting balance.
  const earlier = await client.getBalance({ address: recipient, blockNumber: toBlock - 2048n }).catch(() => undefined)
  return earlier === undefined || earlier > GAS_RESERVE ? 'older' : 'direct'
}
