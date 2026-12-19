import test from 'node:test'
import assert from 'node:assert/strict'
import { getEscrowContractAddress, SPICE_GAS_FEE_RECIPIENT, SPICE_PLATFORM_FEE_RECIPIENT } from '@spicenet-io/spiceflow-core'
import { type AcceptedActionStatus } from '@spicenet-io/spiceflow-ui'
import { encodeAbiParameters, keccak256, pad, parseAbiParameters, toHex, TransactionReceiptNotFoundError, type Address, type TransactionReceipt } from 'viem'
import { ethCall, fundingHistoryKey, originalPayout, readDelivery, reconcileFunding, unfundedCancellation } from '../src/flow/delivery'

const token = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168'
const payer = '0x2222222222222222222222222222222222222222'
const recipient = '0xabcd123400000000000000000000000000007777'
const other = '0x1111111111111111111111111111111111111111'
const escrow = getEscrowContractAddress(4663)
const hash = pad('0x01')
const blockHash = pad('0x02')
const withdrawalKey = pad('0x77', { dir: 'right' })
const gross = 24_998_844n
const net = 24_958_715n
const plan = { withdrawalKey, gross, net }

function receipt() {
  const transfer = (from: Address, to: Address, amount: bigint) => ({
    address: token, data: pad(toHex(amount)),
    topics: [keccak256(toHex('Transfer(address,address,uint256)')), pad(from), pad(to)],
  })
  const logs = [
    transfer(escrow, payer, gross),
    {
      address: escrow,
      topics: [keccak256(toHex('WithdrawalProcessed(bytes32,string,(bytes32,string,uint256,uint256,string,(address,address,uint256)[]))')), withdrawalKey, keccak256(toHex(payer))],
      data: encodeAbiParameters(parseAbiParameters('(bytes32,string,uint256,uint256,string,(address,address,uint256)[])'),
        [[withdrawalKey, payer, 0n, 100n, '', [[token, payer, gross]]]]),
    },
    transfer(payer, SPICE_GAS_FEE_RECIPIENT, 15_170n),
    transfer(payer, SPICE_PLATFORM_FEE_RECIPIENT, 24_959n),
    transfer(payer, recipient, net),
  ]
  const base = { blockNumber: 100n, blockHash, transactionHash: hash }
  return { ...base, status: 'success', logs: logs.map((l, logIndex) => ({ ...base, ...l, logIndex, removed: false })) } as TransactionReceipt
}

test('only the verified net transfer counts for this Furtive address', () => {
  const proof = receipt()
  assert.deepEqual(readDelivery(proof, hash, token, payer, recipient, plan), { amount: net, hash })
  assert.equal(readDelivery(proof, hash, token, payer, other), null)
  assert.throws(() => readDelivery(proof, hash, token, payer, other, plan))
  assert.throws(() => readDelivery(proof, hash, token, other, recipient, plan))
  assert.throws(() => readDelivery(proof, hash, token, payer, recipient, { ...plan, net: net + 1n }))
  assert.throws(() => readDelivery(proof, hash, token, payer, recipient, { ...plan, withdrawalKey: hash }))
})

test('rejects incomplete, reverted, duplicated, wrong-contract and unrelated receipts', () => {
  for (const change of [
    (p: TransactionReceipt) => { p.status = 'reverted' },
    (p: TransactionReceipt) => p.logs.splice(0, 1),
    (p: TransactionReceipt) => p.logs.pop(),
    (p: TransactionReceipt) => p.logs.push(p.logs[4]),
    (p: TransactionReceipt) => { p.logs[4].address = other },
    (p: TransactionReceipt) => { p.logs[4].removed = true },
    (p: TransactionReceipt) => { p.logs[1].address = other },
    (p: TransactionReceipt) => { p.logs[0].transactionHash = blockHash },
    (p: TransactionReceipt) => { p.logs[0].blockHash = hash },
  ]) {
    const proof = receipt()
    change(proof)
    assert.throws(() => readDelivery(proof, hash, token, payer, recipient))
  }
})

test('reopen uses the original destination step, retaining a hold after source payment or ambiguous broadcast', () => {
  const steps = [8453, 4321, 4663].map((chainId, index) => ({ chainId, index, status: 'error', transactionHash: null as string | null }))
  const action = { user: payer, autoContinue: true, actionId: 'first', intents: [{ steps }] } as AcceptedActionStatus
  assert.equal(originalPayout(action, payer), undefined)
  assert.equal(unfundedCancellation(action, 'unresolved'), false)
  assert.equal(unfundedCancellation(action, 'cancelled'), true)
  steps[0].transactionHash = blockHash
  assert.equal(unfundedCancellation(action, 'cancelled'), false)
  steps[0].status = 'success'
  steps[2].transactionHash = hash
  assert.equal(originalPayout(action, payer), hash)
  assert.throws(() => originalPayout(action, other))
  steps[2].chainId = 46630
  assert.throws(() => originalPayout(action, payer))
})

function action(id: string, status: string, payout: string | null): AcceptedActionStatus {
  const steps = [8453, 4321, 4663].map((chainId, index) => ({
    chainId, index, status: index === 0 ? 'success' : status,
    transactionHash: [blockHash, null, payout][index],
  }))
  return {
    actionId: id, createdAt: '2026-12-18T00:00:00Z', user: payer, autoContinue: true, status,
    intents: [{ intentId: id + '/0', status, steps }],
  }
}

test('an older stopped payout retains its own hold and support ID despite a newer success', async () => {
  const newest = action('newest', 'success', hash)
  const stopped = action('stopped', 'error', null)
  for (const outcome of ['unresolved', 'cancelled', 'offline']) {
    const reads: string[] = []
    const result = await reconcileFunding([newest, stopped], payer, new AbortController().signal,
      async tx => { reads.push(tx); return { hash: tx, amount: net } },
      async id => { reads.push(id); if (outcome === 'offline') throw Error('offline'); return outcome })
    assert.deepEqual(reads, ['stopped'])
    assert.deepEqual(result, { action: stopped, paid: null, stopped: true })
  }
})

test('history comparison sees older step changes before submission and during recovery', () => {
  const history = [action('newest', 'success', hash), action('older', 'error', null)]
  const key = fundingHistoryKey(history)
  assert.equal(fundingHistoryKey(structuredClone(history)), key)
  history[1].intents[0].steps[2].transactionHash = blockHash
  assert.notEqual(fundingHistoryKey(history), key)
})

test('a verified payout elsewhere and an unfunded cancellation neither hide nor block the latest local credit', async () => {
  const elsewhere = action('elsewhere', 'error', blockHash)
  const cancelled = action('unfunded', 'error', null)
  cancelled.intents[0].steps[0] = { index: 0, chainId: 8453, status: 'error', transactionHash: null }
  const latest = action('latest', 'success', hash)
  const old = action('historical', 'success', withdrawalKey)
  const reads: string[] = []
  const result = await reconcileFunding([elsewhere, cancelled, latest, old], payer, new AbortController().signal,
    async tx => { reads.push(tx); return tx === blockHash ? null : { hash: tx, amount: net } },
    async id => { reads.push(id); return 'cancelled' })
  assert.deepEqual(reads, [blockHash, 'unfunded', hash])
  assert.deepEqual(result, { action: latest, paid: { hash, amount: net }, stopped: false })
})


const terms = { nonce: 2, reserve: 22_000_000_000_000n }
const native = 309_965_687_112_695n
const nativePlan = { ...plan, ...terms, net: native, swapInput: net, platform: 24_959n, gas: 15_170n, bridge: 0n }

function ethReceipt(to: Address = recipient, amount = native, metadata = terms) {
  const proof = receipt()
  // The non-fee USDG transfer goes to a pool, never to the deposit wallet.
  const pool = proof.logs[4]
  pool.topics[2] = pad(other)
  const payment = ethCall(to, amount, metadata)
  const call = {
    ...pool, address: payer, logIndex: 5,
    topics: [keccak256(toHex('CallExecuted(address,address,address,uint256,bytes,bytes)')), pad(other), pad(payer), pad(to)],
    data: encodeAbiParameters(parseAbiParameters('uint256,bytes,bytes'), [amount, payment.data, '0x']),
  }
  const batch = {
    ...pool, address: payer, logIndex: 6,
    topics: [keccak256(toHex('BatchExecuted(uint256,(address,uint256,bytes)[])')), pad(toHex(100n))],
    data: encodeAbiParameters(parseAbiParameters('(address,uint256,bytes)[]'), [[[to, amount, payment.data]]]),
  }
  proof.logs.push(call as typeof pool, batch as typeof pool)
  return proof
}

test('native delivery requires the last executed ETH call, reviewed USDG debit and original vault terms', () => {
  const incomplete = ethReceipt()
  incomplete.logs.splice(5, 1)
  assert.throws(() => readDelivery(incomplete, hash, token, payer, recipient))
  const proof = ethReceipt()
  const result = { hash, recipient, amount: native, ...terms }
  assert.deepEqual(readDelivery(proof, hash, token, payer, recipient, nativePlan), result)
  assert.deepEqual(readDelivery(proof, hash, token, payer, recipient), result)
  assert.equal(readDelivery(ethReceipt(other), hash, token, payer, recipient), null)
  for (const bad of [
    receipt(), ethReceipt(other), ethReceipt(recipient, native - 1n),
    ethReceipt(recipient, native, { ...terms, nonce: 3 }),
    ethReceipt(recipient, native, { ...terms, reserve: terms.reserve + 1n }),
  ]) assert.throws(() => readDelivery(bad, hash, token, payer, recipient, nativePlan))
  for (const changed of [{ platform: 1n }, { gas: 1n }, { swapInput: net + 1n }, { gross: gross + 1n }]) {
    assert.throws(() => readDelivery(proof, hash, token, payer, recipient, { ...nativePlan, ...changed }))
  }
})

test('rejects spoofed ETH events, mismatched final batch, duplicate native calls and missing settlement', () => {
  for (const mutate of [
    (r: TransactionReceipt) => { r.logs[5].address = other },
    (r: TransactionReceipt) => { r.logs[5].topics[2] = pad(other) },
    (r: TransactionReceipt) => { r.logs[5].removed = true },
    (r: TransactionReceipt) => { r.logs[6] = ethReceipt(other).logs[6] },
    (r: TransactionReceipt) => { r.logs[6].blockHash = hash },
    (r: TransactionReceipt) => r.logs.push(r.logs[5]),
    (r: TransactionReceipt) => r.logs.splice(4, 1),
    (r: TransactionReceipt) => r.logs.splice(1, 1),
  ]) {
    const r = ethReceipt()
    mutate(r)
    assert.throws(() => readDelivery(r, hash, token, payer, recipient, nativePlan))
  }
})

test('direct ETH detection across the lifetime of tagged payments', async t => {
  // Reuse the real receipt decoder, with only the public RPC boundary stubbed.
  const { createServer } = await import('vite')
  const { resolve } = await import('node:path')
  Object.defineProperty(globalThis, 'localStorage', { value: { getItem: (key: string) => key === 'furtive.network' ? 'mainnet' : null }, configurable: true })
  const vite = await createServer({
    configFile: false, envFile: false,
    define: { 'import.meta.env.VITE_MAINNET_OPEN': '"1"' },
    resolve: {
      alias: { '@sdk': resolve('../sdk/src') },
      dedupe: ['viem', 'poseidon-lite', '@zk-kit/lean-imt', '@scure/bip39', '@noble/hashes'],
    },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null, fs: { allow: [resolve('..')] } },
    optimizeDeps: { noDiscovery: true },
  })
  t.after(() => vite.close())
  const { client } = await vite.ssrLoadModule('/src/lib/furtive.ts')
  const { classifyArrival, verifyDelivery } = await vite.ssrLoadModule('/src/flow/recovery.ts')
  const first = 141_000_000n
  const head = first + 360_000n
  const payment = ethCall(recipient, native, terms)
  const event = { address: payer, transactionHash: hash, args: payment, removed: false, blockNumber: head }
  const ranges: [bigint, bigint][] = []
  let expectedRecipient: Address = recipient
  let logs = [event]
  let latest = native
  let failingBlock: bigint | undefined
  Object.assign(client, {
    getBlockNumber: async () => head,
    getChainId: async () => 4663,
    getBlock: async () => ({ hash: blockHash }),
    getTransactionCount: async () => terms.nonce + 1,
    getBalance: async ({ blockNumber }: { blockNumber?: bigint }) => blockNumber === undefined ? latest : native,
    getLogs: async ({ fromBlock, toBlock, args }: { fromBlock: bigint; toBlock: bigint; args: { to: Address } }) => {
      assert.ok(fromBlock <= toBlock && toBlock - fromBlock < 30_000n)
      assert.equal(args.to, expectedRecipient)
      ranges.push([fromBlock, toBlock])
      if (failingBlock !== undefined && fromBlock <= failingBlock && failingBlock <= toBlock) throw Error('RPC offline')
      return logs.filter(l => l.blockNumber >= fromBlock && l.blockNumber <= toBlock)
    },
    getTransactionReceipt: async ({ hash: tx }: { hash: typeof hash }) => {
      const blockNumber = logs.find(l => l.transactionHash === tx)!.blockNumber
      const receipt = ethReceipt()
      return { ...receipt, blockNumber, transactionHash: tx,
        logs: receipt.logs.map(l => ({ ...l, blockNumber, transactionHash: tx })) }
    },
  })
  const full = native - terms.reserve
  const check = (credit: bigint) => classifyArrival(recipient, native, async () => credit)

  await t.test('a new payout can catch up on the RPC without accepting a reverted receipt', async () => {
    const read = client.getTransactionReceipt
    let reads = 0
    try {
      client.getTransactionReceipt = async () => {
        if (++reads === 1) throw new TransactionReceiptNotFoundError({ hash })
        return reads === 2 ? ethReceipt() : { ...ethReceipt(), status: 'reverted' }
      }
      const delivery = await verifyDelivery(hash, payer, recipient, nativePlan)
      assert.equal(delivery.amount, native)
      assert.equal(reads, 2)
      await assert.rejects(verifyDelivery(hash, payer, recipient, nativePlan), /unconfirmed/)
      assert.equal(reads, 3)
    } finally { client.getTransactionReceipt = read }
  })

  await t.test('an old direct balance needs no recent zero balance or manual confirmation', async () => {
    logs = []
    assert.equal(await check(0n), 'direct')
    let next = head
    for (const [from, to] of ranges.sort((a, b) => Number(b[1] - a[1]))) {
      assert.equal(to, next)
      next = from - 1n
    }
    assert.equal(next, first - 1n)
  })

  await t.test('a used nonce alone never clears a tagged payment, including at either chunk boundary', async () => {
    for (const blockNumber of [head, head - 29_999n, head - 30_000n, first]) {
      logs = [{ ...event, blockNumber }]
      assert.equal(await check(0n), 'flow')
      assert.equal(await check(full - 1n), 'flow')
      assert.equal(await check(full), 'direct')
    }
    logs = [{ ...event, removed: true }, { ...event, args: { ...payment, data: '0x' } }]
    assert.equal(await check(0n), 'direct')
  })

  await t.test('a credited recent transfer cannot hide an unresolved older payment', async () => {
    logs = [event, { ...event, blockNumber: first + 5n, transactionHash: withdrawalKey }]
    assert.equal(await classifyArrival(recipient, native, async (p: { hash: string }) => p.hash === hash ? full : 0n), 'flow')
    assert.equal(await check(full), 'direct')
  })

  await t.test('only a provably unused address can skip older pages, and recent tags still count', async () => {
    const getBalance = client.getBalance
    const getTransactionCount = client.getTransactionCount
    const old = { ...event, blockNumber: first }
    try {
      logs = [old]
      client.getBalance = async (r: { blockNumber?: bigint }) => {
        if (r.blockNumber === head - 2_048n) throw Error('pruned')
        return native
      }
      assert.equal(await check(0n), 'flow')
      client.getBalance = async (r: { blockNumber?: bigint }) => r.blockNumber === head - 2_048n ? 0n : native
      assert.equal(await check(0n), 'flow')
      client.getTransactionCount = async () => 0
      logs = [event]
      ranges.length = 0
      assert.equal(await check(0n), 'flow')
      assert.equal(ranges.length, 1)
      logs = []
      assert.equal(await check(0n), 'direct')
      client.getBalance = getBalance
      logs = [old]
      assert.equal(await check(0n), 'flow')
    } finally {
      client.getBalance = getBalance
      client.getTransactionCount = getTransactionCount
    }
  })

  await t.test('closing the sheet stops the scan before another batch starts', async () => {
    logs = []
    ranges.length = 0
    const controller = new AbortController()
    const getLogs = client.getLogs
    client.getLogs = async (r: Parameters<typeof getLogs>[0]) => {
      controller.abort()
      return getLogs(r)
    }
    try {
      await assert.rejects(classifyArrival(recipient, native, async () => 0n, controller.signal), { name: 'AbortError' })
      assert.ok(ranges.length > 0 && ranges.length <= 6)
    } finally {
      client.getLogs = getLogs
    }
  })

  await t.test('the local scan cursor only skips finalized, tag-free history', async t => {
    const storage = new Map<string, string>()
    const original = globalThis.localStorage
    const { getBlock, getBlockNumber } = client
    const cache = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    }
    Object.defineProperty(globalThis, 'localStorage', { value: cache, configurable: true })
    t.after(() => {
      Object.defineProperty(globalThis, 'localStorage', { value: original, configurable: true })
      Object.assign(client, { getBlock, getBlockNumber })
      latest = native
      failingBlock = undefined
    })
    let tip = head
    let finalized = head - 5_000n
    let canonical = blockHash
    client.getBlockNumber = async () => tip
    client.getBlock = async ({ blockNumber, blockTag }: { blockNumber?: bigint; blockTag?: string }) => {
      if (blockTag === 'finalized') return { number: finalized, hash: canonical }
      return { number: blockNumber, hash: blockNumber === first + 1n ? blockHash : canonical }
    }
    const scan = (address: Address = recipient, credit = 0n) => {
      ranges.length = 0
      return classifyArrival(address, native, async () => credit)
    }

    await t.test('repeat checks start after the last finalized block and re-read the live tail', async () => {
      logs = []
      assert.equal(await scan(), 'direct')
      assert.equal(ranges.length, 13)
      tip += 50n
      finalized += 50n
      assert.equal(await scan(), 'direct')
      assert.deepEqual(ranges, [[head - 4_999n, tip]])
      assert.equal(await scan(), 'direct')
      assert.deepEqual(ranges, [[finalized + 1n, tip]])
      logs = [{ ...event, blockNumber: finalized + 1n }]
      assert.equal(await scan(), 'flow')
      logs = []
      expectedRecipient = other
      try {
        assert.equal(await scan(other), 'direct')
      } finally {
        expectedRecipient = recipient
      }
      assert.equal(ranges.length, 13)
      assert.equal(storage.size, 2)
    })

    await t.test('a credited tag is never cached as empty and does not force a full rescan', async () => {
      storage.clear()
      logs = [{ ...event, blockNumber: first + 1n }]
      assert.equal(await scan(recipient, full), 'direct')
      assert.equal(await scan(), 'flow')
      assert.ok(ranges.some(([a, b]) => a <= first + 1n && first + 1n <= b))
      assert.ok(ranges.length < 13)
      assert.ok(![...storage.values()].join('').includes(hash))
    })

    await t.test('incomplete, aborted, stale or unresolved scans never advance the cursor', async () => {
      storage.clear()
      logs = []
      await scan()
      const before = [...storage]
      const next = finalized + 1n
      finalized += 100n
      failingBlock = next
      await assert.rejects(scan(), /RPC offline/)
      failingBlock = undefined
      latest = native + 1n
      await assert.rejects(scan(), /balance changed/)
      latest = native
      const controller = new AbortController()
      logs = [{ ...event, blockNumber: next }]
      await assert.rejects(classifyArrival(recipient, native, async () => {
        controller.abort()
        return full
      }, controller.signal), { name: 'AbortError' })
      assert.equal(await scan(), 'flow')
      assert.deepEqual([...storage], before)
    })

    await t.test('a changed block hash, bad storage or missing finality falls back to ordinary scanning', async () => {
      logs = []
      canonical = pad('0x03')
      await scan()
      assert.equal(ranges.length, 13)
      const key = [...storage.keys()][0]
      const valid = JSON.parse(storage.get(key)!)
      for (const bad of [
        'not JSON',
        JSON.stringify({ ...valid, block: Number(finalized + 1n) }),
        JSON.stringify({ ...valid, ranges: [[Number(first), valid.block + 1]] }),
        JSON.stringify({ ...valid, ranges: [[Number(first), valid.block, 1]] }),
      ]) {
        storage.set(key, bad)
        assert.equal(await scan(), 'direct')
        assert.equal(ranges.length, 13)
      }
      const saved = storage.get(key)
      client.getBlock = async () => { throw Error('no finalized tag') }
      assert.equal(await scan(), 'direct')
      assert.equal(ranges.length, 13)
      assert.equal(storage.get(key), saved)
      client.getBlock = async () => ({ number: finalized, hash: canonical })
      Object.assign(cache, { getItem() { throw Error('blocked') }, setItem() { throw Error('blocked') } })
      assert.equal(await scan(), 'direct')
      assert.equal(ranges.length, 13)
    })
  })

  await t.test('an unreadable range or changed balance cannot release the watcher', async () => {
    logs = []
    failingBlock = first + 20_000n
    await assert.rejects(check(0n), /RPC offline/)
    failingBlock = undefined
    await assert.rejects(classifyArrival(recipient, native + 1n, async () => 0n), /balance changed/)
    latest = native + 1n
    await assert.rejects(check(0n), /balance changed/)
  })
})
