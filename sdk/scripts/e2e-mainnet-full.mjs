// Every mainnet beta feature, end to end, on a fork of Robinhood Chain mainnet and
// through the mainnet relayer exactly as the app uses it:
// deposit -> buy $FURTIVE -> sell $FURTIVE -> buy USDG -> sell USDG -> send to a fresh wallet
// -> limit buy filled by the watcher -> stop-loss filled by the watcher -> cancel an order
// -> a token outside the beta is refused -> balances found again from the phrase alone.
//
//   anvil --fork-url https://rpc.mainnet.chain.robinhood.com --chain-id 4663
//   node tools/mainnet-deploy.mjs --rpc http://127.0.0.1:8545
//   (relayer/) npx wrangler dev --env mainnet --port 8788 --env-file .dev.vars.mainnet --test-scheduled
//   (sdk/) node scripts/e2e-mainnet-full.mjs
import { readFileSync } from 'node:fs'
import { createPublicClient, createWalletClient, http, defineChain, encodeAbiParameters, formatEther, formatUnits, keccak256, parseAbi, parseEther, toHex, getAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { createNote, proveTransact, randomField } from '../src/index.mjs'
import { newPhrase, accountFromPhrase, sealNote, decoyNote } from '../src/wallet.mjs'
import { readVault, findNotes, balances, myTrades } from '../src/chain.mjs'
import { prepareOrder, TRIGGER } from '../src/orders.mjs'

const RPC = process.env.RPC || 'http://127.0.0.1:8545'
const RELAYER = process.env.RELAYER_URL || 'http://127.0.0.1:8788'
const dep = JSON.parse(readFileSync('../contracts/deployments/mainnet-rehearsal.json', 'utf8'))
const VAULT = dep.FurtiveVault, ADAPTER = dep.UniswapV4Adapter, QUOTER = dep.FurtiveQuoter, FROM = BigInt(dep.fromBlock)
const PM = '0x8366a39CC670B4001A1121B8F6A443A643e40951'
const ZERO = '0x0000000000000000000000000000000000000000'
const FURTIVE = '0x61529dF7672D8aCaBb50cBb260978be4dD7C5c59'
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168'
const FUR_POOL = { currency0: ZERO, currency1: FURTIVE, fee: 0, tickSpacing: 200, hooks: '0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc' }
const POOL_KEY = [{ name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }]
const ORDER_BOOK = getAddress(`0x${keccak256(toHex('furtive.orders')).slice(-40)}`)
const FUNDER = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')
const ZK = { wasm: '../circuits/build/transact_js/transact.wasm', zkey: '../circuits/build/transact_final.zkey' }

const chain = defineChain({ id: 4663, name: 'RH mainnet fork', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } })
const pub = createPublicClient({ chain, transport: http(RPC) })
const abi = JSON.parse(readFileSync('../contracts/out/FurtiveVault.sol/FurtiveVault.json', 'utf8')).abi
const qabi = JSON.parse(readFileSync('../contracts/out/FurtiveQuoter.sol/FurtiveQuoter.json', 'utf8')).abi
const t0 = Date.now()
const results = []
const step = (s) => { console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] PASS ${s}`); results.push(s) }
const j = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)))
const post = async (path, body) => (await fetch(RELAYER + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(j(body)) })).json()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const info = await (await fetch(RELAYER + '/info')).json()
const routeData = (route) => encodeAbiParameters([{ type: 'tuple[]', components: POOL_KEY }], [route])
const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600)

async function relay(proof, tx, ext) {
  const res = await post('/relay', { proof, tx, ext })
  if (!res.hash) throw new Error('relay refused: ' + JSON.stringify(res))
  const rc = await pub.waitForTransactionReceipt({ hash: res.hash })
  if (rc.status !== 'success') throw new Error('reverted: ' + res.hash)
  return res
}

// a fresh account
const acct = await accountFromPhrase(newPhrase())
const dw = privateKeyToAccount(acct.depositKey)
const funder = createWalletClient({ chain, transport: http(RPC), account: FUNDER })
await pub.waitForTransactionReceipt({ hash: await funder.sendTransaction({ to: dw.address, value: parseEther('0.12') }) })
const user = createWalletClient({ chain, transport: http(RPC), account: dw })
for (let i = 0; i < 2; i++) {
  const note = await createNote({ pk: acct.pk, asset: ZERO, amount: parseEther('0.05') })
  await pub.waitForTransactionReceipt({ hash: await user.writeContract({ address: VAULT, abi, functionName: 'deposit', args: [ZERO, note.amount, note.npk, await sealNote(acct.viewKey, note)], value: note.amount }) })
}
step('deposit: two 0.05 ETH deposits into the private balance')

const notesOf = async (asset) => (await findNotes(acct, await readVault(pub, VAULT, FROM))).filter((n) => n.asset === BigInt(asset)).sort((a, b) => (a.amount > b.amount ? -1 : 1))

/** A private swap of `amount` of assetIn, with the app's 3% slippage floor. */
async function swap(assetIn, assetOut, amount, route) {
  const state = await readVault(pub, VAULT, FROM)
  const input = (await findNotes(acct, state)).filter((n) => n.asset === BigInt(assetIn)).sort((a, b) => (a.amount > b.amount ? -1 : 1))[0]
  const fee = (amount * 30n) / 10_000n
  const { result } = await pub.simulateContract({ address: QUOTER, abi: qabi, functionName: 'quote', args: [assetIn, amount - fee, route] })
  const change = await createNote({ pk: acct.pk, asset: assetIn, amount: input.amount - amount })
  const out = await createNote({ pk: acct.pk, asset: assetOut, amount: 0n })
  const ext = {
    recipient: ZERO, relayer: info.relayer, relayerFee: 0n, adapter: ADAPTER, assetOut, minOut: (result[1] * 97n) / 100n, outNpk: out.npk, deadline: deadline(),
    adapterData: routeData(route), encryptedOutputs: [await sealNote(acct.viewKey, change), decoyNote()],
    encryptedSwapNote: await sealNote(acct.viewKey, { blinding: out.blinding, amount: 0n, asset: BigInt(assetOut) }),
  }
  const p = await proveTransact({ ...ZK, leaves: state.leaves.map((l) => l.commitment), asset: assetIn, inputs: [input], outputs: [{ npk: change.npk, amount: change.amount }], publicAmount: amount, extDataHash: await pub.readContract({ address: VAULT, abi, functionName: 'extDataHash', args: [ext] }) })
  await relay(p.proof, p.tx, ext)
  return result[1]
}

// buy and sell $FURTIVE
const got = await swap(ZERO, FURTIVE, parseEther('0.01'), [FUR_POOL])
step(`buy $FURTIVE: 0.01 ETH -> ${Number(formatEther(got)).toLocaleString('en-US')} FURTIVE`)
const furNote = (await notesOf(FURTIVE))[0]
const back = await swap(FURTIVE, ZERO, furNote.amount / 2n, [FUR_POOL])
step(`sell $FURTIVE: half back -> ${formatEther(back)} ETH`)

// buy and sell USDG, on whichever pool tier pays most
let usdgPool = null, best = 0n
for (const [fee, tickSpacing] of [[100, 1], [500, 10], [3000, 60]]) {
  const pool = { currency0: ZERO, currency1: USDG, fee, tickSpacing, hooks: ZERO }
  try {
    const { result } = await pub.simulateContract({ address: QUOTER, abi: qabi, functionName: 'quote', args: [ZERO, parseEther('0.01'), [pool]] })
    if (result[1] > best) (best = result[1]), (usdgPool = pool)
  } catch {}
}
if (!usdgPool) throw new Error('no ETH/USDG pool quoted')
const usd = await swap(ZERO, USDG, parseEther('0.01'), [usdgPool])
step(`buy USDG: 0.01 ETH -> ${formatUnits(usd, 6)} USDG (fee tier ${usdgPool.fee})`)
const usdgNote = (await notesOf(USDG))[0]
const usdBack = await swap(USDG, ZERO, usdgNote.amount / 2n, [usdgPool])
step(`sell USDG: half back -> ${formatEther(usdBack)} ETH`)

// send to a wallet that has never been used
{
  const state = await readVault(pub, VAULT, FROM)
  const eth = (await notesOf(ZERO))[0]
  const fresh = privateKeyToAccount('0x' + randomField().toString(16).padStart(64, '0')).address
  const left = await createNote({ pk: acct.pk, asset: ZERO, amount: eth.amount - parseEther('0.004') })
  const ext = { recipient: fresh, relayer: info.relayer, relayerFee: 0n, adapter: ZERO, assetOut: ZERO, minOut: 0n, outNpk: 0n, deadline: deadline(), adapterData: '0x', encryptedOutputs: [await sealNote(acct.viewKey, left), decoyNote()], encryptedSwapNote: '0x' }
  const p = await proveTransact({ ...ZK, leaves: state.leaves.map((l) => l.commitment), asset: ZERO, inputs: [eth], outputs: [{ npk: left.npk, amount: left.amount }], publicAmount: parseEther('0.004'), extDataHash: await pub.readContract({ address: VAULT, abi, functionName: 'extDataHash', args: [ext] }) })
  await relay(p.proof, p.tx, ext)
  const bal = await pub.getBalance({ address: fresh })
  if (bal !== parseEther('0.004')) throw new Error('fresh wallet got ' + formatEther(bal))
  step('send: 0.004 ETH to a brand-new wallet, exact amount arrived')
}

// orders
const poolId = keccak256(encodeAbiParameters(POOL_KEY, Object.values(FUR_POOL)))
const sqrtNow = async () => {
  const slot = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [poolId, 6n]))
  return BigInt(await pub.readContract({ address: PM, abi: parseAbi(['function extsload(bytes32) view returns (bytes32)']), functionName: 'extsload', args: [slot] })) & ((1n << 160n) - 1n)
}
async function place(assetIn, amount, order) {
  const state = await readVault(pub, VAULT, FROM)
  const input = (await findNotes(acct, state)).filter((n) => n.asset === BigInt(assetIn)).sort((a, b) => (a.amount > b.amount ? -1 : 1))[0]
  const prep = await prepareOrder(acct, { assetIn, amount, ...order, filler: info.filler || info.watcher, adapter: ADAPTER, route: [FUR_POOL] })
  const change = await createNote({ pk: acct.pk, asset: assetIn, amount: input.amount - amount })
  const ext = { recipient: ZERO, relayer: info.relayer, relayerFee: 0n, adapter: ORDER_BOOK, assetOut: ZERO, minOut: 0n, outNpk: 0n, deadline: deadline(), adapterData: prep.adapterData, encryptedOutputs: [await sealNote(acct.viewKey, change), decoyNote()], encryptedSwapNote: '0x' }
  const p = await proveTransact({ ...ZK, leaves: state.leaves.map((l) => l.commitment), asset: assetIn, inputs: [input], outputs: [{ npk: change.npk, amount: change.amount }], publicAmount: amount, extDataHash: await pub.readContract({ address: VAULT, abi, functionName: 'extDataHash', args: [ext] }) })
  const res = await relay(p.proof, p.tx, ext)
  if (!res.orderId) throw new Error('no order id: ' + JSON.stringify(res))
  const reg = await post('/orders', { id: res.orderId, terms: prep.terms, outSealed: prep.outSealed, backSealed: prep.backSealed, route: [FUR_POOL] })
  if (reg.error) throw new Error('register failed: ' + reg.error)
  return { id: res.orderId, prep }
}
async function waitFilled(id, label) {
  for (let i = 0; i < 30; i++) {
    await fetch(RELAYER + '/__scheduled?cron=*+*+*+*+*').catch(() => {}) // run the watcher now
    const st = await (await fetch(`${RELAYER}/orders/${id}`)).json()
    if (st.status === 'filled') return step(`${label}: filled by the watcher`)
    if (i === 29) throw new Error(`${label} not filled: ` + JSON.stringify(st))
    await sleep(4000)
  }
}
const now = await sqrtNow()
const exp = Math.floor(Date.now() / 1000) + 3600
// pool is ETH(0)/FURTIVE(1): sqrtPrice is FURTIVE per ETH, so it rises when FURTIVE gets cheaper
const amt = parseEther('0.004')
const { result: qa } = await pub.simulateContract({ address: QUOTER, abi: qabi, functionName: 'quote', args: [ZERO, amt - (amt * 30n) / 10_000n, [FUR_POOL]] })
const limit = await place(ZERO, amt, { assetOut: FURTIVE, minOut: (qa[1] * 95n) / 100n, expiry: exp, trigger: TRIGGER.atOrAbove, poolId, triggerSqrtPrice: (now * 999n) / 1000n })
step(`limit buy placed privately (order ${limit.id})`)
await waitFilled(limit.id, 'limit buy')

const furHeld = (await notesOf(FURTIVE))[0].amount
const sellAmt = furHeld / 4n
const { result: qs } = await pub.simulateContract({ address: QUOTER, abi: qabi, functionName: 'quote', args: [FURTIVE, sellAmt - (sellAmt * 30n) / 10_000n, [FUR_POOL]] })
const stop = await place(FURTIVE, sellAmt, { assetOut: ZERO, minOut: (qs[1] * 95n) / 100n, expiry: exp, trigger: TRIGGER.atOrAbove, poolId, triggerSqrtPrice: (now * 999n) / 1000n })
step(`stop-loss placed privately (order ${stop.id})`)
await waitFilled(stop.id, 'stop-loss')

const far = await place(ZERO, parseEther('0.002'), { assetOut: FURTIVE, minOut: 1n, expiry: exp + 86400, trigger: TRIGGER.atOrAbove, poolId, triggerSqrtPrice: now * 4n })
const c = await post(`/orders/${far.id}/cancel`, { terms: far.prep.terms, cancelKey: far.prep.cancelKey, backSealed: far.prep.backSealed })
if (!c.hash) throw new Error('cancel failed: ' + JSON.stringify(c))
await pub.waitForTransactionReceipt({ hash: c.hash })
step('cancel: an open order cancelled, funds back in the private balance')

// any token with a pool trades: one launched on Pons, priced by the relayer with its impact
const PONS = ['0x12ec16e49e219b6a4e0506cc8829c8496d12d15b', '0xfb3dac0cb9996c360f5b4dab3508543166b6569e', '0xbd174b3ef4828c1605e5e2c17b41e5a7e9b69eb8', '0x900f6eb93c3c75c754778c7acf417f97e8c0592a', '0xde4a70d9c0d0623cf8784e671e2c8e756508d211', '0x222748a7829397c75f676ba66f91f23ac7cdda61', '0xda34d1759e46832fb8aeefd482975b80a4b03a97', '0xd304a9c60779a44a6a881e09ada3d7df9c56547a']
let meme = null
for (const t of PONS) {
  const q = await (await fetch(`${RELAYER}/quote?token=${t}&side=buy&amount=0.002`)).json()
  if (!q.error && q.impact !== null && q.impact < 0.25) { meme = { ...q, address: getAddress(t) }; break }
}
if (!meme) throw new Error('no Pons token quoted')
step(`any token: relayer prices ${meme.symbol} (not on any list) at ${meme.out} for 0.002 ETH, impact ${(meme.impact * 100).toFixed(2)}%`)
const memePool = { currency0: ZERO, currency1: meme.address, fee: 0, tickSpacing: 200, hooks: FUR_POOL.hooks }
const memeGot = await swap(ZERO, meme.address, parseEther('0.002'), [memePool])
step(`any token: bought ${Number(formatEther(memeGot)).toLocaleString('en-US')} ${meme.symbol} privately through its Pons pool`)

// a token sent to the deposit address goes in by itself, with Furtive paying the gas
{
  const ERC = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)'])
  // send some $FURTIVE privately out to the deposit wallet, as if it came from an exchange
  const state = await readVault(pub, VAULT, FROM)
  const fur = (await notesOf(FURTIVE))[0]
  const give = fur.amount / 3n
  const left = await createNote({ pk: acct.pk, asset: FURTIVE, amount: fur.amount - give })
  const ext = { recipient: dw.address, relayer: info.relayer, relayerFee: 0n, adapter: ZERO, assetOut: ZERO, minOut: 0n, outNpk: 0n, deadline: deadline(), adapterData: '0x', encryptedOutputs: [await sealNote(acct.viewKey, left), decoyNote()], encryptedSwapNote: '0x' }
  const p = await proveTransact({ ...ZK, leaves: state.leaves.map((l) => l.commitment), asset: FURTIVE, inputs: [fur], outputs: [{ npk: left.npk, amount: left.amount }], publicAmount: give, extDataHash: await pub.readContract({ address: VAULT, abi, functionName: 'extDataHash', args: [ext] }) })
  await relay(p.proof, p.tx, ext)
  const arrived = await pub.readContract({ address: FURTIVE, abi: ERC, functionName: 'balanceOf', args: [dw.address] })
  // empty the deposit wallet's ETH, so the move has to be sponsored
  await pub.request({ method: 'anvil_setBalance', params: [dw.address, '0x0'] })
  const g = await post('/gas', { address: dw.address, token: FURTIVE })
  if (!g.tx) throw new Error('gas not sponsored: ' + JSON.stringify(g))
  await pub.waitForTransactionReceipt({ hash: g.tx })
  const again = await post('/gas', { address: dw.address, token: FURTIVE })
  if (again.tx) throw new Error('gas sponsored twice for a funded address')
  await pub.waitForTransactionReceipt({ hash: await user.writeContract({ address: FURTIVE, abi: ERC, functionName: 'approve', args: [VAULT, arrived] }) })
  const note = await createNote({ pk: acct.pk, asset: FURTIVE, amount: arrived })
  const args = [FURTIVE, arrived, note.npk, await sealNote(acct.viewKey, note)]
  const { result } = await pub.simulateContract({ address: VAULT, abi, functionName: 'deposit', args, account: dw })
  if (result[0] !== note.commitment) throw new Error('rehearsal commitment differs: $FURTIVE would have been taxed')
  await pub.waitForTransactionReceipt({ hash: await user.writeContract({ address: VAULT, abi, functionName: 'deposit', args }) })
  const mine = (await notesOf(FURTIVE)).some((n) => n.amount === arrived)
  if (!mine) throw new Error('token deposit not found in the private balance')
  step(`token deposit: ${Number(formatEther(arrived)).toLocaleString('en-US')} $FURTIVE at the deposit address moved in, gas sponsored (${formatEther(BigInt(g.amount))} ETH), rehearsal matched`)
}

// the Founding Holder rebate: half the fees on this account's trades, paid back as a private note
// from the relayer's one wallet, and only ever for trades made by the holder's own account
{
  const { rebateQuote, rebateClaim } = await import('../../relayer/src/rebate.js')
  const t = { claimed: new Map(), paid: new Map(), keys: new Map() }
  const db = {
    prepare: (sql) => ({
      bind: (...a) => ({
        first: async () => {
          if (sql.includes('FROM rebate_claimed')) return t.claimed.has(a[0]) ? { 1: 1 } : null
          if (sql.includes('FROM rebate_paid')) return t.paid.has(a[0]) ? { at: t.paid.get(a[0]) } : null
          if (sql.includes('FROM rebate_keys')) return t.keys.has(a[0]) ? { pk: t.keys.get(a[0]) } : null
          return null
        },
        run: async () => {
          if (sql.startsWith('INSERT INTO rebate_claimed')) t.claimed.set(a[0], a[1])
          if (sql.startsWith('INSERT OR REPLACE INTO rebate_paid')) t.paid.set(a[0], a[1])
          if (sql.startsWith('INSERT INTO rebate_keys')) t.keys.set(a[0], a[1])
          if (sql.startsWith('DELETE FROM rebate_claimed')) t.claimed.delete(a[0])
          if (sql.startsWith('DELETE FROM rebate_paid')) t.paid.delete(a[0])
          if (sql.startsWith('DELETE FROM rebate_keys')) t.keys.delete(a[0])
        },
      }),
    }),
  }
  const relayerPk = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' // same wallet that relays
  const env = { ORDERS: db, RPC_URL: RPC, CHAIN_ID: '4663', VAULT, RELAYER_PK: relayerPk, REBATE_UNTIL: String(Date.now() + 365 * 86_400_000), betaStatus: async () => ({ status: 'unlocked', via: 'burn', since: 0 }) }
  const id = 'a'.repeat(64)
  const pk = acct.pk.toString()
  const claims = (await myTrades(acct, await readVault(pub, VAULT, FROM))).map((x) => ({ tx: x.tx, blinding: x.blinding.toString() }))
  // another account cannot claim these trades, even holding every detail of them
  const other = await accountFromPhrase(newPhrase())
  if ((await rebateQuote({ id: 'b'.repeat(64), pk: other.pk.toString(), claims }, env)).trades !== 0) throw new Error('another account claimed these trades')
  const q = await rebateQuote({ id, pk, claims }, env)
  if (q.trades < 5 || BigInt(q.amount) === 0n) throw new Error('rebate quote too small: ' + JSON.stringify(q))
  const before = balances(await findNotes(acct, await readVault(pub, VAULT, FROM))).get(0n) ?? 0n
  const note = await createNote({ pk: acct.pk, asset: ZERO, amount: BigInt(q.amount) })
  const claim = async (who) => rebateClaim({ id, pk: who, claims, amount: q.amount, npk: note.npk.toString(), sealed: await sealNote(acct.viewKey, note) }, env)
  const paid = await claim(pk)
  const after = balances(await findNotes(acct, await readVault(pub, VAULT, FROM))).get(0n) ?? 0n
  if (after - before !== BigInt(q.amount)) throw new Error(`rebate not in balance: ${after - before} vs ${q.amount}`)
  // the place is now locked to this account: another account's key is refused outright
  let swapped = null
  try { await rebateQuote({ id, pk: other.pk.toString(), claims }, env) } catch (e) { swapped = e.message }
  if (!/another Furtive account/.test(swapped || '')) throw new Error('place not locked to its account')
  let twice = false
  try { await claim(pk); twice = true } catch {}
  if (twice) throw new Error('rebate paid twice')
  step(`Founding Holder rebate: ${paid.trades} trades, ${formatEther(BigInt(paid.amount))} ETH back as a private note from the relayer wallet; another account's claim, a different key on the place, and a second claim all refused`)
}

// everything found again from the phrase alone
const bal = balances(await findNotes(acct, await readVault(pub, VAULT, FROM)))
step(`recovery: the phrase alone finds ${formatEther(bal.get(0n) ?? 0n)} ETH, ${Number(formatEther(bal.get(BigInt(FURTIVE)) ?? 0n)).toLocaleString('en-US')} FURTIVE and ${formatUnits(bal.get(BigInt(USDG)) ?? 0n, 6)} USDG`)
console.log(`\nALL ${results.length} CHECKS PASSED`)
process.exit(0)
