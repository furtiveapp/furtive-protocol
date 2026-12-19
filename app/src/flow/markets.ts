import {
  type Call, getChainMeta, getEscrowContractAddress, isNativeToken, spicenetAbi, uniV3SwapRouterAbi,
  SPICE_GAS_FEE_RECIPIENT, SPICE_PLATFORM_FEE_RECIPIENT,
} from '@spicenet-io/spiceflow-core'
import { assetPositionId, DEFAULT_LIQUIDITY_VENUES, METRIC_CONFIG, UNIV4_ROBINHOOD_CONFIG, type Asset, type UseSpiceSupplyResult } from '@spicenet-io/spiceflow-ui'
import { decodeAbiParameters, decodeFunctionData, encodeFunctionData, erc20Abi, isAddressEqual, parseAbi, parseAbiParameters, parseUnits, zeroAddress, type Address } from 'viem'

import { ethCall, type VaultTerms } from './delivery'

// Metric's Ethereum WETH/USDC pool can quote even when its price provider
// reverts at execution. Keep Uniswap v3 on Ethereum and all other chains intact.
export const liquidityVenues = {
  includeDefaults: false,
  venues: DEFAULT_LIQUIDITY_VENUES.filter(v => v.chainId !== 1 || v.protocol !== 'metric'),
}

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
  const result = await fetch('/api/flow-markets', {
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    cache: 'no-store', redirect: 'error', credentials: 'omit',
  })
  if (!result.ok) throw Error('Unable to check available USDG.')
  const { config, liquidity } = await result.json()
  checkMarket(config, liquidity, pivot, destination, gross)
}

export function currentPosition(source: Asset, sources: Asset[]) {
  return sources.find(a => assetPositionId(a) === assetPositionId(source) &&
    a.owner && source.owner && isAddressEqual(a.owner, source.owner) && isAddressEqual(a.address, source.address) &&
    a.location === source.location && a.chainId === source.chainId && a.decimals === source.decimals && a.isNative === source.isNative)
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

const permitAbi = parseAbi(['function approve(address token, address spender, uint160 amount, uint48 expiration)'])
const routerAbi = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable'])
const sushiAbi = parseAbi(['function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable'])
const metricAbi = parseAbi(['function exactInput((address[] tokens, address[] pools, bytes[] extensionDatas, uint256 zeroForOneBitMap, uint128 amountIn, uint128 amountOutMinimum, address recipient, uint256 deadline) params) payable'])
const weth = getChainMeta(4663)?.wrappedNativeTokenAddress
const v3Venues = liquidityVenues.venues.filter(v => v.protocol === 'uniswap-v3').filter(v => v.chainId === 4663)
const sameCall = (a: Call, b: Call) => a.value === b.value && isAddressEqual(a.to, b.to) && a.data === b.data

// Robinhood's v4 USDG/ETH route is a hookless exact-input swap, followed
// by SETTLE_ALL and TAKE. A zero TAKE amount sends the full output delta.
function verifyV4(permit: Call, router: Call, token: Address, input: bigint, net: bigint, executor: Address) {
  const { universalRouter } = UNIV4_ROBINHOOD_CONFIG
  if (!isAddressEqual(router.to, universalRouter)) return false
  const [asset, spender, limit, expiry] = decodeFunctionData({ abi: permitAbi, data: permit.data }).args
  const [commands, inputs, deadline] = decodeFunctionData({ abi: routerAbi, data: router.data }).args
  if (!isAddressEqual(asset, token) || !isAddressEqual(spender, universalRouter) || limit !== input ||
      deadline !== BigInt(expiry) || commands !== '0x10' || inputs.length !== 1) return false
  const [actions, params] = decodeAbiParameters(parseAbiParameters('bytes,bytes[]'), inputs[0])
  if (actions !== '0x060c0e' || params.length !== 3) return false
  const [[[out, currencyIn, , , hooks], zeroForOne, amountIn, minimum, minHopPrice, hookData]] =
    decodeAbiParameters(parseAbiParameters('((address,address,uint24,int24,address),bool,uint128,uint128,uint256,bytes)'), params[0])
  const [pay, max] = decodeAbiParameters(parseAbiParameters('address,uint256'), params[1])
  const [take, to, amount] = decodeAbiParameters(parseAbiParameters('address,address,uint256'), params[2])
  return !zeroForOne && out === zeroAddress && isAddressEqual(currencyIn, token) && hooks === zeroAddress &&
    minHopPrice === 0n && hookData === '0x' && amountIn === input && minimum === net &&
    isAddressEqual(pay, token) && max === input && take === zeroAddress && isAddressEqual(to, executor) && amount === 0n
}

// V3, Sushi and Metric deliver WETH to the executor before unwrapping the
// guaranteed amount. The SDK's Robinhood v3 pair has no intermediate hub.
function verifyWrapped(route: Call, unwrap: Call, token: Address, input: bigint, net: bigint, executor: Address) {
  if (!weth || !isAddressEqual(unwrap.to, weth) || unwrap.data !==
      encodeFunctionData({ abi: parseAbi(['function withdraw(uint256)']), functionName: 'withdraw', args: [net] })) return false
  if (isAddressEqual(route.to, METRIC_CONFIG.swapRouter)) {
    const [p] = decodeFunctionData({ abi: metricAbi, data: route.data }).args
    return p.pools.length >= 1 && p.pools.length <= 2 && p.tokens.length === p.pools.length + 1 &&
      p.pools.every(pool => pool !== zeroAddress) && p.zeroForOneBitMap < (1n << BigInt(p.pools.length)) &&
      p.extensionDatas.length === p.pools.length && p.extensionDatas.every(data => data === '0x') &&
      isAddressEqual(p.tokens[0], token) && isAddressEqual(p.tokens[p.pools.length], weth) &&
      isAddressEqual(p.recipient, executor) && p.amountIn === input && p.amountOutMinimum === net
  }
  const venue = v3Venues.find(v => isAddressEqual(v.swapRouter, route.to))
  if (!venue) return false
  const [p] = decodeFunctionData({ abi: venue.routerHasDeadline ? sushiAbi : uniV3SwapRouterAbi, data: route.data }).args
  return isAddressEqual(p.tokenIn, token) && isAddressEqual(p.tokenOut, weth) && isAddressEqual(p.recipient, executor) &&
    p.amountIn === input && p.amountOutMinimum === net && p.sqrtPriceLimitX96 === 0n && venue.feeTiers?.includes(p.fee)
}

// Use the SDK's accepted destination swap. Only its bounded USDG input may
// be approved. The one native payment must come after the swap and fees.
function verifyPayout(calls: Call[], token: Address, swap: Call[], input: bigint, executor: Address, payment: Call, fees: [Address, bigint][]) {
  if (!calls.length || !sameCall(calls[calls.length - 1], payment) || swap.length !== 3 || swap.some(c => c.value !== 0n)) return false
  const first = calls.findIndex(c => sameCall(c, swap[0]))
  if (first < 0 || first + swap.length >= calls.length || !swap.every((c, i) => sameCall(calls[first + i], c)) ||
      !matchesPayments([...calls.slice(0, first), ...calls.slice(first + swap.length, -1)], token, fees)) return false
  const [approval, route, router] = swap
  if (!isAddressEqual(approval.to, token) || swap.slice(1).some(c => isAddressEqual(c.to, token))) return false
  const decoded = decodeFunctionData({ abi: erc20Abi, data: approval.data })
  if (decoded.functionName !== 'approve' || decoded.args[1] !== input || !isAddressEqual(decoded.args[0], route.to)) return false
  return isAddressEqual(route.to, UNIV4_ROBINHOOD_CONFIG.permit2)
    ? verifyV4(route, router, token, input, payment.value, executor)
    : verifyWrapped(route, router, token, input, payment.value, executor)
}

// The SDK's preview.gasFee combines source and destination gas. Use the accepted
// destination breakdown and the original source token units so neither is counted twice.
export function readPlan(
  { fees, feeQuote, operationKey, quote }: Pick<UseSpiceSupplyResult, 'fees' | 'feeQuote' | 'operationKey' | 'quote'>,
  source: Asset, cap: bigint, recipient: Address, executor: Address, token: Address, terms: VaultTerms,
) {
  const action = feeQuote?.actionDefinition
  const ctx = action?.context
  const pivot = fees.source
  const net = fees.destinationAmount
  const gross = ctx?.grossAmount
  const fee = ctx?.feeBreakdown
  const [deposit, request, payout] = feeQuote?.batches ?? []
  const payment = payout?.tokenTransfers?.[0]
  const swap = feeQuote?.destinationSwap
  const swapInput = feeQuote?.swapInputAmount
  const credits = feeQuote?.actionOutputCredits
  const invalid = Error('Check the updated ETH route before continuing.')
  if (!action || !ctx?.beneficiary || !ctx.executorAddress || !fee || !pivot ||
      [fee.gasFee, fee.spicenetFee, fee.bridgeFee, pivot.gasFee, pivot.spicenetFee].some(n => n < 0n) ||
      !net || net <= 0n || !gross || !swap || !swapInput || swapInput <= 0n ||
      !ctx.feeToken || !isAddressEqual(ctx.feeToken, token) || !ctx.outputRecipient || !isAddressEqual(ctx.outputRecipient, executor) ||
      !isNativeToken(ctx.destinationToken) || ctx.netAmount !== net || swap.amountOutMinimum !== net || swap.amountOut < net ||
      credits?.length !== 1 || credits[0].chainId !== 4663 || !isNativeToken(credits[0].token) || credits[0].amount !== net ||
      gross !== swapInput + fee.gasFee + fee.spicenetFee + fee.bridgeFee ||
      fees.preview?.gasQuoteSource !== 'estimated' || fees.preview.netAmount !== swapInput ||
      fees.sourceSpendCap !== cap || feeQuote?.sourceSpendCap !== cap || cap <= 0n || action.amount !== net ||
      !isAddressEqual(ctx.beneficiary, recipient) || !isAddressEqual(ctx.executorAddress, executor) ||
      ctx.chainId !== 4663 ||
      feeQuote?.batches?.length !== 3 || deposit.chainId !== source.chainId || pivot.chainId !== source.chainId ||
      request.domain !== 'spicenet' || request.chainId !== 4321 || request.calls.length !== 1 ||
      request.calls[0].to !== zeroAddress || request.calls[0].value !== 0n ||
      payout.chainId !== 4663 || payout.tokenTransfers?.length !== 1 || !payment ||
      payment.from !== 'escrow' || !isAddressEqual(payment.token, token) ||
      !isAddressEqual(payment.to, executor) || payment.amount !== gross ||
      !verifyPayout(payout.calls, token, swap.calls, swapInput, executor, ethCall(recipient, net, terms), [
        [SPICE_GAS_FEE_RECIPIENT, fee.gasFee + fee.bridgeFee],
        [SPICE_PLATFORM_FEE_RECIPIENT, fee.spicenetFee],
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
    operationKey, recipient, executor, source, cap, net, swapInput, gross, pivot, ...terms, withdrawalKey: withdrawal.idempotenceKey,
    gas: fee.gasFee, platform: fee.spicenetFee, bridge: fee.bridgeFee,
    sourceGas: pivot.gasFee, sourcePlatform: pivot.spicenetFee,
    sourceFeeSymbol: pivot.symbol, sourceFeeDecimals: pivot.decimals,
  }
}
