import { relayerService, type AcceptedActionStatus } from '@spicenet-io/spiceflow-ui'
import { isHash, type Address } from 'viem'
import { client } from '../lib/furtive'
import { USDG } from '../lib/config'
import { readDelivery, reconcileFunding } from './delivery'
import type { Review } from './quote'

export async function verifyDelivery(tx: string, executor: Address, recipient: Address, review?: Review) {
  if (!isHash(tx) || await client.getChainId() !== 4663) throw Error('Check the Robinhood Chain receipt.')
  const receipt = await client.getTransactionReceipt({ hash: tx })
  const block = await client.getBlock({ blockNumber: receipt.blockNumber })
  if (block.hash !== receipt.blockHash) throw Error('Waiting for the original payout block.')
  return readDelivery(receipt, tx, USDG, executor, recipient, review)
}

// Pending actions and ambiguous submissions remain owned by useSpiceSupply.
// It has no host callback after a reload. Check the last payout and preserve
// any unpaid funding on the original action, even after a suffix cancellation.
export function previousFunding(actions: AcceptedActionStatus[], executor: Address, recipient: Address, signal: AbortSignal) {
  return reconcileFunding(actions, executor, signal,
    hash => verifyDelivery(hash, executor, recipient),
    id => relayerService.getIntentRecoveryStatus(id, 0, { signal }))
}
