import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createServer } from 'vite'
import { BlockNotFoundError, InvalidInputRpcError, encodeAbiParameters, encodeEventTopics, encodeFunctionData, parseAbi, parseAbiParameters, toHex, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

// Use Furtive's real note SDK and Vite aliases, with a disposable account and
// stubbed RPC reads and wallet writes. No signers or relayers are invoked.
Object.defineProperty(globalThis, 'localStorage', { value: { getItem: (key: string) => key === 'furtive.network' ? 'mainnet' : null }, configurable: true })
const fetch = globalThis.fetch
globalThis.fetch = async () => { throw Error('Unexpected network access') }
const vite = await createServer({
  configFile: false, envFile: false,
  plugins: [{
    name: 'offline-vault-wallet',
    enforce: 'pre',
    resolveId(id) { if (id === 'virtual:vault-wallet') return '\0vault-wallet' },
    transform(code, id) {
      if (id.endsWith('/src/lib/furtive.ts')) return code.replace("from 'viem'", "from 'virtual:vault-wallet'")
    },
    load(id) {
      if (id === '\0vault-wallet') return `
        export * from 'viem'
        export const writes = []
        export const createWalletClient = () => ({
          async writeContract(request) { writes.push(request); return '0x' + 'ab'.repeat(32) }
        })
      `
    },
  }],
  define: { 'import.meta.env.VITE_MAINNET_OPEN': '"1"' },
  resolve: {
    alias: { '@sdk': resolve('../sdk/src') },
    dedupe: ['viem', 'poseidon-lite', '@zk-kit/lean-imt', '@scure/bip39', '@noble/hashes'],
  },
  server: { middlewareMode: true, hmr: false, ws: false, watch: null, fs: { allow: [resolve('..')] } },
  optimizeDeps: { noDiscovery: true },
})
after(async () => { await vite.close(); globalThis.fetch = fetch })
const { client, addFunds, depositAddressFor, readFundingCapacity, assertFundingCapacity, verifyPrivateCredit, addTokenFunds } = await vite.ssrLoadModule('/src/lib/furtive.ts')
const { writes } = await vite.ssrLoadModule('\0vault-wallet')
const { readEthCapacity, assertEthCapacity, moveEthDelivery, verifyEthCredit } = await vite.ssrLoadModule('/src/lib/furtive.ts')
const { USDG, VAULT, ETH, GAS_RESERVE } = await vite.ssrLoadModule('/src/lib/config.ts')
const { accountFromPhrase, newPhrase, sealNote } = await vite.ssrLoadModule('@sdk/wallet.mjs')
const { createNote, commitmentOf } = await vite.ssrLoadModule('@sdk/core.mjs')
const account = await accountFromPhrase(newPhrase())
const address = privateKeyToAccount(account.depositKey).address
const blockNumber = 141374651n
const amount = 24_988_566n
const delivery = { hash: toHex(1, { size: 32 }), amount }

test('a stale deposit address cannot belong to the newly opened account', async () => {
  assert.equal(depositAddressFor(account), address)
  assert.notEqual(depositAddressFor(await accountFromPhrase(newPhrase())), address)
})

function capacity(overrides: Record<string, unknown> = {}) {
  const reads: Record<string, unknown> = { depositLimits: [100_000_000n, 2_000_000_000n], held: 0n, escrowed: 0n, balanceOf: 0n, decimals: 6, ...overrides }
  Object.assign(client, {
    getChainId: async () => 4663,
    getBlockNumber: async (opts: unknown) => (assert.deepEqual(opts, { cacheTime: 0 }), blockNumber),
    readContract: async (r: { address: Address; functionName: string; blockNumber: bigint; args: Address[] }) => {
      assert.equal(r.blockNumber, blockNumber)
      assert.ok(Object.hasOwn(reads, r.functionName))
      assert.equal(r.address, ['decimals', 'balanceOf'].includes(r.functionName) ? USDG : VAULT)
      if (r.functionName !== 'decimals') assert.deepEqual(r.args, [r.functionName === 'balanceOf' ? address : USDG])
      return reads[r.functionName]
    },
  })
}

test('fresh USDG room binds canonical asset, same block, raw limits and escrowed orders', async () => {
  capacity()
  const live = await readFundingCapacity(address)
  assert.equal(live.available, 100_000_000n)
  await assert.rejects(assertFundingCapacity(address, live.available + 1n), /up to 100 USDG/)
  await assertFundingCapacity(address, amount)
  capacity({ held: 1_900_000_000n, escrowed: 100_000_000n - amount })
  assert.equal((await assertFundingCapacity(address, amount)).available, amount)
  capacity({ held: 1_900_000_000n, escrowed: 100_000_001n - amount })
  await assert.rejects(assertFundingCapacity(address, amount), /24.988565 USDG/)
  capacity({ held: 1_999_999_999n, escrowed: 2n, balanceOf: amount })
  assert.equal((await readFundingCapacity(address)).room, 0n)
  await assert.rejects(addTokenFunds(account, USDG, amount), /pool is full/)
})

test('pending funds, wrong network, asset decimals or vault as recipient block funding', async () => {
  capacity({ balanceOf: 1n })
  await assert.rejects(assertFundingCapacity(address, amount), /already/)
  await assert.rejects(assertFundingCapacity(VAULT, amount), /address/)
  capacity({ decimals: 18 })
  await assert.rejects(assertFundingCapacity(address, amount), /verify USDG/)
  client.getChainId = async () => 46630
  await assert.rejects(assertFundingCapacity(address, amount), /mainnet/)
})

test('no second move for already deposited or queued funds, partial move is bounded by wallet and remaining room', async () => {
  capacity()
  await assert.rejects(addTokenFunds(account, USDG, amount), /No USDG remains/)
  capacity({ balanceOf: amount })
  client.getTransactionCount = async (req: {blockTag?: string}) => req.blockTag === 'pending' ? 3 : 2
  await assert.rejects(addTokenFunds(account, USDG, amount), /in progress/)
  for (const [balanceOf, escrowed, expected] of [[amount, 90_000_000n, 10_000_000n], [5_000_000n, 0n, 5_000_000n]]) {
    capacity({ balanceOf, held: 1_900_000_000n, escrowed })
    const read = client.readContract
    client.getTransactionCount = async () => 3
    client.getGasPrice = async () => 1n
    client.getBalance = async () => 2_000_000n
    client.readContract = async (req: {functionName: string}) => req.functionName === 'allowance' ? amount : read(req)
    client.simulateContract = async (req: {address: Address; args: [Address, bigint]; functionName: string}) => {
      assert.equal(req.address, VAULT)
      assert.equal(req.functionName, 'deposit')
      assert.deepEqual(req.args.slice(0, 2), [USDG, expected])
      throw new Error('stop at simulation')
    }
    await assert.rejects(addTokenFunds(account, USDG, amount), /stop at simulation/)
  }
})

const events = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event Deposited(address indexed asset, uint256 amount, uint256 commitment, uint256 leafIndex, bytes encryptedNote)',
])
function transfer(from: Address, to: Address, value: bigint) {
  return {
    address: USDG,
    topics: encodeEventTopics({ abi: events, eventName: 'Transfer', args: { from, to } }),
    data: encodeAbiParameters(parseAbiParameters('uint256'), [value]),
  }
}
async function deposit(value: bigint, index: number, owner = account) {
  const note = await createNote({ pk: owner.pk, asset: USDG, amount: value })
  const depositLog = {
    address: VAULT,
    topics: encodeEventTopics({ abi: events, eventName: 'Deposited', args: { asset: USDG } }),
    data: encodeAbiParameters(parseAbiParameters('uint256, uint256, uint256, bytes'), [value, note.commitment, BigInt(index), await sealNote(owner.viewKey, note)]),
  }
  const t = {
    address: USDG, transactionHash: toHex(index + 2, { size: 32 }), blockHash: toHex(blockNumber, { size: 32 }),
    args: { from: address, to: VAULT, value }, blockNumber, transactionIndex: index, logIndex: index,
  }
  return { t, receipt: { ...t, from: address, to: VAULT, status: 'success', logs: [transfer(address, VAULT, value), depositLog] } }
}

function history(pending: bigint, ...deposits: Awaited<ReturnType<typeof deposit>>[]) {
  capacity({ balanceOf: pending })
  const arrivals: typeof deposits[number]['t'][] = []
  client.getLogs = async (r: {address: Address; args: { from?: Address; to?: Address }; fromBlock: bigint}) => {
    assert.equal(r.address, USDG)
    assert.equal(r.fromBlock, blockNumber)
    if (r.args.to === address) return arrivals
    assert.equal(r.args.from, address)
    return deposits.map((d) => d.t)
  }
  client.getTransactionReceipt = async ({ hash }: { hash: Hex }) => {
    if (hash === delivery.hash) return { status: 'success', transactionHash: hash, blockNumber, transactionIndex: 1, logs: [transfer(USDG, address, amount)] }
    const match = deposits.find((d) => d.t.transactionHash === hash)
    assert.ok(match)
    return match.receipt
  }
  return arrivals
}

test('delivery alone is public, only subsequent distinct verified note credits count, including partial capacity', async () => {
  history(amount)
  assert.equal(await verifyPrivateCredit(account, delivery), 0n)
  await assert.rejects(verifyPrivateCredit(account, { ...delivery, amount: amount + 1n }), /delivery/)
  const before = await deposit(amount, 0)
  const partial = await deposit(10_000_000n, 2)
  history(amount - 10_000_000n, before, partial, partial)
  assert.equal(await verifyPrivateCredit(account, delivery), 10_000_000n)
  history(0n, before, partial, await deposit(amount - 10_000_000n, 3))
  assert.equal(await verifyPrivateCredit(account, delivery), amount)
})

test('overlapping deposits consume earlier USDG first and never credit the same note twice', async () => {
  const first = await deposit(amount, 2)
  const next = await deposit(4_000_000n, 3)
  history(amount, first)
  assert.equal(await verifyPrivateCredit(account, delivery), 0n)
  history(amount - 4_000_000n, next, first)
  assert.equal(await verifyPrivateCredit(account, delivery), 4_000_000n)
  history(0n, next, first, await deposit(amount - 4_000_000n, 4))
  assert.equal(await verifyPrivateCredit(account, delivery), amount)

  // A later incoming transfer in the same block must not hide an earlier
  // credit. Duplicated logs and a self-transfer must not change it either.
  const arrivals = history(amount, next)
  const later = { ...first.t, args: { from: USDG, to: address, value: 4_000_000n } }
  arrivals.push(later, later, { ...later, logIndex: 9, args: { ...later.args, from: address } })
  assert.equal(await verifyPrivateCredit(account, delivery), 4_000_000n)
})

test('incomplete or inconsistent transfer history cannot establish private credit', async () => {
  const partial = await deposit(10_000_000n, 2)
  history(0n, partial)
  await assert.rejects(verifyPrivateCredit(account, delivery), /complete USDG/)
  history(amount - 10_000_000n, partial)
  partial.receipt.blockHash = toHex(blockNumber + 1n, { size: 32 })
  assert.equal(await verifyPrivateCredit(account, delivery), 0n)
  partial.t.address = VAULT
  await assert.rejects(verifyPrivateCredit(account, delivery), /Unexpected USDG/)
})

test('old deliveries need no archive state and use bounded, nonoverlapping RPC ranges', async () => {
  const head = blockNumber + 10_000_000n
  const move = await deposit(amount, 2)
  move.t.blockNumber = move.receipt.blockNumber = head
  history(0n, move)
  client.getBlockNumber = async () => head
  client.readContract = async (r: { blockNumber: bigint }) => {
    assert.equal(r.blockNumber, head)
    return 0n
  }
  const ranges: [bigint, bigint][] = []
  client.getLogs = async (r: { fromBlock: bigint; toBlock: bigint; args: { from?: Address } }) => {
    if (!r.args.from) return []
    ranges.push([r.fromBlock, r.toBlock])
    return r.toBlock === head ? [move.t] : []
  }
  assert.equal(await verifyPrivateCredit(account, delivery), amount)
  assert.deepEqual(ranges, [[blockNumber, head - 1n], [head, head]])
})

test('no credit for a foreign note, reverted deposit, wrong emitter or transfer without the vault note', async () => {
  history(0n, await deposit(amount, 2, await accountFromPhrase(newPhrase())))
  assert.equal(await verifyPrivateCredit(account, delivery), 0n)
  const paid = await deposit(amount, 2)
  history(0n, paid)
  paid.receipt.status = 'reverted'
  assert.equal(await verifyPrivateCredit(account, delivery), 0n)
  paid.receipt.status = 'success'
  paid.receipt.logs[1].address = address
  assert.equal(await verifyPrivateCredit(account, delivery), 0n)
  paid.receipt.logs.pop()
  assert.equal(await verifyPrivateCredit(account, delivery), 0n)
})

const reserve = 21_000_000_000_000n
const ethAmount = 125_000_000_000_000n
const paid = { hash: toHex(801, { size: 32 }), recipient: address, amount: ethAmount + reserve, reserve, nonce: 2 }
const blockHash = toHex(blockNumber, { size: 32 })
const payment = { transactionHash: paid.hash, blockNumber, blockHash, transactionIndex: 1, status: 'success' }
function native({ price = 20_116_000n, balance = paid.amount, confirmed = 2, queued = confirmed, held = 0n, escrowed = 0n } = {}) {
  const reads = { depositLimits: [50_000_000_000_000_000n, 1_000_000_000_000_000_000n], held, escrowed }
  Object.assign(client, {
    getChainId: async () => 4663,
    getBlockNumber: async (opts: unknown) => (assert.deepEqual(opts, { cacheTime: 0 }), blockNumber),
    getBlock: async (opts: unknown) => (assert.deepEqual(opts, { blockNumber }), { hash: blockHash }),
    getBalance: async (opts: unknown) => (assert.deepEqual(opts, { address, blockNumber }), balance),
    getCode: async (opts: unknown) => (assert.deepEqual(opts, { address, blockNumber }), undefined),
    getGasPrice: async () => price,
    getTransactionCount: async (opts: { blockTag?: string }) => {
      assert.deepEqual(opts, opts.blockTag ? { address, blockTag: 'pending' } : { address, blockNumber })
      return opts.blockTag ? queued : confirmed
    },
    getTransactionReceipt: async (opts: unknown) => (assert.deepEqual(opts, { hash: paid.hash }), payment),
    readContract: async (r: { address: Address; functionName: keyof typeof reads; blockNumber: bigint; args: Address[] }) => {
      assert.equal(r.blockNumber, blockNumber)
      assert.equal(r.address, VAULT)
      assert.deepEqual(r.args, [ETH])
      assert.ok(Object.hasOwn(reads, r.functionName))
      return reads[r.functionName]
    },
    getLogs: async () => [],
    simulateContract: async () => { throw new Error('unexpected simulation') },
  })
}

test('ETH capacity uses pinned ETH limits and reserves gas from the delivery alone', async () => {
  native({ balance: paid.amount * 3n })
  const capacity = await readEthCapacity(address)
  assert.equal(capacity.reserve, reserve)
  assert.equal(capacity.pending, paid.amount * 3n)
  assert.equal(capacity.nonce, paid.nonce)
  await assertEthCapacity(address, paid.amount, reserve, 2)
  await assert.rejects(assertEthCapacity(address, reserve), /reserve/)
  await assert.rejects(assertEthCapacity(address, capacity.per + reserve + 1n), /up to 0.05 ETH/)
  native({ price: 1n, held: capacity.total - ethAmount - 1n, escrowed: 1n })
  assert.equal((await readEthCapacity(address)).reserve, GAS_RESERVE)
  await assertEthCapacity(address, paid.amount, reserve)
  await assert.rejects(assertEthCapacity(address, paid.amount + 1n, reserve), /up to/)
  native({ held: capacity.total - ethAmount, escrowed: 1n })
  await assert.rejects(moveEthDelivery(account, paid), /up to/)
  for (const price of [0n, -1n, 2n ** 128n]) {
    native({ price })
    await assert.rejects(readEthCapacity(address), /fee/)
  }
  native()
  client.getCode = async () => '0xef0100' + VAULT.slice(2)
  await assert.rejects(readEthCapacity(address), /has code/)
  await assert.rejects(readEthCapacity(VAULT), /address/)
  client.getChainId = async () => 46630
  await assert.rejects(readEthCapacity(address), /mainnet/)
})

test('only the exact reviewed ETH fits the move, with the signed nonce and capped gas', async () => {
  native({ balance: paid.amount + 34_002_343_922_000n })
  client.simulateContract = async (r: { account: Address; address: Address; args: [Address, bigint]; dataSuffix: Hex; nonce: number; value: bigint; gas: bigint; gasPrice: bigint }) => {
    assert.equal(r.address, VAULT)
    assert.equal(r.account, address)
    assert.deepEqual(r.args.slice(0, 2), [ETH, ethAmount])
    assert.equal(r.nonce, paid.nonce)
    assert.equal(r.value, ethAmount)
    assert.equal(r.dataSuffix, paid.hash)
    assert.equal(r.gas * r.gasPrice, reserve)
    return { result: [0n, 0n] } // the simulation cannot match, never invoke a signer
  }
  await assert.rejects(moveEthDelivery(account, paid), /Could not verify the ETH deposit/)
  for (const overrides of [{ recipient: VAULT }, { nonce: undefined }, { reserve: 0n }, { amount: reserve }, { recipient: undefined }])
    await assert.rejects(moveEthDelivery(account, { ...paid, ...overrides }), /Cannot verify/)
  native({ balance: paid.amount - 1n })
  await assert.rejects(moveEthDelivery(account, paid), /Do not send again/)
  native({ price: 21_000_001n })
  await assert.rejects(moveEthDelivery(account, paid), /increased/)
  native({ queued: 3 })
  await assert.rejects(moveEthDelivery(account, paid), /in progress/)
  // A previous broadcast succeeded but the response and logs are missing.
  // Even with a later top-up the old payment cannot sign for a fresh nonce.
  native({ confirmed: 3, balance: 2n * paid.amount })
  await assert.rejects(moveEthDelivery(account, paid), /already|has been used/)
})

async function nativeHistory(owner = account, value = ethAmount) {
  native({ confirmed: 3 })
  const note = await createNote({ pk: owner.pk, asset: ETH, amount: value })
  const encryptedNote = await sealNote(owner.viewKey, note)
  const hash = toHex(802, { size: 32 })
  const position = { blockNumber, blockHash, transactionIndex: 2 }
  const log = {
    ...position, address: VAULT, logIndex: 9, transactionHash: hash,
    args: { asset: ETH, amount: value, commitment: note.commitment, leafIndex: 99n, encryptedNote },
    topics: encodeEventTopics({ abi: events, eventName: 'Deposited', args: { asset: ETH } }),
    data: encodeAbiParameters(parseAbiParameters('uint256, uint256, uint256, bytes'), [value, note.commitment, 99n, encryptedNote]),
  }
  const data = encodeFunctionData({
    abi: parseAbi(['function deposit(address,uint256,uint256,bytes) payable']),
    functionName: 'deposit', args: [ETH, value, note.npk, encryptedNote],
  })
  const tx = { ...position, from: address, to: VAULT, hash, input: data + paid.hash.slice(2), nonce: paid.nonce, value }
  const receipt = { ...position, from: address, to: VAULT, transactionHash: hash, status: 'success', logs: [log] }
  client.getTransactionReceipt = async (req: { hash: Hex }) => req.hash === paid.hash ? payment : receipt
  client.getTransaction = async (req: { hash: Hex }) => (assert.equal(req.hash, hash), tx)
  client.getLogs = async (req: { address: Address; args: { asset: Address } }) => {
    assert.equal(req.address, VAULT)
    assert.deepEqual(req.args, { asset: ETH })
    return [log]
  }
  return { log, tx, receipt }
}

test('direct ETH reports actual receipt gas and omits an unavailable fee', async () => {
  const wait = client.waitForTransactionReceipt
  try {
    for (const price of [20_000_000n, undefined]) {
      client.waitForTransactionReceipt = async ({ hash }: { hash: Hex }) => ({
        transactionHash: hash, status: 'success', gasUsed: 211_426n, effectiveGasPrice: price,
      })
      const result = await addFunds(account, ethAmount)
      assert.equal(result.fee, price === undefined ? undefined : 4_228_520_000_000n)
      assert.equal(result.hash, '0x' + 'ab'.repeat(32))
    }
  } finally { client.waitForTransactionReceipt = wait }
})

test('a lagging RPC retries only preparation, pins simulation and stops once the vault write begins', async () => {
  native()
  let scans = 0, simulations = 0
  client.getLogs = async () => {
    if (++scans === 1) throw new BlockNotFoundError({ blockNumber })
    return []
  }
  client.simulateContract = async (req: { blockNumber: bigint; args: [Address, bigint, bigint] }) => {
    assert.equal(req.blockNumber, blockNumber)
    if (++simulations === 1) throw new InvalidInputRpcError(new Error('header not found'))
    return { result: [await commitmentOf(req.args[2], ETH, ethAmount), 0n] }
  }
  const before = writes.length
  const wait = client.waitForTransactionReceipt
  try {
    // The wallet transport is stubbed in the test server. An uncertain receipt
    // must never restart preparation or signing.
    client.waitForTransactionReceipt = async () => { throw new BlockNotFoundError({ blockNumber }) }
    await assert.rejects(moveEthDelivery(account, paid), /confirm/)
    assert.deepEqual({ scans, simulations, writes: writes.length - before }, { scans: 3, simulations: 2, writes: 1 })
    assert.equal(writes[before].nonce, paid.nonce)
    assert.equal(writes[before].dataSuffix, paid.hash)
    assert.equal(writes[before].value, ethAmount)
  } finally {
    client.waitForTransactionReceipt = wait
  }
})

test('a retry rechecks the pending nonce, aborts on unmount and stops on persistent RPC lag', async () => {
  native()
  let attempts = 0
  client.simulateContract = async () => {
    attempts++
    client.getTransactionCount = async ({ blockTag }: { blockTag?: string }) => blockTag ? 3 : 2
    throw new BlockNotFoundError({ blockNumber })
  }
  await assert.rejects(moveEthDelivery(account, paid), /in progress/)
  assert.equal(attempts, 1)
  native()
  const controller = new AbortController()
  client.getLogs = async () => { controller.abort(); return [] }
  await assert.rejects(moveEthDelivery(account, paid, controller.signal), { name: 'AbortError' })
  native()
  let reads = 0
  client.getBlockNumber = async () => { reads++; return blockNumber - 1n }
  await assert.rejects(moveEthDelivery(account, paid), /Waiting/)
  assert.equal(reads, 3)
})

test('ETH credit requires this exact payment, vault transaction, and an account-owned note', async () => {
  native()
  assert.equal(await verifyEthCredit(account, paid), 0n)
  await nativeHistory(await accountFromPhrase(newPhrase()))
  assert.equal(await verifyEthCredit(account, paid), 0n)
  await nativeHistory(account, ethAmount - 1n)
  assert.equal(await verifyEthCredit(account, paid), 0n)
  const { log, tx, receipt } = await nativeHistory()
  assert.equal(await verifyEthCredit(account, paid), ethAmount)
  assert.equal(await moveEthDelivery(account, paid), null)
  assert.equal(await verifyEthCredit(account, { ...paid, nonce: 1 }), 0n)
  assert.equal(await verifyEthCredit(account, { ...paid, reserve: reserve + 1n }), 0n)
  const original = tx.input
  tx.input = original.slice(0, -64) + toHex(803, { size: 32 }).slice(2)
  assert.equal(await verifyEthCredit(account, paid), 0n)
  tx.input = original.slice(0, -64)
  assert.equal(await verifyEthCredit(account, paid), 0n)
  tx.input = original
  tx.value -= 1n
  assert.equal(await verifyEthCredit(account, paid), 0n)
  tx.value += 1n
  receipt.status = 'reverted'
  assert.equal(await verifyEthCredit(account, paid), 0n)
  receipt.status = 'success'
  receipt.logs = []
  assert.equal(await verifyEthCredit(account, paid), 0n)
  receipt.logs = [log]
  log.transactionIndex = 0
  assert.equal(await verifyEthCredit(account, paid), 0n)
  log.transactionIndex = 2
  tx.blockHash = toHex(80, { size: 32 })
  assert.equal(await verifyEthCredit(account, paid), 0n)
})
