import { relayerService, type AcceptedActionStatus } from '@spicenet-io/spiceflow-ui'
import { isHash, type Address } from 'viem'
import { client } from '../lib/furtive'
import { USDG } from '../lib/config'
import { originalPayout, readDelivery, unfundedCancellation } from './delivery'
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
export async function previousFunding(actions: AcceptedActionStatus[], executor: Address, recipient: Address, signal: AbortSignal) {
  for (const action of actions) {
    signal.throwIfAborted()
    if (action.intents[0]?.steps.at(-1)?.chainId !== 4663) continue
    const hash = originalPayout(action, executor)
    if (hash) {
      try {
        const paid = await verifyDelivery(hash, executor, recipient)
        if (paid) return { action, paid }
        if (action.status === 'success') continue
      } catch {
        // A missing or reverted receipt does not prove the source was unpaid.
      }
    }
    const recovery = await relayerService.getIntentRecoveryStatus(action.actionId, 0, { signal })
    if (!unfundedCancellation(action, recovery)) return { action, paid: null, recovery }
  }
  return null
}
