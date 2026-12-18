import { getEscrowContractAddress, isNativeToken, spicenetAbi, SPICE_GAS_FEE_RECIPIENT, SPICE_PLATFORM_FEE_RECIPIENT } from '@spicenet-io/spiceflow-core'
import type { Asset, UseSpiceSupplyResult } from '@spicenet-io/spiceflow-ui'
import { decodeFunctionData, encodeFunctionData, erc20Abi, isAddressEqual, parseUnits, zeroAddress, type Address } from 'viem'

type Token = Pick<Asset, 'chainId' | 'address' | 'decimals'>
const tokenKey = (token: Token) => 'evm:' + token.chainId + ':' + token.address.toLowerCase()

type Config = {
  tokenConfigs: {
    receiptToken: string
    tokenName: string
    decimals: number
    chain_token_config_map: Record<string, { decimals: number }>
  }[]
}
type Liquidity = {
  balances: {
    chainToken: string
    receiptToken: string
    chainTokenDecimals: number
    chainTokenBalance: string
  }[]
}

export function checkMarket(config: Config, liquidity: Liquidity, pivot: Token, destination: Token, gross: bigint) {
  const [mapping] = config.tokenConfigs
  const matches = liquidity.balances.filter(b => b.chainToken === tokenKey(destination))
  const [cash] = matches
  if (config.tokenConfigs.length !== 1 || matches.length !== 1 || !mapping.receiptToken ||
      mapping.tokenName !== 'spiceUSDC' || mapping.decimals !== 6 ||
      mapping.chain_token_config_map[tokenKey(pivot)]?.decimals !== pivot.decimals ||
      mapping.chain_token_config_map[tokenKey(destination)]?.decimals !== destination.decimals ||
      cash.receiptToken !== mapping.receiptToken || cash.chainTokenDecimals !== destination.decimals ||
      !/^(0|[1-9]\d*)$/.test(cash.chainTokenBalance))
    throw Error('This route to USDG is unavailable.')
  if (BigInt(cash.chainTokenBalance) < gross) throw Error('Not enough USDG available. Try a smaller amount.')
}

export async function checkLiquidity(pivot: Token, destination: Token, gross: bigint, signal: AbortSignal) {
  const read = async (path: string) => {
    const result = await fetch('https://rollup-dev.spicenet.io/modules/settlements/' + path, {
      signal, cache: 'no-store', redirect: 'error', credentials: 'omit',
    })
    if (!result.ok) throw Error('Unable to check available USDG.')
    return result.json()
  }
  const [config, liquidity] = await Promise.all([
    read('token-config/find?chainToken=' + encodeURIComponent(tokenKey(destination))),
    read('escrow/balances'),
  ])
  checkMarket(config, liquidity, pivot, destination, gross)
}

export function parseBudget(amount: string, decimals: number) {
  if (!/^\d{1,78}(\.\d+)?$/.test(amount) || (amount.split('.')[1]?.length ?? 0) > decimals) return 0n
  const raw = parseUnits(amount, decimals)
  return raw < 2n ** 256n ? raw : 0n
}

export function deliveryCall(token: Address, recipient: Address, net: bigint) {
  return {
    to: token, value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [recipient, net] }),
  }
}

// Verify the calls that actually move the quoted tokens. A correct last
// transfer alone is insufficient if another call changes who receives a fee.
function matchesPayments(
  calls: readonly { to: string; data: string; value: bigint }[], token: Address, payments: [Address, bigint][],
) {
  const expected = payments.filter(([, amount]) => amount > 0n)
  return calls.length === expected.length && expected.every(([to, amount]) =>
    calls.some(c => c.value === 0n && c.to.toLowerCase() === token.toLowerCase() &&
      c.data === deliveryCall(token, to, amount).data))
}

// The SDK's preview.gasFee combines source and destination gas. Use the accepted
// destination breakdown and the original source token units so neither is counted twice.
export function readPlan(
  { fees, feeQuote, operationKey, quote }: Pick<UseSpiceSupplyResult, 'fees' | 'feeQuote' | 'operationKey' | 'quote'>,
  source: Asset, cap: bigint, recipient: Address, executor: Address, token: Address,
) {
  const action = feeQuote?.actionDefinition
  const ctx = action?.context
  const pivot = fees.source
  const net = fees.destinationAmount
  const gross = ctx?.grossAmount
  const fee = ctx?.feeBreakdown
  const [deposit, request, payout] = feeQuote?.batches ?? []
  const payment = payout?.tokenTransfers?.[0]
  const invalid = Error('Check the updated USDG route before continuing.')
  if (!action || !ctx?.beneficiary || !ctx.executorAddress || !fee || !pivot ||
      [fee.gasFee, fee.spicenetFee, fee.bridgeFee, pivot.gasFee, pivot.spicenetFee].some(n => n < 0n) ||
      !net || net <= 0n || !gross || gross !== net + fee.gasFee + fee.spicenetFee + fee.bridgeFee ||
      fees.preview?.gasQuoteSource !== 'estimated' || fees.preview.netAmount !== net ||
      fees.sourceSpendCap !== cap || feeQuote?.sourceSpendCap !== cap || cap <= 0n || action.amount !== net ||
      !isAddressEqual(ctx.beneficiary, recipient) || !isAddressEqual(ctx.executorAddress, executor) ||
      ctx.chainId !== 4663 || !isAddressEqual(ctx.destinationToken, token) ||
      feeQuote?.batches?.length !== 3 || deposit.chainId !== source.chainId || pivot.chainId !== source.chainId ||
      request.domain !== 'spicenet' || request.chainId !== 4321 || request.calls.length !== 1 ||
      request.calls[0].to !== zeroAddress || request.calls[0].value !== 0n ||
      payout.chainId !== 4663 || payout.tokenTransfers?.length !== 1 || !payment ||
      payment.from !== 'escrow' || !isAddressEqual(payment.token, token) ||
      !isAddressEqual(payment.to, executor) || payment.amount !== gross ||
      !matchesPayments(payout.calls, token, [
        [SPICE_GAS_FEE_RECIPIENT, fee.gasFee + fee.bridgeFee],
        [SPICE_PLATFORM_FEE_RECIPIENT, fee.spicenetFee], [recipient, net],
      ])) throw invalid
  // A swap can precede the escrow and fee transfers. On a direct route
  // all source calls must be explained by the user's exact input budget.
  const direct = isAddressEqual(source.address, pivot.address)
  const count = 1 + Number(pivot.gasFee > 0n) + Number(pivot.spicenetFee > 0n)
  const transfers = direct ? deposit.calls : deposit.calls.slice(-count)
  const escrow = getEscrowContractAddress(source.chainId)
  const paymentCall = transfers.map(c => decodeFunctionData({ abi: erc20Abi, data: c.data }))
    .find(c => c.functionName === 'transfer' && isAddressEqual(c.args[0], escrow))
  if (paymentCall?.functionName !== 'transfer' || (!direct && deposit.calls.length <= count)) throw invalid
  const deposited = paymentCall.args[1]
  if (!direct) {
    // The swap must be the one quoted for this input, with enough guaranteed
    // output to pay both escrow and source fees. Include wrapping in the cap.
    const swap = quote.sourceSwap
    const calls = deposit.calls.slice(0, -count)
    const native = isNativeToken(source.address)
    if (!swap || swap.calls.length !== calls.length ||
        swap.amountOutMinimum !== deposited + pivot.gasFee + pivot.spicenetFee ||
        calls.reduce((sum, c) => sum + c.value, 0n) !== (native ? cap : 0n)) throw invalid
    let approved = 0n
    for (const [i, call] of calls.entries()) {
      const original = swap.calls[i]
      if (call.value < 0n || original.value !== call.value || original.data !== call.data ||
          !isAddressEqual(original.to, call.to)) throw invalid
      if (call.data.startsWith('0x095ea7b3')) {
        const approval = decodeFunctionData({ abi: erc20Abi, data: call.data })
        if (approval.functionName !== 'approve' || (!native && !isAddressEqual(call.to, source.address))) throw invalid
        approved += approval.args[1]
      } else if (isAddressEqual(call.to, source.address)) throw invalid
    }
    if (approved > cap) throw invalid
  }
  if (deposited * 1_000_000n / 10n ** BigInt(pivot.decimals) !== gross ||
      (direct && deposited + pivot.gasFee + pivot.spicenetFee !== cap) ||
      !matchesPayments(transfers, pivot.address, [
        [escrow, deposited], [SPICE_GAS_FEE_RECIPIENT, pivot.gasFee], [SPICE_PLATFORM_FEE_RECIPIENT, pivot.spicenetFee],
      ])) throw invalid
  const decoded = decodeFunctionData({ abi: spicenetAbi, data: request.calls[0].data })
  if (decoded.functionName !== 'createWithdrawalRequest') throw invalid
  const withdrawal = decoded.args[0]
  const [transfer] = withdrawal.transfers
  if (withdrawal.chainId !== 'evm:4663' || withdrawal.transfers.length !== 1 ||
      !isAddressEqual(transfer.token as Address, token) || !isAddressEqual(transfer.to as Address, executor) ||
      transfer.amount !== gross) throw invalid
  return {
    operationKey, recipient, executor, source, cap, net, gross, pivot, withdrawalKey: withdrawal.idempotenceKey,
    gas: fee.gasFee, platform: fee.spicenetFee, bridge: fee.bridgeFee,
    sourceGas: pivot.gasFee, sourcePlatform: pivot.spicenetFee,
    sourceFeeSymbol: pivot.symbol, sourceFeeDecimals: pivot.decimals,
  }
}
