import { useCallback, useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  getChainIdsByNetwork, getChainMeta, getDelegateContract, getTokensForChain, isNativeToken, NATIVE_TOKEN_ADDRESS, requireViemChain,
} from '@spicenet-io/spiceflow-core'
import { assetCapability, assetPositionId, isSpiceflowError, relayerService, useSpiceSupply, type Asset } from '@spicenet-io/spiceflow-ui'
import { createPublicClient, http, isAddressEqual, zeroAddress, type Address } from 'viem'
import { estimateL1Fee } from 'viem/op-stack'
import { base } from 'viem/chains'
import { CHAIN, USDG, VAULT } from '../lib/config'
import { checkLiquidity, currentPosition, deliveryCall, liquidityVenues, parseBudget, readPlan } from './markets'
import { ethCall, type VaultTerms } from './delivery'
import { rpcOverrides as publicRpc } from './rpc'

export const api = 'https://tx-submission-api.spicenet.io'
export const rpcOverrides = { ...publicRpc, 4663: CHAIN.rpcUrls.default.http[0] } as Record<number, string>
export const usdg = { chainId: 4663, address: USDG, decimals: 6, symbol: 'USDG' } as const
const nativeEth = { chainId: 4663, address: NATIVE_TOKEN_ADDRESS, decimals: 18, symbol: 'ETH' } as const
export const networks = getChainIdsByNetwork('mainnet').map(id => {
  const chain = requireViemChain(id)
  const url = rpcOverrides[id] ?? getChainMeta(id)?.rpcUrl
  if (!url) throw Error('Missing RPC for ' + chain.name)
  return {
    id, label: id === 56 ? 'BNB Chain' : getChainMeta(id)!.displayName,
    chain: { ...chain, rpcUrls: { default: { http: [url] } } },
  }
})
const sourceChains = networks.map(n => n.id).filter(id => id !== usdg.chainId)
export const slippage = 0.01

// The controller requires an owner and balance even for unsigned estimates. Never
// include these positions in live inventory or enable submission with this account.
export const previewExecutor = '0x0000000000000000000000000000000000006a7f'
export const previewSources = networks.filter(n => n.id !== usdg.chainId).flatMap(({ id, chain }) => {
  const tokens: Pick<Asset, 'address' | 'symbol' | 'name' | 'decimals'>[] = getTokensForChain(id)
    .map(({ address, symbol, name, decimals }) => ({ address: address as Address, symbol, name, decimals }))
  if (!tokens.some(t => isNativeToken(t.address))) tokens.push({ address: zeroAddress, ...chain.nativeCurrency })
  return tokens.map((token): Asset => ({
    ...token, chainId: id, owner: previewExecutor, location: 'embedded', _source: 'wallet',
    isNative: isNativeToken(token.address), balance: 1_000_000n * 10n ** BigInt(token.decimals),
    balanceFormatted: 1_000_000, balanceUsd: 0,
  })).filter(a => assetCapability(a, 'spend-source', { rpcOverrides, liquidityVenues, isWhitelistGateActive: false }, nativeEth).eligible)
})

type Plan = ReturnType<typeof readPlan>
export type Review = Plan & { registration: boolean; delegations: number[]; nativeSymbol: string; externalGas?: bigint }

function rpc(id: number) {
  const network = networks.find(n => n.id === id)!
  return createPublicClient({ chain: network.chain, transport: http(undefined, { timeout: 8_000, retryCount: 0 }) })
}

// Mirror the SDK's installed-delegation check for the signature summary. Only the
// SDK requests authorizations and signs the intent.
async function needsDelegation(id: number, owner: Address) {
  const client = rpc(id)
  const address = getDelegateContract(id)
  if (!address) throw Error('This chain cannot authorize funding.')
  const [chainId, code, implementation] = await Promise.all([
    client.getChainId(), client.getCode({ address: owner }), client.getCode({ address }),
  ])
  if (chainId !== id || !implementation || implementation === '0x') throw Error('Check the funding network.')
  return code?.toLowerCase() !== '0xef0100' + address.slice(2).toLowerCase()
}

async function externalGas({ source, executor, cap }: Plan) {
  if (source.location !== 'external') return
  const client = rpc(source.chainId)
  const transfer = source.isNative ? { to: executor, value: cap } : deliveryCall(source.address, executor, cap)
  const tx = { account: source.owner!, ...transfer }
  const [gas, price, l1, fees, balance] = await Promise.all([
    client.estimateGas(tx), client.getGasPrice(),
    source.chainId === base.id ? estimateL1Fee(client, { ...tx, chain: base }) : 0n,
    client.estimateFeesPerGas(), client.getBalance({ address: source.owner! }),
  ])
  // The SDK reserves 120% of the maximum gas fee before prompting for
  // the external transfer. Check it here too, before admitting the action.
  const reservePrice = fees.maxFeePerGas ?? fees.gasPrice
  if (!reservePrice || !gas || !price) throw Error('Unable to estimate wallet gas.')
  const reserve = (gas * reservePrice * 120n + 99n) / 100n + l1
  if (balance < reserve + (source.isNative ? cap : 0n))
    throw Error('Not enough ' + client.chain.nativeCurrency.symbol + ' for network gas in your source wallet.')
  return gas * price + l1
}

async function needsRegistration(executor: Address) {
  try {
    await relayerService.getWallet(executor)
    return false
  } catch (error) {
    if (isSpiceflowError(error) && (error.context.httpStatus === 400 || error.context.httpStatus === 404) &&
        /not found/i.test(error.message + String(error.context.responseBody))) return true
    throw Error('Could not verify your Flow wallet registration.')
  }
}

async function inspect(plan: Plan, preview: boolean, signal: AbortSignal): Promise<Review> {
  const ids = [plan.source.chainId, usdg.chainId]
  const [, gas, needed, capabilities, registration] = await Promise.all([
    checkLiquidity(plan.pivot, usdg, plan.gross, signal),
    externalGas(plan),
    preview ? [true, true] : Promise.all(ids.map(id => needsDelegation(id, plan.executor))),
    relayerService.getExecutionCapabilities({ signal }),
    preview || needsRegistration(plan.executor),
  ])
  if (!capabilities.automaticContinuation || !capabilities.admissionBeforeFunding)
    throw Error('Funding is temporarily unavailable.')
  return {
    ...plan, registration, delegations: ids.filter((_, i) => !capabilities.installedUserDelegation || needed[i]),
    nativeSymbol: requireViemChain(plan.source.chainId).nativeCurrency.symbol, externalGas: gas,
  }
}

type Params = {
  terms?: VaultTerms
  source: Asset | null
  amount: string
  recipient: Address
  executor: Address
  preview?: boolean
  submitDisabled?: boolean
  beforeSubmit: (review: Review) => Promise<void>
  onSuccess: (hash: string) => Promise<void>
}

export function useFundingQuote({
  source, amount, recipient, executor, terms, preview = false, beforeSubmit, onSuccess, submitDisabled,
}: Params) {
  const cap = source ? parseBudget(amount, source.decimals) : 0n
  const selectedAsset = useMemo(() => source && cap > 0n ? { asset: source, amount } : null, [source, amount, cap])
  const nonce = terms?.nonce
  const reserve = terms?.reserve
  const buildActionCalls = useCallback((net: bigint) => {
    if (nonce === undefined || reserve === undefined) throw Error('Waiting for the ETH deposit fee.')
    return [ethCall(recipient, net, { nonce, reserve })]
  }, [recipient, nonce, reserve])
  const flow = useSpiceSupply({
    amountDirection: 'input-inclusive', selectedAsset: terms ? selectedAsset : null, destinationToken: nativeEth, recipient, sourceChains,
    includeExternalWalletAssets: true, includeCrossChainEmbeddedAssets: true, maxSlippage: slippage,
    quoteOnlyAccount: preview ? previewExecutor : undefined, buildActionCalls,
    submitDisabled: preview || submitDisabled, onSuccess,
    async beforeSubmit(accepted) {
      if (preview || submitDisabled || error || !review || relayerService.getBaseUrl() !== api ||
          accepted.operationKey !== review.operationKey || accepted.feeQuote !== flow.feeQuote)
        throw Error('Review the current wallet and quote.')
      const fresh = await inspect(review, false, AbortSignal.timeout(12_000))
      if (fresh.registration !== review.registration || fresh.delegations.join() !== review.delegations.join())
        throw Error('The wallet authorizations changed. Review the quote again.')
      await beforeSubmit(review)
    },
  })

  const sources = preview ? previewSources : flow.assets.selectable.filter(a => {
    const owner = a.location === 'external' ? flow.assets.externalAddress : executor
    return a._source === 'wallet' && sourceChains.includes(a.chainId) && a.owner && owner &&
      isAddressEqual(a.owner, owner) && !isAddressEqual(a.owner, recipient) && !a.balanceError && !a.balanceStatus
  })
  const selected = source && currentPosition(source, sources)
  let plan: Plan | undefined
  let mismatch = false
  let error = flow.fees.error || flow.quote.quoteError || flow.capability?.reason || null
  if (source && terms && cap > 0n && flow.fees.ready && !error) {
    if (CHAIN.id !== usdg.chainId || [zeroAddress, VAULT, executor].some(a => isAddressEqual(recipient, a)) ||
        (!preview && (isAddressEqual(executor, previewExecutor) || !flow.assets.embeddedWalletAddress ||
          !isAddressEqual(flow.assets.embeddedWalletAddress, executor))))
      error = 'Check your funding wallet and Furtive address.'
    else if (!selected || selected.balance < cap)
      error = 'Check the available balance and selected wallet.'
    else if (selected.balance === source.balance) {
      try { plan = readPlan(flow, selected, cap, recipient, executor, USDG, terms) }
      catch { mismatch = true }
    }
  }
  // The SDK can still expose the previous fee batch while a swap or the
  // deposit terms change. Refresh once per input, never accept a mixed plan.
  const [retried, setRetried] = useState<string>()
  const { status, quote } = flow
  const key = source && [assetPositionId(source), recipient, executor, cap, nonce, reserve].join('/')
  const idle = (preview || !submitDisabled) && !status.isExecuting && !status.pending && !status.finalizing &&
    !status.actionId && !status.submissionStatus && !status.txHash && !status.finalizationError
  const retry = mismatch && idle && !quote.isQuoting && !flow.fees.isLoading && key
  useEffect(() => {
    if (plan && retried) setRetried(undefined)
    if (!retry || retried === retry) return
    setRetried(retry)
    quote.refreshQuote()
  }, [retry, retried, quote.refreshQuote, !!plan])
  if (retry && retried === retry) error = 'Unable to verify this ETH quote.'
  const checks = useQuery({
    queryKey: ['furtive-quote', preview, recipient, executor, plan?.operationKey, plan?.withdrawalKey, plan?.net.toString(), nonce, reserve?.toString()],
    enabled: !!plan,
    queryFn: ({ signal }) => inspect(plan!, preview, AbortSignal.any([signal, AbortSignal.timeout(12_000)])),
    retry: 1, refetchInterval: 30_000, gcTime: 0,
  })
  if (plan && checks.error)
    error = checks.error.message.length < 100 ? checks.error.message : 'Could not verify the USDG route.'
  if (error && /parent posting fees|parent fee accounting/i.test(error))
    error = 'Network fees are unavailable on this chain. Choose a different network.'
  const review = plan && !error && checks.data ? checks.data : null
  return { flow, sources, selected, review, error }
}
