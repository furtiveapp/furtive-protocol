import {
  getEscrowContractAddress, spicenetEscrowAbi, SPICE_GAS_FEE_RECIPIENT, SPICE_PLATFORM_FEE_RECIPIENT,
} from '@spicenet-io/spiceflow-core'
import type { AcceptedActionStatus } from '@spicenet-io/spiceflow-ui'
import { erc20Abi, isAddressEqual, isHash, keccak256, parseEventLogs, toHex, type Address, type Hash, type TransactionReceipt } from 'viem'

export type Delivery = { hash: Hash; amount: bigint }
type Expected = { withdrawalKey: Hash; gross: bigint; net: bigint }
const escrow = getEscrowContractAddress(4663)
const fees = [SPICE_GAS_FEE_RECIPIENT, SPICE_PLATFORM_FEE_RECIPIENT]

// The SDK withdraws to the funding account. The application call then pays
// Furtive from that account. Require both transfers in the same transaction.
export function readDelivery(
  receipt: TransactionReceipt, hash: Hash, token: Address, executor: Address, recipient: Address, expected?: Expected,
): Delivery | null {
  const invalid = Error('USDG delivery is unconfirmed. Do not fund again.')
  if (receipt.status !== 'success' || hash !== receipt.transactionHash) throw invalid
  const logs = receipt.logs.filter(l => !l.removed && l.transactionHash === hash &&
    l.blockHash === receipt.blockHash && l.blockNumber === receipt.blockNumber)
  const withdrawals = parseEventLogs({
    abi: spicenetEscrowAbi, eventName: 'WithdrawalProcessed',
    logs: logs.filter(l => isAddressEqual(l.address, escrow)),
  }).filter(({ args }) => args.request.forUser.toLowerCase() === executor.toLowerCase() &&
    args.forUser === keccak256(toHex(args.request.forUser)) &&
    args.idempotenceKey === args.request.idempotenceKey && args.idempotenceKey.startsWith('0x77'))
  if (withdrawals.length !== 1) throw invalid
  const { request } = withdrawals[0].args
  const [gross] = request.transfers
  if (request.transfers.length !== 1 || !isAddressEqual(gross.token, token) ||
      !isAddressEqual(gross.to, executor) || gross.amount <= 0n) throw invalid
  const moves = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs: logs.filter(l => isAddressEqual(l.address, token)) })
  const received = moves.filter(({ args }) => isAddressEqual(args.from, escrow) && isAddressEqual(args.to, executor))
  const spent = moves.filter(({ args }) => isAddressEqual(args.from, executor))
  const payouts = spent.filter(({ args }) => !fees.some(a => isAddressEqual(args.to, a)))
  if (received.length !== 1 || received[0].args.value !== gross.amount ||
      spent.reduce((sum, l) => sum + l.args.value, 0n) !== gross.amount ||
      payouts.length !== 1 || payouts[0].logIndex <= received[0].logIndex || !payouts[0].args.value) throw invalid
  const { to, value } = payouts[0].args
  if (expected && (expected.withdrawalKey !== request.idempotenceKey || expected.gross !== gross.amount ||
    expected.net !== value || !isAddressEqual(to, recipient))) throw invalid
  // The same funding login may have a verified historical payment to another account.
  return isAddressEqual(to, recipient) ? { hash, amount: value } : null
}

export function originalPayout(action: AcceptedActionStatus, executor: Address) {
  const steps = action.intents[0]?.steps
  if (!action.autoContinue || action.user.toLowerCase() !== executor.toLowerCase() ||
      action.intents.length !== 1 || steps.length !== 3 || steps[0].index !== 0 ||
      steps[1].chainId !== 4321 || steps[1].index !== 1 || steps[2].chainId !== 4663 ||
      steps[2].index !== 2) throw Error('Check the original funding action.')
  const hash = steps[2].transactionHash
  return hash && isHash(hash) ? hash : undefined
}

export function unfundedCancellation(action: AcceptedActionStatus, recovery: string) {
  return recovery === 'cancelled' && action.intents[0].steps.every(step =>
    !step.transactionHash && !['completed', 'success'].includes(step.status))
}

// Include every action and step in the SDK's bounded wallet history. An older
// payout can change even if the newest action has already completed.
export function fundingHistoryKey(actions: AcceptedActionStatus[]) {
  return JSON.stringify(actions.map(a => [a.actionId, a.user, a.autoContinue, a.status,
    a.intents.map(i => [i.intentId, i.status, i.steps.map(s => [s.index, s.chainId, s.status, s.transactionHash])])]))
}

export async function reconcileFunding(
  actions: AcceptedActionStatus[], executor: Address, signal: AbortSignal,
  verify: (hash: Hash) => Promise<Delivery | null>,
  recoveryStatus: (actionId: string) => Promise<string>,
) {
  // Check all potentially unpaid actions first. A terminal cancellation may
  // have closed only the payout, after source funding succeeded.
  const routes = actions.filter(a => a.intents[0]?.steps.at(-1)?.chainId === 4663)
  const open = routes.filter(a => a.status !== 'success')
  const complete = routes.filter(a => a.status === 'success')
  let latest: { action: AcceptedActionStatus; paid: Delivery; stopped: false } | null = null
  for (const action of [...open, ...complete]) {
    signal.throwIfAborted()
    // History is newest first. Stop reading old successes after finding the
    // most recent verified delivery to this particular Furtive address.
    if (latest && action.status === 'success' && routes.indexOf(action) > routes.indexOf(latest.action)) break
    const hash = originalPayout(action, executor)
    if (hash) {
      try {
        const paid = await verify(hash)
        if (paid && (!latest || routes.indexOf(action) < routes.indexOf(latest.action)))
          latest = { action, paid, stopped: false }
        // A null result proves the funds went to a different Furtive account.
        continue
      } catch {
        // A missing or reverted receipt does not prove the source was unpaid.
      }
    }
    signal.throwIfAborted()
    const recovery = await recoveryStatus(action.actionId).catch(() => {
      signal.throwIfAborted()
      return 'unresolved'
    })
    if (!unfundedCancellation(action, recovery)) {
      // The API reports stopped execution as error while settlement can still
      // be unresolved. Keep polling and show the original action for support.
      const stopped = recovery === 'cancelled' || action.status === 'error' || action.status === 'cancelled'
      return { action, paid: null, stopped }
    }
  }
  return latest
}
