import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createServer } from 'vite'
import { encodeAbiParameters, encodeEventTopics, parseAbi, parseAbiParameters, toHex, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

// Use Furtive's real note SDK and Vite aliases, with a disposable account and
// only the public RPC boundary stubbed. No signers or relayers are invoked.
Object.defineProperty(globalThis, 'localStorage', { value: { getItem: (key: string) => key === 'furtive.network' ? 'mainnet' : null }, configurable: true })
const vite = await createServer({
  configFile: false, envFile: false,
  define: { 'import.meta.env.VITE_MAINNET_OPEN': '"1"' },
  resolve: {
    alias: { '@sdk': resolve('../sdk/src') },
    dedupe: ['viem', 'poseidon-lite', '@zk-kit/lean-imt', '@scure/bip39', '@noble/hashes'],
  },
  server: { middlewareMode: true, hmr: false, watch: null, fs: { allow: [resolve('..')] } },
  optimizeDeps: { noDiscovery: true },
})
after(() => vite.close())
const { client, depositAddressFor, readFundingCapacity, assertFundingCapacity, verifyPrivateCredit, addTokenFunds } = await vite.ssrLoadModule('/src/lib/furtive.ts')
const { USDG, VAULT } = await vite.ssrLoadModule('/src/lib/config.ts')
const { accountFromPhrase, newPhrase, sealNote } = await vite.ssrLoadModule('@sdk/wallet.mjs')
const { createNote } = await vite.ssrLoadModule('@sdk/core.mjs')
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
