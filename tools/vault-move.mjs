// Moves Furtive to a new vault on the same ceremony key (a fix that needs a new
// vault, the circuit and key unchanged). Run from furtive/:
//
//   node tools/vault-move.mjs --tag v2 --title "..." --detail "..."
//   node tools/vault-move.mjs --tag v2 ... --rpc http://127.0.0.1:8545   rehearsal on anvil --chain-id 46630
//
// 1. refuses to deploy unless the verifier in contracts/ is byte for byte the ceremony's
// 2. keeps today's rescue page as rescue-<tag>.html, for funds left in the current vault
// 3. deploys a new verifier, vault and adapter (contracts/script/DeployTestnet.s.sol)
// 4. points the app, rescue tool, relayer, site and test scripts at the new addresses
// 5. records it in contracts/deployments/testnet.json and adds a changelog entry
// 6. rebuilds the rescue tool
// It deploys nothing to Cloudflare.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined }
const RPC = arg('--rpc') || 'rh_testnet'
const LOCAL = RPC !== 'rh_testnet'
const TAG = arg('--tag'), TITLE = arg('--title'), DETAIL = arg('--detail')
if (!/^v\d+$/.test(TAG || '') || !TITLE || !DETAIL) throw new Error('usage: --tag v2 --title "..." --detail "..."')
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], shell: process.platform === 'win32', ...opts })
const edit = (file, fn) => { const before = readFileSync(file, 'utf8'); const after = fn(before); if (after === before) throw new Error(`nothing changed in ${file}`); writeFileSync(file, after) }
const lf = (s) => s.replace(/\r\n/g, '\n')

// 1. only the ceremony's verifier is ever deployed
const ours = lf(readFileSync('contracts/src/verifiers/TransactVerifier.sol', 'utf8'))
const ceremony = lf(readFileSync('../furtive-ceremony/final/TransactVerifier.sol', 'utf8'))
if (ours !== ceremony) throw new Error('contracts/src/verifiers/TransactVerifier.sol is not the ceremony verifier: refusing to deploy')
const final = JSON.parse(readFileSync('../furtive-ceremony/final/final.json', 'utf8'))

// 2. today's rescue page keeps working for the vault being retired
const depFile = 'contracts/deployments/testnet.json'
const dep = JSON.parse(readFileSync(depFile, 'utf8'))
const KEEP = `app/public/rescue-${TAG}.html`
if (existsSync(KEEP)) throw new Error(`${KEEP} exists already: pick a new --tag`)
if (!readFileSync('app/public/rescue.html', 'utf8').includes(dep.FurtiveVault)) throw new Error('app/public/rescue.html is not the rescue page of the current vault')
copyFileSync('app/public/rescue.html', KEEP)

// 3. deploy
sh('forge', ['build'], { cwd: 'contracts', stdio: 'inherit' })
const env = { ...process.env, FOUNDRY_PROFILE: 'deploy' } // links the Poseidon libraries already on chain
if (LOCAL) env.DEPLOYER_PK ??= '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' // anvil's public test key
const out = sh('forge', ['script', 'script/DeployTestnet.s.sol', '--rpc-url', RPC, '--broadcast', '--slow', '--skip-simulation', '--gas-estimate-multiplier', '150'], { cwd: 'contracts', env })
const addr = (label) => out.match(new RegExp(`${label}\\s+(0x[0-9a-fA-F]{40})`))?.[1] ?? (() => { throw new Error(`no ${label} address in:\n${out}`) })()
const next = { verifier: addr('verifier'), vault: addr('vault'), adapter: addr('adapter') }
const run = JSON.parse(readFileSync('contracts/broadcast/DeployTestnet.s.sol/46630/run-latest.json', 'utf8'))
const fromBlock = BigInt(run.receipts.find((r) => r.contractAddress?.toLowerCase() === next.vault.toLowerCase()).blockNumber)
console.log(`deployed: verifier ${next.verifier}, vault ${next.vault}, adapter ${next.adapter}, block ${fromBlock}`)

// 4. point everything at it
const old = { vault: dep.FurtiveVault, adapter: dep.UniswapV4Adapter, verifier: dep.TransactVerifier, fromBlock: String(dep.fromBlock) }
const swap = (s) => s
  .replace(new RegExp(old.vault, 'gi'), next.vault)
  .replace(new RegExp(old.adapter, 'gi'), next.adapter)
  .replaceAll(`${old.fromBlock}n`, `${fromBlock}n`)
for (const f of ['app/src/lib/config.ts', 'app/rescue/rescue.ts', 'relayer/wrangler.toml', 'sdk/scripts/e2e-order.mjs', 'sdk/scripts/e2e-relay.mjs', 'sdk/scripts/e2e-rescue-order.mjs', 'sdk/scripts/e2e-swap.mjs']) {
  if (readFileSync(f, 'utf8').match(new RegExp(old.vault, 'i'))) edit(f, swap)
}
const rescueUrl = `https://app.furtive.app/rescue-${TAG}`
edit('app/src/lib/config.ts', (s) => s.replace(/(export const PREVIOUS_VAULT: [^=]+= ).+/, `$1{ address: '${old.vault}', fromBlock: ${old.fromBlock}n, rescue: '${rescueUrl}' }`))

const today = new Date().toISOString().slice(0, 10)
edit('web/src/lib/contracts.ts', (s) => s
  .replace(old.vault, next.vault).replace(old.adapter, next.adapter).replace(old.verifier, next.verifier)
  .replace(/(export const RETIRED: \[string, string\]\[\] = \[\r?\n)/, `$1  ['${old.vault}', 'Vault, retired ${today}'],\n`))
const q = (t) => t.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
edit('web/src/lib/changelog.ts', (s) => s.replace(/(export const CHANGELOG: [^=]+= \[\r?\n)/, `$1  {\n    date: '${today}',\n    items: [['${q(TITLE)}', '${q(DETAIL)}']],\n  },\n`))

// 5. the record; the retired vault stays listed with its rescue page
writeFileSync(depFile, JSON.stringify({
  ...dep,
  deployedAt: today,
  FurtiveVault: next.vault,
  UniswapV4Adapter: next.adapter,
  TransactVerifier: next.verifier,
  fromBlock: Number(fromBlock),
  previousVault: { FurtiveVault: old.vault, UniswapV4Adapter: old.adapter, TransactVerifier: old.verifier, fromBlock: dep.fromBlock, retiredAt: today, rescue: rescueUrl, note: `same ceremony key (${final.sha256}); funds left here come out with ${rescueUrl}` },
  olderVaults: [...(dep.olderVaults || []), ...(dep.previousVault ? [dep.previousVault] : [])],
}, null, 2) + '\n')

// 6. the rescue tool, rebuilt for the new vault
sh('npx', ['vite', 'build', '--config', 'vite.rescue.config.ts'], { cwd: 'app', stdio: 'inherit' })
sh('node', ['../tools/pack-rescue.mjs'], { cwd: 'app', stdio: 'inherit' })
if (!readFileSync('app/public/rescue.html', 'utf8').includes(next.vault)) throw new Error('the rebuilt rescue page does not name the new vault')

console.log(`
Moved to vault ${next.vault}${LOCAL ? ' (LOCAL REHEARSAL: git checkout . && git clean -f app/public before the real run)' : ''}.
Next: deploy relayer, app and site; check the live bundle; copy app/public/rescue.html to furtive-rescue; publish the protocol.`)
