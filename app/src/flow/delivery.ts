import {
  DELEGATE_ABI, getEscrowContractAddress, spicenetEscrowAbi, SPICE_GAS_FEE_RECIPIENT, SPICE_PLATFORM_FEE_RECIPIENT,
} from '@spicenet-io/spiceflow-core'
import type { AcceptedActionStatus } from '@spicenet-io/spiceflow-ui'
import { concatHex, erc20Abi, isAddressEqual, isHash, keccak256, parseEventLogs, toHex, type Address, type Hash, type Hex, type TransactionReceipt } from 'viem'

export type VaultTerms = { nonce: number; reserve: bigint }
export type Delivery = { hash: Hash; amount: bigint; recipient?: Address } & Partial<VaultTerms>

// The ETH goes to a plain deposit account. Bind the reviewed gas reserve and
// deposit nonce to the payment itself, so recovery never needs browser storage.
export const ethTag = '0x46525401'
export function ethCall(recipient: Address, amount: bigint, { nonce, reserve }: VaultTerms) {
  return { to: recipient, value: amount, data: concatHex([ethTag, toHex(nonce, { size: 8 }), toHex(reserve, { size: 16 })]) }
}

function readTerms(data: Hex): VaultTerms {
  if (!data.startsWith(ethTag) || data.length !== 58) throw Error('Unrecognized ETH deposit.')
  const nonce = Number(BigInt('0x' + data.slice(10, 26)))
  const reserve = BigInt('0x' + data.slice(26))
  if (!Number.isSafeInteger(nonce) || reserve <= 0n) throw Error('Invalid ETH deposit terms.')
  return { nonce, reserve }
}
type Expected = { withdrawalKey: Hash; gross: bigint; net: bigint } & Partial<VaultTerms & {
  swapInput: bigint; gas: bigint; bridge: bigint; platform: bigint
}>
const escrow = getEscrowContractAddress(4663)
const fees = [SPICE_GAS_FEE_RECIPIENT, SPICE_PLATFORM_FEE_RECIPIENT]

// The SDK withdraws to the funding account. The application call then pays
// Furtive from that account. Require both transfers in the same transaction.
export function readDelivery(
  receipt: TransactionReceipt, hash: Hash, token: Address, executor: Address, recipient: Address, expected?: Expected,
): Delivery | null {
  const invalid = Error('Delivery is unconfirmed. Do not fund again.')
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
  const walletLogs = logs.filter(l => isAddressEqual(l.address, executor))
  const calls = parseEventLogs({ abi: DELEGATE_ABI, eventName: 'CallExecuted', logs: walletLogs })
  const tagged = calls.filter(l => l.args.data.startsWith(ethTag))
  const batches = parseEventLogs({ abi: DELEGATE_ABI, eventName: 'BatchExecuted', logs: walletLogs })
  const nativeBatch = batches.some(l => l.args.calls.some(c => c.data.startsWith(ethTag)))
  if (tagged.length || nativeBatch || expected?.reserve !== undefined) {
    const [payment] = tagged
    const last = batches[0]?.args.calls.at(-1)
    if (tagged.length !== 1 || payment !== calls.at(-1) || payment.logIndex <= payouts[0].logIndex ||
        !isAddressEqual(payment.args.sender, executor) || batches.length !== 1 || !last ||
        batches[0].logIndex <= payment.logIndex || !isAddressEqual(last.to, payment.args.to) ||
        last.value !== payment.args.value || last.data !== payment.args.data ||
        calls.filter(c => c.args.value > 0n).length !== 1) throw invalid
    const { to, value, data } = payment.args
    const terms = readTerms(data)
    const feePaid = (address: Address) => spent.filter(l => isAddressEqual(l.args.to, address)).reduce((n, l) => n + l.args.value, 0n)
    if (value <= terms.reserve || (expected && (expected.withdrawalKey !== request.idempotenceKey ||
        expected.gross !== gross.amount || expected.net !== value || !isAddressEqual(to, recipient) ||
        expected.nonce !== terms.nonce || expected.reserve !== terms.reserve ||
        expected.swapInput !== payouts[0].args.value || expected.platform !== feePaid(SPICE_PLATFORM_FEE_RECIPIENT) ||
        expected.gas === undefined || expected.bridge === undefined ||
        expected.gas + expected.bridge !== feePaid(SPICE_GAS_FEE_RECIPIENT)))) throw invalid
    return isAddressEqual(to, recipient) ? { hash, amount: value, recipient, ...terms } : null
  }
  // A previous USDG delivery is still verifiable, but is never ETH.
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
