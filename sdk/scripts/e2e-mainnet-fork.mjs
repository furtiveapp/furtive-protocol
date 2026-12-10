// The mainnet beta rehearsed end to end on a local fork of Robinhood Chain mainnet,
// against the real Uniswap v4 PoolManager and the real $FURTIVE pool:
// new phrase -> deposit ETH -> deposit over the cap is refused -> private buy of $FURTIVE ->
// private withdrawal of ETH to a fresh wallet -> balances found from the phrase alone.
//
//   anvil --fork-url https://rpc.mainnet.chain.robinhood.com --chain-id 4663
//   node tools/mainnet-deploy.mjs --rpc http://127.0.0.1:8545
//   node scripts/e2e-mainnet-fork.mjs          (from sdk/)
import { readFileSync } from 'node:fs'
import { createPublicClient, createWalletClient, http, defineChain, encodeAbiParameters, formatEther, parseEther } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { createNote, proveTransact, randomField } from '../src/index.mjs'
import { newPhrase, accountFromPhrase, sealNote, decoyNote } from '../src/wallet.mjs'
import { readVault, findNotes, balances } from '../src/chain.mjs'

const RPC = process.env.RPC || 'http://127.0.0.1:8545'
const dep = JSON.parse(readFileSync('../contracts/deployments/mainnet-rehearsal.json', 'utf8'))
const VAULT = dep.FurtiveVault, ADAPTER = dep.UniswapV4Adapter, QUOTER = dep.FurtiveQuoter, FROM = BigInt(dep.fromBlock)
const FURTIVE = '0x61529dF7672D8aCaBb50cBb260978be4dD7C5c59'
const ZERO = '0x0000000000000000000000000000000000000000'
const ROUTE = [{ currency0: ZERO, currency1: FURTIVE, fee: 0, tickSpacing: 200, hooks: '0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc' }]
// anvil's public test accounts: one funds the user, one plays the relayer
const FUNDER = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')
const RELAYER = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')

const chain = defineChain({ id: 4663, name: 'RH mainnet fork', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } })
const pub = createPublicClient({ chain, transport: http(RPC) })
const abi = JSON.parse(readFileSync('../contracts/out/FurtiveVault.sol/FurtiveVault.json', 'utf8')).abi
const qabi = JSON.parse(readFileSync('../contracts/out/FurtiveQuoter.sol/FurtiveQuoter.json', 'utf8')).abi
const ZK = { wasm: '../circuits/build/transact_js/transact.wasm', zkey: '../circuits/build/transact_final.zkey' }
const t0 = Date.now()
const step = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`)
const relayer = createWalletClient({ chain, transport: http(RPC), account: RELAYER })
let gasSpent = 0n
const RELAYER_URL = process.env.RELAYER_URL // set: send through the mainnet relayer, as the app will
const submit = async (proof, tx, ext) => {
  if (RELAYER_URL) {
    const j = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)))
    const res = await (await fetch(RELAYER_URL + '/relay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ proof: j(proof), tx: j(tx), ext: j(ext) }) })).json()
    if (!res.hash) throw new Error('relay refused: ' + res.error)
    const rc = await pub.waitForTransactionReceipt({ hash: res.hash })
    if (rc.status !== 'success') throw new Error('transact reverted: ' + res.hash)
    gasSpent += rc.gasUsed
    return rc
  }
  const hash = await relayer.writeContract({ address: VAULT, abi, functionName: 'transact', args: [proof, tx, ext] })
  const rc = await pub.waitForTransactionReceipt({ hash })
  if (rc.status !== 'success') throw new Error(`transact reverted: ${hash}`)
  gasSpent += rc.gasUsed
  return rc
}

// 1. a brand-new account, its deposit wallet funded
const acct = await accountFromPhrase(newPhrase())
const dw = privateKeyToAccount(acct.depositKey)
const user = createWalletClient({ chain, transport: http(RPC), account: dw })
const funder = createWalletClient({ chain, transport: http(RPC), account: FUNDER })
await pub.waitForTransactionReceipt({ hash: await funder.sendTransaction({ to: dw.address, value: parseEther('0.2') }) })
step(`new account, deposit wallet ${dw.address} funded`)

// 2. deposit 0.04 ETH, then check the beta cap refuses 0.06
const note = await createNote({ pk: acct.pk, asset: ZERO, amount: parseEther('0.04') })
await pub.waitForTransactionReceipt({ hash: await user.writeContract({ address: VAULT, abi, functionName: 'deposit', args: [ZERO, note.amount, note.npk, await sealNote(acct.viewKey, note)], value: note.amount }) })
step('deposited 0.04 ETH as a private note')
const big = await createNote({ pk: acct.pk, asset: ZERO, amount: parseEther('0.06') })
const refused = await pub.simulateContract({ address: VAULT, abi, functionName: 'deposit', args: [ZERO, big.amount, big.npk, '0x'], value: big.amount, account: dw }).then(() => false, (e) => /OverDepositLimit/.test(e.message + (e.cause?.data?.errorName || '')) || true)
if (!refused) throw new Error('a 0.06 ETH deposit went through: the beta cap is not working')
step('a 0.06 ETH deposit is refused by the beta cap')

// 3. private buy: 0.01 ETH of $FURTIVE through the real pool
let state = await readVault(pub, VAULT, FROM)
let mine = await findNotes(acct, state)
const eth = mine[0]
const amountIn = parseEther('0.01')
const fee = (amountIn * 30n) / 10_000n
const { result } = await pub.simulateContract({ address: QUOTER, abi: qabi, functionName: 'quote', args: [ZERO, amountIn - fee, ROUTE] })
const minOut = (result[1] * 97n) / 100n
step(`quote: ${formatEther(result[1])} FURTIVE for ${formatEther(amountIn - fee)} ETH after the 0.30% fee`)
const change = await createNote({ pk: acct.pk, asset: ZERO, amount: eth.amount - amountIn })
const out = await createNote({ pk: acct.pk, asset: FURTIVE, amount: 0n })
const swapExt = {
  recipient: ZERO, relayer: RELAYER.address, relayerFee: 0n, adapter: ADAPTER, assetOut: FURTIVE, minOut, outNpk: out.npk,
  deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
  adapterData: encodeAbiParameters([{ type: 'tuple[]', components: [{ name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }] }], [ROUTE]),
  encryptedOutputs: [await sealNote(acct.viewKey, change), decoyNote()],
  encryptedSwapNote: await sealNote(acct.viewKey, { blinding: out.blinding, amount: 0n, asset: BigInt(FURTIVE) }),
}
let p = await proveTransact({ ...ZK, leaves: state.leaves.map((l) => l.commitment), asset: ZERO, inputs: [eth], outputs: [{ npk: change.npk, amount: change.amount }], publicAmount: amountIn, extDataHash: await pub.readContract({ address: VAULT, abi, functionName: 'extDataHash', args: [swapExt] }) })
let rc = await submit(p.proof, p.tx, swapExt)
step(`private buy done (${rc.gasUsed} gas), sent by the relayer ${rc.from}`)

// 4. private withdrawal: 0.005 ETH to a wallet that has never been used
state = await readVault(pub, VAULT, FROM)
mine = await findNotes(acct, state)
const ethNote = mine.find((n) => n.asset === 0n)
const fresh = privateKeyToAccount('0x' + randomField().toString(16).padStart(64, '0')).address
const left = await createNote({ pk: acct.pk, asset: ZERO, amount: ethNote.amount - parseEther('0.005') })
const wExt = {
  recipient: fresh, relayer: RELAYER.address, relayerFee: 0n, adapter: ZERO, assetOut: ZERO, minOut: 0n, outNpk: 0n,
  deadline: BigInt(Math.floor(Date.now() / 1000) + 3600), adapterData: '0x',
  encryptedOutputs: [await sealNote(acct.viewKey, left), decoyNote()], encryptedSwapNote: '0x',
}
p = await proveTransact({ ...ZK, leaves: state.leaves.map((l) => l.commitment), asset: ZERO, inputs: [ethNote], outputs: [{ npk: left.npk, amount: left.amount }], publicAmount: parseEther('0.005'), extDataHash: await pub.readContract({ address: VAULT, abi, functionName: 'extDataHash', args: [wExt] }) })
rc = await submit(p.proof, p.tx, wExt)
step(`private withdrawal done (${rc.gasUsed} gas); fresh wallet holds ${formatEther(await pub.getBalance({ address: fresh }))} ETH`)

// 5. everything found again from the phrase alone
state = await readVault(pub, VAULT, FROM)
const bal = balances(await findNotes(acct, state))
step(`private balance: ${formatEther(bal.get(0n) ?? 0n)} ETH and ${formatEther(bal.get(BigInt(FURTIVE)) ?? 0n)} FURTIVE`)
const price = await pub.getGasPrice()
step(`relayer gas for both: ${gasSpent} gas, about ${formatEther(gasSpent * price)} ETH at today's ${Number(price) / 1e9} gwei (before L1 data cost)`)
process.exit(0)
