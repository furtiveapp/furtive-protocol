import { spicenetAbi } from '@spicenet-io/spiceflow-core'
import type { Asset, UseSpiceSupplyResult } from '@spicenet-io/spiceflow-ui'
import { decodeFunctionData, encodeFunctionData, erc20Abi, isAddressEqual, parseUnits, type Address } from 'viem'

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

// The SDK's preview.gasFee combines source and destination gas. Use the accepted
// destination breakdown and the original source token units so neither is counted twice.
export function readPlan(
  { fees, feeQuote, operationKey }: Pick<UseSpiceSupplyResult, 'fees' | 'feeQuote' | 'operationKey'>,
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
  const call = payout?.calls.at(-1)
  const invalid = Error('Check the updated USDG route before continuing.')
  if (!action || !ctx?.beneficiary || !ctx.executorAddress || !fee || !pivot ||
      [fee.gasFee, fee.spicenetFee, fee.bridgeFee, pivot.gasFee, pivot.spicenetFee].some(n => n < 0n) ||
      !net || net <= 0n || !gross || gross !== net + fee.gasFee + fee.spicenetFee + fee.bridgeFee ||
      fees.preview?.gasQuoteSource !== 'estimated' || fees.preview.netAmount !== net ||
      fees.sourceSpendCap !== cap || cap <= 0n || action.amount !== net ||
      !isAddressEqual(ctx.beneficiary, recipient) || !isAddressEqual(ctx.executorAddress, executor) ||
      ctx.chainId !== 4663 || !isAddressEqual(ctx.destinationToken, token) ||
      feeQuote?.batches?.length !== 3 || deposit.chainId !== source.chainId || pivot.chainId !== source.chainId ||
      request.domain !== 'spicenet' || request.chainId !== 4321 || request.calls.length !== 1 ||
      payout.chainId !== 4663 || payout.tokenTransfers?.length !== 1 || !payment ||
      payment.from !== 'escrow' || !isAddressEqual(payment.token, token) ||
      !isAddressEqual(payment.to, executor) || payment.amount !== gross ||
      !call || !isAddressEqual(call.to, token) || call.value !== 0n) throw invalid
  const payoutCall = decodeFunctionData({ abi: erc20Abi, data: call.data })
  if (payoutCall.functionName !== 'transfer' || !isAddressEqual(payoutCall.args[0], recipient) ||
      payoutCall.args[1] !== net) throw invalid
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
