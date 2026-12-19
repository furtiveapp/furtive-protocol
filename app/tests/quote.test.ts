import test from 'node:test'
import assert from 'node:assert/strict'
import { buildLiquidityVenues, buildSpicenetWithdrawalBatch, UNIV4_ROBINHOOD_CONFIG, type Asset, type UseSpiceSupplyResult } from '@spicenet-io/spiceflow-ui'
import { getEscrowContractAddress, getTokenBySymbol, SPICE_GAS_FEE_RECIPIENT, SPICE_PLATFORM_FEE_RECIPIENT, type Call } from '@spicenet-io/spiceflow-core'
import { concatHex, encodeAbiParameters, encodeFunctionData, erc20Abi, pad, parseAbi, parseAbiParameters, toHex, zeroAddress, type Address, type Hex } from 'viem'
import { ethCall } from '../src/flow/delivery'
import { checkMarket, currentPosition, deliveryCall, liquidityVenues, parseBudget, readPlan } from '../src/flow/markets'

test('Ethereum funding uses Uniswap v3 without re-adding Metric or changing other networks', () => {
  const defaults = buildLiquidityVenues()
  const configured = buildLiquidityVenues(liquidityVenues)
  for (const side of ['input', 'output'] as const) {
    const venues = configured[side]
    assert.deepEqual(venues.filter(v => v.chainIds.includes(1)).map(v => v.name), ['Uniswap v3'])
    const other = (list: typeof venues) => list.filter(v => !v.chainIds.includes(1)).map(v => [v.name, v.chainIds])
    assert.deepEqual(other(venues), other(defaults[side]))
  }
})

const executor = '0x0000000000000000000000000000000000006a7f'
const recipient = '0xabcd123400000000000000000000000000007777'
const destination = { chainId: 4663, address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168' as Address, decimals: 6 }
const pivot = { ...getTokenBySymbol('USDC', 8453)!, chainId: 8453, address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' as Address }
const source: Asset = {
  ...pivot, owner: executor, location: 'embedded', _source: 'wallet', isNative: false,
  balance: 500_000n, balanceFormatted: 0.5, balanceUsd: 0.5,
}
// SDK 5.0.6 unsigned Base USDC quote on December 18. Settlement and fees use
// six decimals. Only the guaranteed native output is available for the deposit.
const gross = 498_829n
const sourceGas = 1_171n
const swapInput = 474_299n
const fees = { gasFee: 24_055n, spicenetFee: 475n, bridgeFee: 0n }
const native = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' as Address
const net = 309_965_687_112_695n
const terms = { nonce: 2, reserve: 20_000_000_000_000n }
const { permit2, universalRouter } = UNIV4_ROBINHOOD_CONFIG

function swapCalls(allowance = swapInput, permit = swapInput, spender = universalRouter): Call[] {
  const token = destination.address
  const expiry = 1797634629
  const swap = encodeAbiParameters(parseAbiParameters('((address,address,uint24,int24,address),bool,uint128,uint128,uint256,bytes)'), [
    [[zeroAddress, token, 500, 10, zeroAddress], false, swapInput, net, 0n, '0x'],
  ])
  const settle = encodeAbiParameters(parseAbiParameters('address,uint256'), [token, swapInput])
  const take = encodeAbiParameters(parseAbiParameters('address,address,uint256'), [zeroAddress, executor, 0n])
  const input = encodeAbiParameters(parseAbiParameters('bytes,bytes[]'), ['0x060c0e', [swap, settle, take]])
  return [
    { to: token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [permit2, allowance] }) },
    { to: permit2, value: 0n, data: encodeFunctionData({
      abi: parseAbi(['function approve(address,address,uint160,uint48)']), functionName: 'approve', args: [token, spender, permit, expiry],
    }) },
    { to: universalRouter, value: 0n, data: encodeFunctionData({
      abi: parseAbi(['function execute(bytes,bytes[],uint256) payable']), functionName: 'execute', args: ['0x10', [input], BigInt(expiry)],
    }) },
  ]
}

const weth = '0x0bd7d308f8e1639fab988df18a8011f41eacad73'
function wrappedCalls(venue: 'v3' | 'sushi' | 'metric'): Call[] {
  const token = destination.address
  const to = {
    v3: '0xcaf681a66d020601342297493863e78c959e5cb2',
    sushi: '0x1e406484F1F204b23cE84B9901C0171a738fd406',
    metric: '0x02201E6f13c41506c7Bb635d7543F98826229aB7',
  } as const
  const deadline = 1797634323n
  const data = venue === 'metric'
    ? concatHex(['0x87c0cdaa', encodeAbiParameters(parseAbiParameters('(address[],address[],bytes[],uint256,uint128,uint128,address,uint256)'), [
      [[token, weth], ['0x4FE1F689ef0bC081Cff239447EF644415B1EA45A'], ['0x'], 0n, swapInput, net, executor, deadline],
    ])])
    : concatHex([
      venue === 'v3' ? '0x04e45aaf' : '0x414bf389',
      encodeAbiParameters(parseAbiParameters('address,address,uint24,address'), [token, weth, 100, executor]),
      venue === 'v3' ? '0x' : toHex(deadline, { size: 32 }),
      encodeAbiParameters(parseAbiParameters('uint256,uint256,uint160'), [swapInput, net, 0n]),
    ])
  return [
    { to: token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [to[venue], swapInput] }) },
    { to: to[venue], value: 0n, data },
    { to: weth, value: 0n, data: concatHex(['0x2e1a7d4d', toHex(net, { size: 32 })]) },
  ]
}

test('follow top-ups and balance drops only for the original wallet position', () => {
  const selection = { ...source, positionId: 'base-eth', address: native, isNative: true, symbol: 'ETH', decimals: 18, balance: 4_000_000_000_000n }
  const funded = { ...selection, balance: 43_500_000_000_000n }
  assert.equal(currentPosition(selection, [funded]), funded)
  assert.equal(currentPosition(funded, [selection]), selection)
  assert.equal(currentPosition(selection, []), undefined)
  for (const other of [{ owner: recipient }, { address: source.address }, { location: 'external' as const },
    { chainId: 1 }, { decimals: 6 }, { isNative: false }]) {
    assert.equal(currentPosition(selection, [{ ...funded, ...other }]), undefined)
  }
})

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

function fixture(swap = swapCalls()) {
  const token = destination.address
  const call = ethCall(recipient, net, terms)
  const withdrawal = buildSpicenetWithdrawalBatch({
    userAddress: executor, destinationChainId: 4663, deliveryToken: token,
    deliveryAmount: gross, deliveryRecipient: executor, requestTimestampMs: 1797623212012,
  })!
  return {
    operationKey: '0x1234',
    fees: {
      source: { ...pivot, gasFee: sourceGas, spicenetFee: 0n }, destinationAmount: net, sourceSpendCap: source.balance,
      preview: { tokenAddress: token, gasQuoteSource: 'estimated', netAmount: swapInput, gasFee: fees.gasFee + sourceGas },
    },
    feeQuote: {
      sourceSpendCap: source.balance,
      swapInputAmount: swapInput, destinationAmount: net,
      destinationSwap: { venue: 'Uniswap v4', amountOut: 313_096_653_649_187n, amountOutMinimum: net, calls: swap },
      actionOutputCredits: [{ chainId: 4663, token: native, amount: net }],
      actionDefinition: {
        amount: net, calls: [call], context: {
          beneficiary: recipient, executorAddress: executor, outputRecipient: executor,
          feeToken: token, destinationToken: native, netAmount: net,
          grossAmount: gross, chainId: 4663, feeBreakdown: { ...fees },
        },
      },
      batches: [
        { chainId: source.chainId, calls: [
          deliveryCall(source.address, getEscrowContractAddress(source.chainId), gross),
          deliveryCall(source.address, SPICE_GAS_FEE_RECIPIENT, sourceGas),
        ] }, withdrawal,
        { chainId: 4663, calls: [
          deliveryCall(token, SPICE_PLATFORM_FEE_RECIPIENT, fees.spicenetFee),
          ...structuredClone(swap),
          deliveryCall(token, SPICE_GAS_FEE_RECIPIENT, fees.gasFee), call,
        ], tokenTransfers: [{ token, from: 'escrow', to: executor, amount: gross }] },
      ],
    },
  }
}

function read(f = fixture(), owner: Address = recipient, cap = source.balance, reviewed = terms) {
  return readPlan(f as unknown as UseSpiceSupplyResult, source, cap, owner, executor, destination.address, reviewed)
}

test('review binds SDK withdrawal, executor, source budget, fee split and ETH delivery to the current account', () => {
  const plan = read()
  assert.match(plan.withdrawalKey, /^0x77[0-9a-f]{62}$/)
  assert.equal(plan.swapInput + plan.gas + plan.platform + plan.bridge + plan.sourceGas, source.balance)
  assert.equal(plan.gross, gross)
  assert.equal(plan.net, net)
  assert.equal(plan.nonce, terms.nonce)
  assert.equal(plan.net - plan.reserve, 289_965_687_112_695n)
  assert.throws(() => read(fixture(), executor))
  assert.throws(() => read(fixture(), recipient, source.balance - 1n))
  const changed = fixture()
  changed.feeQuote.actionDefinition.context.feeBreakdown.gasFee++
  assert.throws(() => read(changed))
  const payout = fixture()
  payout.feeQuote.batches[2].calls.splice(-1, 1, ethCall(executor, net, terms))
  assert.throws(() => read(payout))
  const request = fixture()
  request.feeQuote.batches[1] = buildSpicenetWithdrawalBatch({
    userAddress: executor, destinationChainId: 4663, deliveryToken: destination.address,
    deliveryAmount: gross, deliveryRecipient: recipient,
  })!
  assert.throws(() => read(request))
})

test('a native payment must bind the reviewed nonce, reserve and exact amount after the swap', () => {
  const call = ethCall(recipient, net, terms)
  assert.equal(call.data, '0x4652540100000000000000020000000000000000000012309ce54000')
  assert.throws(() => read(fixture(), recipient, source.balance, { ...terms, nonce: terms.nonce + 1 }))
  assert.throws(() => read(fixture(), recipient, source.balance, { ...terms, reserve: terms.reserve + 1n }))
  for (const replacement of [
    ethCall(recipient, net - 1n, terms), ethCall(recipient, net + 1n, terms),
    { ...call, data: '0x' as const }, deliveryCall(destination.address, recipient, swapInput),
  ]) {
    const f = fixture()
    f.feeQuote.batches[2].calls.splice(-1, 1, replacement)
    assert.throws(() => read(f))
  }
})

test('the SDK must guarantee the exact ETH credit, output owner and USDG swap input', () => {
  const mutations: ((q: ReturnType<typeof fixture>['feeQuote']) => void)[] = [
    q => { q.actionDefinition.context.outputRecipient = recipient },
    q => { q.actionDefinition.context.beneficiary = executor },
    q => { q.actionDefinition.context.executorAddress = recipient },
    q => { q.actionDefinition.context.destinationToken = destination.address },
    q => { q.actionDefinition.context.feeToken = native },
    q => { q.actionDefinition.context.netAmount-- },
    q => { q.swapInputAmount++ },
    q => { q.destinationSwap.amountOutMinimum-- },
    q => { q.destinationSwap.amountOut = net - 1n },
    q => { q.actionOutputCredits[0].amount++ },
    q => { q.actionOutputCredits[0].amount-- },
    q => { q.actionOutputCredits[0].chainId = 8453 },
    q => { q.actionOutputCredits[0].token = destination.address },
    q => { q.actionOutputCredits.push(q.actionOutputCredits[0]) },
    q => { q.actionOutputCredits.pop() },
  ]
  for (const mutate of mutations) {
    const f = fixture()
    mutate(f.feeQuote)
    assert.throws(() => read(f), String(mutate))
  }
})

test('the accepted swap must match the batch and bound both USDG approvals to the swap input', () => {
  for (const calls of [
    swapCalls(swapInput + 1n), swapCalls(swapInput - 1n),
    swapCalls(swapInput, swapInput + 1n), swapCalls(swapInput, swapInput - 1n),
    swapCalls(swapInput, swapInput, recipient),
  ]) assert.throws(() => read(fixture(calls)))
  const changed = fixture()
  changed.feeQuote.batches[2].calls[3].data = '0x3593564c'
  assert.throws(() => read(changed))
  const redirected = swapCalls()
  redirected[2].to = recipient
  assert.throws(() => read(fixture(redirected)))
  const spendsEth = swapCalls()
  spendsEth[2].value = 1n
  assert.throws(() => read(fixture(spendsEth)))
})

test('matching quote and payout calldata must independently enforce the executor, exact input and guaranteed ETH', () => {
  const word = (v: bigint | Address) => pad(typeof v === 'bigint' ? toHex(v) : v).slice(2).toLowerCase()
  for (const venue of ['v4', 'v3', 'sushi', 'metric'] as const) {
    const calls = venue === 'v4' ? swapCalls() : wrappedCalls(venue)
    const router = venue === 'v4' ? 2 : 1
    assert.equal(read(fixture(calls)).net, net)
    function reject(index: number, before: bigint | Address, after: bigint | Address) {
      const changed = structuredClone(calls)
      const call = changed[index]
      call.data = call.data.replace(word(before), word(after)) as Hex
      assert.notEqual(call.data, calls[index].data)
      assert.throws(() => read(fixture(changed)), venue)
    }
    reject(router, swapInput, swapInput + 1n)
    reject(router, net, net - 1n)
    reject(router, executor, recipient)
    reject(router, destination.address, recipient)
    if (venue === 'v4') {
      calls[2].data = calls[2].data.replace('060c0e00', '060c0f00') as Hex
    } else {
      reject(router, weth, destination.address)
      reject(2, net, net - 1n)
      calls[2].to = recipient
    }
    assert.throws(() => read(fixture(calls)))
  }
})

test('the displayed net cannot mask a diverted fee, altered escrow debit or an extra transfer', () => {
  for (const mutate of [
    (q: ReturnType<typeof fixture>['feeQuote']) => { q.sourceSpendCap++ },
    (q: ReturnType<typeof fixture>['feeQuote']) => { q.batches[0].calls[0] = deliveryCall(source.address, executor, gross) },
    (q: ReturnType<typeof fixture>['feeQuote']) => { q.batches[0].calls[1] = deliveryCall(source.address, SPICE_GAS_FEE_RECIPIENT, sourceGas + 1n) },
    (q: ReturnType<typeof fixture>['feeQuote']) => { q.batches[2].calls[0] = deliveryCall(destination.address, executor, fees.spicenetFee) },
    (q: ReturnType<typeof fixture>['feeQuote']) => { q.batches[2].calls.unshift(deliveryCall(destination.address, executor, 1n)) },
  ]) {
    const f = fixture()
    mutate(f.feeQuote)
    assert.throws(() => read(f))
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
    return readPlan(flow as unknown as UseSpiceSupplyResult, eth, cap, recipient, executor, destination.address, terms)
  }
  assert.equal(read().net, net)
  assert.throws(() => read(cap + 1n))
  assert.throws(() => read(cap, cap + 1n))
  assert.throws(() => read(cap, cap, source.balance - 1n))
  assert.throws(() => read(cap, cap, source.balance, true))
})
