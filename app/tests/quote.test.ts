import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSpicenetWithdrawalBatch, type Asset, type UseSpiceSupplyResult } from '@spicenet-io/spiceflow-ui'
import { getEscrowContractAddress, getTokenBySymbol, SPICE_GAS_FEE_RECIPIENT, SPICE_PLATFORM_FEE_RECIPIENT } from '@spicenet-io/spiceflow-core'
import { encodeFunctionData, erc20Abi, type Address } from 'viem'
import { checkMarket, deliveryCall, parseBudget, readPlan } from '../src/flow/markets'

const executor = '0x0000000000000000000000000000000000006a7f'
const recipient = '0xabcd123400000000000000000000000000007777'
const destination = { chainId: 4663, address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168' as Address, decimals: 6 }
const pivot = { ...getTokenBySymbol('USDC', 8453)!, chainId: 8453, address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' as Address }
const source: Asset = {
  ...pivot, owner: executor, location: 'embedded', _source: 'wallet', isNative: false,
  balance: 25_000_000n, balanceFormatted: 25, balanceUsd: 25,
}
// Public SDK 5.0.6, unsigned 25 Base USDC input-inclusive quote, December 18.
const gross = 24_998_844n
const net = 24_958_715n
const fees = { gasFee: 15_170n, spicenetFee: 24_959n, bridgeFee: 0n }

test('rejects input precision loss or non-decimal budgets before estimating', () => {
  assert.equal(parseBudget('25.000000', 6), 25_000_000n)
  assert.equal(parseBudget('0.01', 18), 10n ** 16n)
  for (const s of ['25.0000001', '1e4', '-1', 'Infinity', '9'.repeat(78)]) assert.equal(parseBudget(s, 6), 0n)
})

test('requires both route mappings and gross USDG liquidity, including a one-unit deficit', () => {
  const id = 'evm:4663:' + destination.address.toLowerCase()
  const token = {
    tokenName: 'spiceUSDC', decimals: 6, receiptToken: 'same',
    chain_token_config_map: { [id]: { decimals: 6 }, ['evm:8453:' + pivot.address]: { decimals: 6 } },
  }
  const balance = {
    chainToken: id, receiptToken: 'same', chainTokenDecimals: 6, chainTokenBalance: String(gross),
  }
  const check = (b = balance, p = pivot) => checkMarket({ tokenConfigs: [token] }, { balances: [b] }, p, destination, gross)
  check()
  assert.throws(() => check({ ...balance, chainTokenBalance: String(gross - 1n) }), /smaller/)
  assert.throws(() => check({ ...balance, receiptToken: 'other' }), /unavailable/)
  assert.throws(() => check(balance, { ...pivot, decimals: 18 }), /unavailable/)
  assert.throws(() => check(balance, { ...pivot, chainId: 42161 }), /unavailable/)
})

function fixture() {
  const token = destination.address
  const call = deliveryCall(token, recipient, net)
  const withdrawal = buildSpicenetWithdrawalBatch({
    userAddress: executor, destinationChainId: 4663, deliveryToken: token,
    deliveryAmount: gross, deliveryRecipient: executor, requestTimestampMs: 1797623212012,
  })!
  return {
    operationKey: '0x1234',
    fees: {
      source: { ...pivot, gasFee: 1156n, spicenetFee: 0n }, destinationAmount: net, sourceSpendCap: source.balance,
      preview: { gasQuoteSource: 'estimated', netAmount: net, gasFee: fees.gasFee + 1156n },
    },
    feeQuote: {
      sourceSpendCap: source.balance,
      actionDefinition: {
        amount: net, calls: [call], context: {
          beneficiary: recipient, executorAddress: executor, destinationToken: token,
          grossAmount: gross, chainId: 4663, feeBreakdown: { ...fees },
        },
      },
      batches: [
        { chainId: source.chainId, calls: [
          deliveryCall(source.address, getEscrowContractAddress(source.chainId), gross),
          deliveryCall(source.address, SPICE_GAS_FEE_RECIPIENT, 1156n),
        ] }, withdrawal,
        { chainId: 4663, calls: [
          deliveryCall(token, SPICE_PLATFORM_FEE_RECIPIENT, fees.spicenetFee),
          deliveryCall(token, SPICE_GAS_FEE_RECIPIENT, fees.gasFee), call,
        ], tokenTransfers: [{ token, from: 'escrow', to: executor, amount: gross }] },
      ],
    },
  }
}

test('review binds SDK withdrawal, executor, source budget, fee split and delivery to the current account', () => {
  function read(f = fixture(), owner: Address = recipient, cap = source.balance) {
    return readPlan(f as unknown as UseSpiceSupplyResult, source, cap, owner, executor, destination.address)
  }
  const plan = read()
  assert.match(plan.withdrawalKey, /^0x77[0-9a-f]{62}$/)
  assert.equal(plan.net + plan.gas + plan.platform + plan.bridge + plan.sourceGas, source.balance)
  assert.equal(plan.gross, gross)
  assert.throws(() => read(fixture(), executor))
  assert.throws(() => read(fixture(), recipient, source.balance - 1n))
  const changed = fixture()
  changed.feeQuote.actionDefinition.context.feeBreakdown.gasFee++
  assert.throws(() => read(changed))
  const payout = fixture()
  payout.feeQuote.batches[2].calls[2] = deliveryCall(destination.address, executor, net)
  assert.throws(() => read(payout))
  const request = fixture()
  request.feeQuote.batches[1] = buildSpicenetWithdrawalBatch({
    userAddress: executor, destinationChainId: 4663, deliveryToken: destination.address,
    deliveryAmount: gross, deliveryRecipient: recipient,
  })!
  assert.throws(() => read(request))
})

test('the displayed net cannot mask a diverted fee, altered escrow debit or an extra transfer', () => {
  for (const mutate of [
    (q: ReturnType<typeof fixture>['feeQuote']) => { q.sourceSpendCap++ },
    (q: ReturnType<typeof fixture>['feeQuote']) => { q.batches[0].calls[0] = deliveryCall(source.address, executor, gross) },
    (q: ReturnType<typeof fixture>['feeQuote']) => { q.batches[0].calls[1] = deliveryCall(source.address, SPICE_GAS_FEE_RECIPIENT, 1157n) },
    (q: ReturnType<typeof fixture>['feeQuote']) => { q.batches[2].calls[0] = deliveryCall(destination.address, executor, fees.spicenetFee) },
    (q: ReturnType<typeof fixture>['feeQuote']) => { q.batches[2].calls.unshift(deliveryCall(destination.address, executor, 1n)) },
  ]) {
    const f = fixture()
    mutate(f.feeQuote)
    assert.throws(() => readPlan(f as unknown as UseSpiceSupplyResult, source, source.balance, recipient, executor, destination.address))
  }
})

test('a source swap cannot increase the native budget or approval, or underfund the escrow', () => {
  const cap = 10n ** 16n
  const eth = { ...source, address: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' as Address, isNative: true, decimals: 18, symbol: 'ETH', balance: cap }
  const wrapped = '0x4200000000000000000000000000000000000006'
  const router = '0x2626664c2603336E57B271c5C0b26F421741e481'
  const read = (value = cap, allowance = cap, minimum = source.balance, changed = false) => {
    const calls = [
      { to: wrapped, value, data: '0xd0e30db0' },
      { to: wrapped, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [router, allowance] }) },
      { to: router, value: 0n, data: '0x04e45aaf' },
    ]
    const f = fixture()
    f.fees.sourceSpendCap = f.feeQuote.sourceSpendCap = cap
    const swap = { calls: structuredClone(calls), amountOutMinimum: minimum }
    if (changed) calls[2].data = '0x00000000'
    const [deposit, ...rest] = f.feeQuote.batches
    const flow = { ...f, quote: { sourceSwap: swap }, feeQuote: {
      ...f.feeQuote, batches: [{ ...deposit, calls: [...calls, ...deposit.calls] }, ...rest],
    } }
    return readPlan(flow as unknown as UseSpiceSupplyResult, eth, cap, recipient, executor, destination.address)
  }
  assert.equal(read().net, net)
  assert.throws(() => read(cap + 1n))
  assert.throws(() => read(cap, cap + 1n))
  assert.throws(() => read(cap, cap, source.balance - 1n))
  assert.throws(() => read(cap, cap, source.balance, true))
})
