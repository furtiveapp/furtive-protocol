// What the app does with the vault: read the private balance, add funds, send out.
import { createPublicClient, createWalletClient, encodeAbiParameters, http, parseAbi, parseAbiItem, parseEventLogs, getAddress, isAddressEqual, formatUnits, type Address, type Hex, type Log, type TransactionReceipt } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { createNote } from '@sdk/core.mjs'
import { sealNote, decoyNote, type Account } from '@sdk/wallet.mjs'
import { readVault, findNotes, balances, myTrades, type OwnedNote } from '@sdk/chain.mjs'
import { CHAIN, VAULT, VAULT_FROM_BLOCK, PREVIOUS_VAULT, RELAYER_URL, ETH, USDG, GAS_RESERVE, ZK, ADAPTER, NETWORK, storeKey } from './config'
import { POOL_KEY, type PoolKey } from './market'

// Robinhood Chain makes a block about every quarter second, so look for results that often.
export const client = createPublicClient({ chain: CHAIN, transport: http(undefined, { batch: { wait: 16 } }), pollingInterval: 250 })

const VAULT_ABI = parseAbi([
  'function deposit(address asset, uint256 amount, uint256 npk, bytes encryptedNote) payable returns (uint256, uint256)',
  'function depositLimits(address asset) view returns (uint256 perDeposit, uint256 total)',
  'function held(address asset) view returns (uint256)',
  'function escrowed(address asset) view returns (uint256)',
  'event Deposited(address indexed asset, uint256 amount, uint256 commitment, uint256 leafIndex, bytes encryptedNote)',
  'struct ExtData { address recipient; address relayer; uint256 relayerFee; address adapter; address assetOut; uint256 minOut; uint256 outNpk; uint256 deadline; bytes adapterData; bytes[2] encryptedOutputs; bytes encryptedSwapNote; }',
  'function extDataHash(ExtData ext) pure returns (uint256)',
])

export type Wallet = { notes: OwnedNote[]; balance: Map<bigint, bigint>; depositAddress: Address; depositBalance: bigint }

export function depositAddressFor(account: Account) {
  return privateKeyToAccount(account.depositKey).address
}

/** Everything the home screen shows, read fresh from the chain. */
export async function loadWallet(account: Account): Promise<Wallet> {
  const depositAddress = depositAddressFor(account)
  const [state, depositBalance] = await Promise.all([
    vault(true),
    client.getBalance({ address: depositAddress }),
  ])
  const notes = await findNotes(account, state)
  return { notes, balance: balances(notes), depositAddress, depositBalance }
}

/** What this account still holds in the previous vault, if anything. Once it is
 *  found empty it stays remembered as empty, since the app never pays into it again. */
export async function leftInPreviousVault(account: Account): Promise<Map<bigint, bigint> | null> {
  if (!PREVIOUS_VAULT) return null
  const key = `furtive.emptied.${PREVIOUS_VAULT.address}.${privateKeyToAccount(account.depositKey).address}`
  try {
    if (localStorage.getItem(key) === '1') return null
  } catch {}
  const state = await readVault(client, PREVIOUS_VAULT.address, PREVIOUS_VAULT.fromBlock)
  const held = new Map([...balances(await findNotes(account, state)).entries()].filter(([, v]) => v > 0n))
  if (held.size) return held
  try {
    localStorage.setItem(key, '1')
  } catch {}
  return null
}

/** How much of the deposit wallet can go in right now. */
export async function depositable(depositBalance: bigint) {
  const [per, total] = await client.readContract({ address: VAULT, abi: VAULT_ABI, functionName: 'depositLimits', args: [ETH] })
  const held = await client.readContract({ address: VAULT, abi: VAULT_ABI, functionName: 'held', args: [ETH] })
  const room = total > held ? total - held : 0n
  // keep back enough for the move's own fee at today's gas price, never less than the floor,
  // so a busier network slows nothing down and a deposit never fails for want of gas
  const gasPrice = await client.getGasPrice().catch(() => 0n)
  const reserve = gasPrice * 1_000_000n > GAS_RESERVE ? gasPrice * 1_000_000n : GAS_RESERVE
  const free = depositBalance > reserve ? depositBalance - reserve : 0n
  return [free, per, room].reduce((a, b) => (b < a ? b : a))
}

/** Moves ETH from the deposit wallet into the vault as a private note. */
export async function addFunds(account: Account, amount: bigint) {
  const signer = privateKeyToAccount(account.depositKey)
  const wallet = createWalletClient({ chain: CHAIN, transport: http(), account: signer })
  const note = await createNote({ pk: account.pk, asset: ETH, amount })
  const hash = await wallet.writeContract({
    address: VAULT,
    abi: VAULT_ABI,
    functionName: 'deposit',
    args: [ETH, amount, note.npk, await sealNote(account.viewKey, note)],
    value: amount,
  })
  await client.waitForTransactionReceipt({ hash })
  return hash
}

// ─────────────────────────────────────────── any token sent to the deposit address

const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address, address) view returns (uint256)',
  'function approve(address, uint256) returns (bool)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
])
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const SPAN = 30_000n // the most blocks the public RPC searches in one request
const transferEvent = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)')

// FurtiveVault.deposit checks held + escrowed + amount against the total.
// Pin every read to the same fresh block, including the deposit wallet balance.
export async function readFundingCapacity(address: Address) {
  if (isAddressEqual(address, VAULT) || isAddressEqual(address, ETH)) throw new Error('Invalid Furtive deposit address.')
  const [chainId, blockNumber] = await Promise.all([client.getChainId(), client.getBlockNumber({ cacheTime: 0 })])
  if (CHAIN.id !== 4663 || chainId !== 4663) throw new Error('Use Robinhood Chain mainnet for USDG deposits.')
  const vault = { blockNumber, address: VAULT, abi: VAULT_ABI, args: [USDG] } as const
  const token = { blockNumber, address: USDG, abi: ERC20_ABI } as const
  const [[per, total], held, escrowed, pending, decimals] = await Promise.all([
    client.readContract({ ...vault, functionName: 'depositLimits' }),
    client.readContract({ ...vault, functionName: 'held' }),
    client.readContract({ ...vault, functionName: 'escrowed' }),
    client.readContract({ ...token, functionName: 'balanceOf', args: [address] }),
    client.readContract({ ...token, functionName: 'decimals' }),
  ])
  if (decimals !== 6) throw new Error('Could not verify USDG on Robinhood Chain.')
  const room = total > held + escrowed ? total - held - escrowed : 0n
  return { per, total, held, escrowed, room, available: per < room ? per : room, pending, blockNumber }
}

export async function assertFundingCapacity(address: Address, net: bigint) {
  const capacity = await readFundingCapacity(address)
  if (capacity.pending) throw new Error('USDG is already at your deposit address. Move it into Furtive before sending more.')
  if (!capacity.available) throw new Error('The USDG pool is full. Try again later.')
  if (net <= 0n || net > capacity.available) throw new Error(`Furtive can accept up to ${formatUnits(capacity.available, 6)} USDG right now.`)
  return capacity
}

function usdgTransfers(receipt: TransactionReceipt) {
  return parseEventLogs({ abi: [transferEvent], logs: receipt.logs.filter((l) => isAddressEqual(l.address, USDG)) })
}

// An approval, a balance change or even a transfer to the vault is not a private
// credit. Verify the matching note opens and recomputes for this Furtive account.
async function creditedUSDG(account: Account, address: Address, receipt: TransactionReceipt, amount: bigint) {
  if (receipt.status !== 'success' || !receipt.to || !isAddressEqual(receipt.to, VAULT) || !isAddressEqual(receipt.from, address)) return false
  if (!usdgTransfers(receipt).some(({ args }) => isAddressEqual(args.from, address) && isAddressEqual(args.to, VAULT) && args.value === amount)) return false
  const deposited = parseEventLogs({ abi: VAULT_ABI, eventName: 'Deposited', logs: receipt.logs.filter((l) => isAddressEqual(l.address, VAULT)) })
  const leaves = deposited.filter(({ args }) => isAddressEqual(args.asset, USDG) && args.amount === amount)
    .map(({ args }) => ({ index: args.leafIndex, commitment: args.commitment, sealed: args.encryptedNote, asset: BigInt(USDG), amount }))
  // Prove historical credit, including a note already spent since that deposit.
  return (await findNotes(account, { leaves, spent: new Set() })).length === 1
}

/** Recheck an original delivery after an interruption. Never sign or send here. */
export async function verifyPrivateCredit(account: Account, delivery: { hash: Hex; amount: bigint }): Promise<bigint> {
  if (CHAIN.id !== 4663 || (await client.getChainId()) !== 4663 || delivery.amount <= 0n) throw new Error('Cannot verify this USDG delivery.')
  const address = depositAddressFor(account)
  const paid = await client.getTransactionReceipt({ hash: delivery.hash })
  if (paid.status !== 'success' || paid.transactionHash !== delivery.hash || !usdgTransfers(paid).some(({ args }) => isAddressEqual(args.to, address) && args.value === delivery.amount)) {
    throw new Error('Could not verify this delivery to your Furtive deposit address.')
  }
  const head = await client.getBlockNumber({ cacheTime: 0 })
  if (head < paid.blockNumber) throw new Error('Waiting for the delivery block.')
  // Two arrivals can overlap in transit. Attribute vault moves oldest first so
  // one note cannot credit both. Reconstruct the balance before this delivery
  // from the current block, since Robinhood's public RPC prunes old balances.
  const pending = await client.readContract({ address: USDG, abi: ERC20_ABI, functionName: 'balanceOf', args: [address], blockNumber: head })
  let earlier = pending - delivery.amount
  const outgoing: Log<bigint, number, false, typeof transferEvent, true>[] = []
  const seen = new Set<string>()
  const span = 10_000_000n // RPC limit for single-contract indexed transfers
  for (let fromBlock = paid.blockNumber; fromBlock <= head; fromBlock += span) {
    const end = fromBlock + span - 1n
    const filter = { address: USDG, event: transferEvent, strict: true, fromBlock, toBlock: end < head ? end : head } as const
    const [sent, received] = await Promise.all([
      client.getLogs({ ...filter, args: { from: address } }),
      client.getLogs({ ...filter, args: { to: address } }),
    ])
    for (const t of [...sent, ...received]) {
      if (!isAddressEqual(t.address, USDG) || t.blockNumber < fromBlock || t.blockNumber > filter.toBlock) throw new Error('Unexpected USDG transfer history.')
      if (t.blockNumber === paid.blockNumber && t.transactionIndex <= paid.transactionIndex) continue
      const key = t.transactionHash + ':' + t.logIndex
      if (seen.has(key) || t.removed || !t.args.value || isAddressEqual(t.args.from, t.args.to)) continue
      seen.add(key)
      if (isAddressEqual(t.args.from, address)) {
        earlier += t.args.value
        outgoing.push(t)
      } else if (isAddressEqual(t.args.to, address)) earlier -= t.args.value
    }
  }
  if (!outgoing.length) return 0n
  if (earlier < 0n) throw new Error('Waiting for complete USDG transfer history.')
  let credited = -earlier
  outgoing.sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.transactionIndex - b.transactionIndex)
  for (const t of outgoing) {
    const receipt = await client.getTransactionReceipt({ hash: t.transactionHash })
    if (receipt.transactionHash !== t.transactionHash || receipt.blockNumber !== t.blockNumber || receipt.blockHash !== t.blockHash ||
      receipt.transactionIndex !== t.transactionIndex || !isAddressEqual(t.args.to, VAULT) ||
      !(await creditedUSDG(account, address, receipt, t.args.value))) break
    credited += t.args.value
    if (credited >= delivery.amount) return delivery.amount
  }
  return credited > 0n ? credited : 0n
}

export type Arrived = { address: Address; symbol: string; decimals: number; amount: bigint }

/**
 * Every token sitting at the deposit address, other than ETH. Three ways in, so
 * nothing is missed: tokens we know of are checked in one batch, recent transfers to
 * the address are scanned (from where the last look stopped), and any address the
 * person pasted is checked too.
 */
export async function arrivedTokens(depositAddress: Address, known: string[] = []): Promise<Arrived[]> {
  const key = storeKey(`furtive.scan.${depositAddress}`)
  let seen: string[] = []
  let from = 0n
  try {
    const saved = JSON.parse(localStorage.getItem(key) || '{}')
    seen = saved.tokens || []
    from = BigInt(saved.block || 0)
  } catch {}
  const head = await client.getBlockNumber()
  // at most ten spans back (about a day), newest first
  if (head - from > SPAN * 10n) from = head - SPAN * 10n
  const topic = `0x${depositAddress.slice(2).toLowerCase().padStart(64, '0')}` as `0x${string}`
  const spans: [bigint, bigint][] = []
  for (let to = head; to > from; to -= SPAN) spans.push([to - SPAN + 1n > from ? to - SPAN + 1n : from + 1n, to])
  const logs = await Promise.all(
    spans.map(([a, b]) => client.request({ method: 'eth_getLogs', params: [{ fromBlock: `0x${a.toString(16)}`, toBlock: `0x${b.toString(16)}`, topics: [TRANSFER, null, topic] }] } as any).catch(() => []) as Promise<{ address: string }[]>),
  )
  const found = new Set([...seen, ...known, ...logs.flat().map((l) => l.address)].map((a) => a.toLowerCase()))
  found.delete(ETH.toLowerCase())
  const list = [...found].map((a) => getAddress(a))
  const amounts = await Promise.all(list.map((t) => client.readContract({ address: t, abi: ERC20_ABI, functionName: 'balanceOf', args: [depositAddress] }).catch(() => 0n)))
  const held = list.map((address, i) => ({ address, amount: amounts[i] })).filter((t) => t.amount > 0n)
  try {
    // remember every token ever seen here, so a later look never misses one
    localStorage.setItem(key, JSON.stringify({ block: head.toString(), tokens: [...new Set([...seen, ...logs.flat().map((l) => l.address.toLowerCase())])] }))
  } catch {}
  return Promise.all(
    held.map(async (t) => {
      const [symbol, decimals] = await Promise.all([
        client.readContract({ address: t.address, abi: ERC20_ABI, functionName: 'symbol' }).catch(() => 'TOKEN'),
        client.readContract({ address: t.address, abi: ERC20_ABI, functionName: 'decimals' }).catch(() => 18),
      ])
      return { ...t, symbol: String(symbol).slice(0, 12), decimals: Number(decimals) }
    }),
  )
}

/** Adds a pasted token address to the ones checked at the deposit address. */
export function rememberToken(depositAddress: Address, token: Address) {
  const key = storeKey(`furtive.scan.${depositAddress}`)
  try {
    const saved = JSON.parse(localStorage.getItem(key) || '{}')
    saved.tokens = [...new Set([...(saved.tokens || []), token.toLowerCase()])]
    localStorage.setItem(key, JSON.stringify(saved))
  } catch {}
}

export class USDGMoveError extends Error {}

/**
 * Moves a token from the deposit wallet into the vault as a private note. If the
 * wallet has no ETH for the two small transactions, Furtive covers it first.
 */
export async function addTokenFunds(account: Account, token: Address, amount: bigint) {
  const signer = privateKeyToAccount(account.depositKey)
  const wallet = createWalletClient({ chain: CHAIN, transport: http(), account: signer })
  let move: bigint
  const usdg = CHAIN.id === 4663 && isAddressEqual(token, USDG)
  if (usdg) {
    const { available, pending, blockNumber } = await readFundingCapacity(signer.address)
    if (!pending) throw new USDGMoveError('No USDG remains at your deposit address.')
    if (!available) throw new USDGMoveError('The USDG pool is full. Try again when space opens.')
    // On reopening the sheet an earlier move may still be waiting for a block.
    const [confirmed, queued] = await Promise.all([
      client.getTransactionCount({ address: signer.address, blockNumber }),
      client.getTransactionCount({ address: signer.address, blockTag: 'pending' }),
    ])
    if (confirmed !== queued) throw new USDGMoveError('Another move is in progress. Wait for it to finish before trying again.')
    move = [amount, pending, available].reduce((a, b) => (b < a ? b : a))
  } else {
    const [per, total] = await client.readContract({ address: VAULT, abi: VAULT_ABI, functionName: 'depositLimits', args: [token] })
    const held = await client.readContract({ address: VAULT, abi: VAULT_ABI, functionName: 'held', args: [token] })
    const room = total > held ? total - held : 0n
    move = [amount, per, room].reduce((a, b) => (b < a ? b : a))
  }
  if (move <= 0n) throw new Error('The beta pool is full for this token right now. Try again later.')

  const gasPrice = await client.getGasPrice()
  const need = gasPrice * 1_000_000n * 2n
  if ((await client.getBalance({ address: signer.address })) < need) {
    const r = await fetch(`${RELAYER_URL}/gas`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: signer.address, token }) })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(j.error || 'Could not cover the gas right now. Send a little ETH to your deposit address.')
    if (j.tx) await client.waitForTransactionReceipt({ hash: j.tx })
  }
  const allowance = await client.readContract({ address: token, abi: ERC20_ABI, functionName: 'allowance', args: [signer.address, VAULT] })
  if (allowance < move) {
    const ok = await wallet.writeContract({ address: token, abi: ERC20_ABI, functionName: 'approve', args: [VAULT, move] })
    await client.waitForTransactionReceipt({ hash: ok })
  }
  const note = await createNote({ pk: account.pk, asset: token, amount: move })
  const args = [token, move, note.npk, await sealNote(account.viewKey, note)] as const
  // Rehearse it first. A token that skims a tax off every transfer arrives smaller than
  // the note says, and a note that does not match can never be spent: refuse those here,
  // before anything moves, rather than lose the tokens.
  const { result } = await client.simulateContract({ address: VAULT, abi: VAULT_ABI, functionName: 'deposit', args, account: signer })
  if (result[0] !== note.commitment) throw new Error('This token takes a cut of every transfer, so the vault cannot hold it safely. It stays at your deposit address, which only you control.')
  const hash = await wallet.writeContract({ address: VAULT, abi: VAULT_ABI, functionName: 'deposit', args })
  const receipt = await client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error('The move did not go through. Your token is still at your deposit address.')
  if (usdg && !(await creditedUSDG(account, signer.address, receipt, move))) throw new USDGMoveError('Could not verify your USDG note. Check your private balance before trying again.')
  return { hash: receipt.transactionHash, amount: move }
}

/** Picks at most two notes that cover `amount`, largest first. */
function pick(notes: OwnedNote[], asset: bigint, amount: bigint): OwnedNote[] {
  const mine = notes.filter((n) => n.asset === asset).sort((a, b) => (a.amount > b.amount ? -1 : 1))
  const one = [...mine].reverse().find((n) => n.amount >= amount)
  if (one) return [one]
  if (mine.length >= 2 && mine[0].amount + mine[1].amount >= amount) return [mine[0], mine[1]]
  throw new Error(mine.length > 2 ? 'Your balance is spread across several notes. Combine them first.' : 'Not enough private balance.')
}

// One proof worker for the whole session, warmed up when the app opens.
let worker: Worker | null = null
let nextId = 0
const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
function proofWorker() {
  if (worker) return worker
  worker = new Worker(new URL('./prove.worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (e) => {
    const w = waiting.get(e.data.id)
    if (!w) return
    waiting.delete(e.data.id)
    e.data.ok ? w.resolve(e.data.result) : w.reject(new Error(e.data.error))
  }
  worker.onerror = (e) => {
    for (const w of waiting.values()) w.reject(new Error(e.message || 'The proof could not be made.'))
    waiting.clear()
    worker?.terminate()
    worker = null
  }
  return worker
}
function ask<T>(msg: Record<string, unknown>): Promise<T> {
  const id = ++nextId
  return new Promise<T>((resolve, reject) => {
    waiting.set(id, { resolve, reject })
    proofWorker().postMessage({ id, ...msg })
  })
}

/** Downloads the proof files in the background, so the first trade does not wait for them. */
export const warmUp = () => {
  ask({ warm: [ZK.wasm, ZK.zkey] }).catch(() => {})
  relayerInfo().catch(() => {})
}

const prove = (params: unknown) => ask<{ proof: unknown; tx: Record<string, unknown> }>({ params })

// The relayer's address does not change during a session.
let info: Promise<{ relayer?: string; watcher?: string; error?: string }> | null = null
// Asked a few times before giving up, so a busy moment on the network never stops a trade.
async function askInfo() {
  let last: unknown
  for (let i = 0; i < 4; i++) {
    try {
      const j = await fetch(`${RELAYER_URL}/info`).then((r) => r.json())
      if (j.relayer) return j
      last = new Error(j.error || 'relayer not configured')
    } catch (e) {
      last = e
    }
    await new Promise((r) => setTimeout(r, 600 * (i + 1)))
  }
  throw last
}
const relayerInfo = () =>
  (info ??= askInfo().catch((e) => {
    info = null
    throw e
  }))

// The pool's notes, kept from the last read. A trade reuses them when the pool has
// not changed since, instead of reading its whole history again.
let lastVault: Awaited<ReturnType<typeof readVault>> | null = null
async function vault(fresh = false) {
  if (lastVault && !fresh) {
    const size = await client.readContract({ address: VAULT, abi: TREE_SIZE_ABI, functionName: 'treeSize' })
    if (BigInt(lastVault.leaves.length) === size) return lastVault
  }
  lastVault = await readVault(client, VAULT, VAULT_FROM_BLOCK)
  return lastVault
}
const TREE_SIZE_ABI = parseAbi(['function treeSize() view returns (uint256)'])

/** This account's trades (transaction and output-note key), for the Founding Holder rebate. */
export async function ownTrades(account: Account) {
  return myTrades(account, await vault())
}

const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)))

export { relayerInfo }
export type Stage = 'preparing' | 'proving' | 'sending' | 'done'

type Ext = {
  recipient: Address
  relayer: Address
  relayerFee: bigint
  adapter: Address
  assetOut: Address
  minOut: bigint
  outNpk: bigint
  deadline: bigint
  adapterData: `0x${string}`
  encryptedOutputs: readonly [`0x${string}`, `0x${string}`]
  encryptedSwapNote: `0x${string}`
}

/**
 * Spends notes of `asset` with a proof made on this device, releases `amount`
 * as `ext` says (to a wallet, or into a swap), and keeps the change as a new
 * private note. The relayer only delivers it and pays the gas.
 */
// While a private transaction is in flight the chain is half-updated; balance
// refreshes wait until it lands, so the number never jumps through odd values.
let inFlight = 0
export const txInFlight = () => inFlight > 0

export async function privateTx(
  account: Account,
  notes: OwnedNote[],
  asset: Address,
  amount: bigint,
  makeExt: (relayer: Address, sealed: readonly [`0x${string}`, `0x${string}`]) => Promise<Ext>,
  onStage: (s: Stage) => void,
) {
  inFlight++
  try {
    return await privateTxInner(account, notes, asset, amount, makeExt, onStage)
  } finally {
    inFlight--
  }
}

async function privateTxInner(
  account: Account,
  notes: OwnedNote[],
  asset: Address,
  amount: bigint,
  makeExt: (relayer: Address, sealed: readonly [`0x${string}`, `0x${string}`]) => Promise<Ext>,
  onStage: (s: Stage) => void,
) {
  onStage('preparing')
  const inputs = pick(notes, BigInt(asset), amount)
  const total = inputs.reduce((s, n) => s + n.amount, 0n)
  const changeAmount = total - amount

  const info = await relayerInfo()
  if (!info.relayer) throw new Error(info.error || 'relayer not configured')
  const outputs: { npk: bigint; amount: bigint }[] = []
  const sealed: `0x${string}`[] = []
  if (changeAmount > 0n) {
    const change = await createNote({ pk: account.pk, asset, amount: changeAmount })
    outputs.push({ npk: change.npk, amount: change.amount })
    sealed.push(await sealNote(account.viewKey, change))
  }
  while (sealed.length < 2) sealed.push(decoyNote())

  const ext = await makeExt(getAddress(info.relayer), [sealed[0], sealed[1]] as const)
  const extDataHash = await client.readContract({ address: VAULT, abi: VAULT_ABI, functionName: 'extDataHash', args: [ext] })

  // If sending fails for a reason that is not the person's (the pool moved on, or the
  // network dropped a request), read the pool fresh and try once more by itself.
  let body: { hash?: string; confirmed?: boolean; reverted?: boolean; error?: string; orderId?: string } = {}
  for (let attempt = 0; attempt < 2; attempt++) {
    // a retry keeps the step already on screen, so progress never jumps backwards
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1500))
    const state = await vault(attempt > 0)
    if (attempt === 0) onStage('proving')
    const { proof, tx } = await prove({
      wasm: ZK.wasm,
      zkey: ZK.zkey,
      leaves: state.leaves.map((l) => l.commitment),
      asset,
      inputs,
      outputs,
      publicAmount: amount,
      extDataHash,
    })

    if (attempt === 0) onStage('sending')
    const res = await fetch(`${RELAYER_URL}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proof: json(proof), tx: json(tx), ext: json(ext) }),
    }).catch(() => null)
    body = res ? await res.json().catch(() => ({ error: 'The relayer did not answer.' })) : { error: 'The relayer did not answer.' }
    if (body.hash) break
    if (/country|not available/i.test(body.error || '')) break
  }
  if (!body.hash) throw new Error(body.error || 'The relayer could not send it.')
  if (body.reverted) throw new Error('The trade did not go through. Nothing was spent.')
  if (!body.confirmed) await client.waitForTransactionReceipt({ hash: body.hash as `0x${string}` })
  onStage('done')
  return { hash: body.hash as string, orderId: body.orderId }
}

const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600)

/** Sends `amount` of ETH from the private balance to `to`. */
export function sendOut(account: Account, notes: OwnedNote[], amount: bigint, to: string, onStage: (s: Stage) => void) {
  const recipient = getAddress(to)
  return privateTx(account, notes, ETH, amount, async (relayer, sealed) => ({
    recipient,
    relayer,
    relayerFee: 0n,
    adapter: ETH,
    assetOut: ETH,
    minOut: 0n,
    outNpk: 0n,
    deadline: deadline(),
    adapterData: '0x',
    encryptedOutputs: sealed,
    encryptedSwapNote: '0x',
  }), onStage).then((r) => r.hash)
}

/**
 * Trades privately: sells `amountIn` of `assetIn` from the private balance
 * through Uniswap v4 and keeps everything bought as a new private note.
 */
export function trade(
  account: Account,
  notes: OwnedNote[],
  o: { assetIn: Address; amountIn: bigint; assetOut: Address; minOut: bigint; route: PoolKey[] },
  onStage: (s: Stage) => void,
) {
  return privateTx(account, notes, o.assetIn, o.amountIn, async (relayer, sealed) => {
    const out = await createNote({ pk: account.pk, asset: o.assetOut, amount: 0n })
    return {
      recipient: ETH,
      relayer,
      relayerFee: 0n,
      adapter: ADAPTER,
      assetOut: o.assetOut,
      minOut: o.minOut,
      outNpk: out.npk,
      deadline: deadline(),
      adapterData: encodeAbiParameters([{ type: 'tuple[]', components: POOL_KEY }], [o.route]),
      encryptedOutputs: sealed,
      // the amount bought is stated by the chain; the backup only carries the secret
      encryptedSwapNote: await sealNote(account.viewKey, { blinding: out.blinding, amount: 0n, asset: BigInt(o.assetOut) }),
    }
  }, onStage).then((r) => r.hash)
}

// ──────────────────────────────────────────────────────────── Telegram alerts

export const BOT = 'https://furtive-bot.furtivehq.workers.dev'
/**
 * Turns Heads up alerts on or off. Sends only the token addresses and symbols you
 * hold, signed by Telegram so the bot knows which chat to message. No wallet, no amounts.
 */
export async function setAlerts(on: boolean, tokens: { address: string; symbol: string }[], signed: string) {
  const r = await fetch(`${BOT}/alerts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ initData: signed, on, tokens, network: NETWORK }) })
  const j = await r.json()
  if (j.error) throw new Error(j.error)
  return j as { on: boolean; watching?: number }
}

/**
 * For a trade you started in the chat: the bot posts the result back there.
 * It sends only what you asked the bot for already (the token and amounts), never
 * the transaction, so the bot still cannot tie your chat to a trade on the chain.
 */
export function sendReceipt(signed: string, r: { side: 'buy' | 'sell'; symbol: string; address: string; spent: string; spentSymbol: string; got: string; gotSymbol: string }) {
  if (!signed) return
  fetch(`${BOT}/receipt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ initData: signed, ...r }), keepalive: true }).catch(() => {})
}

// ─────────────────────────────────────────────────────────── price and activity

let priceCache: { usd: number; at: number } | null = null
/** ETH in dollars, through our relayer (cached there), or null if unavailable. */
export async function ethUsd(): Promise<number | null> {
  if (priceCache && Date.now() - priceCache.at < 60_000) return priceCache.usd
  try {
    const r = await fetch(`${RELAYER_URL}/price`)
    const j = await r.json()
    if (typeof j.ethUsd === 'number') {
      priceCache = { usd: j.ethUsd, at: Date.now() }
      return j.ethUsd
    }
  } catch {}
  return priceCache?.usd ?? null
}

export type Activity = {
  kind: 'add' | 'send' | 'buy' | 'sell' | 'order'
  /** orders: what was set, like "Stop-loss on TSLA" */
  label?: string
  /** money coming back in (an order cancelled, expired or filled) */
  incoming?: boolean
  amount: string
  to?: string
  symbol?: string
  hash: string
  at: number
  /** trades: what you got, what the next-best route would have paid, and how many routes were compared */
  got?: string
  next?: string
  gain?: string
  outSymbol?: string
  routes?: number
}

/** What this phone has done, newest first. Kept on the device only. */
const activityKey = (account: Account) => storeKey(`furtive.activity.${account.pk.toString(16).slice(0, 16)}`)
export function loadActivity(account: Account): Activity[] {
  try {
    return JSON.parse(localStorage.getItem(activityKey(account)) || '[]')
  } catch {
    return []
  }
}
export function logActivity(account: Account, a: Activity) {
  try {
    const list = [a, ...loadActivity(account)].slice(0, 50)
    localStorage.setItem(activityKey(account), JSON.stringify(list))
  } catch {}
}

/** Turns chain and network errors into something a person can act on. */
export function friendly(e: unknown): string {
  const m = (e instanceof Error ? e.message : String(e)).toLowerCase()
  if (m.includes('insufficient') || m.includes('exceeds the balance')) return 'Not enough ETH to cover this and its fee.'
  if (m.includes('relayer not configured')) return 'Sending is paused for a moment. Try again shortly.'
  if (m.includes('429') || m.includes('too many') || m.includes('http request failed')) return 'The network is busy right now. Nothing was sent, so try again in a few seconds.'
  if (m.includes('fetch') || m.includes('network') || m.includes('timeout')) return 'Could not reach the network. Check your connection.'
  if (m.includes('notes') && m.includes('spread')) return 'Your balance is split across several notes. Send a smaller amount for now.'
  if (m.includes('not enough private balance')) return 'Not enough private balance.'
  if (m.includes('could not read your balance')) return 'Could not update your balance. It will retry by itself.'
  return 'That did not go through. Nothing was sent, so you can try again.'
}
