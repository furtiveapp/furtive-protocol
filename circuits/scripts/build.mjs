// Development keys for the transaction circuit, for local experiments only.
//
// They come from a single development contribution, so whoever ran this script
// could forge proofs against them. Everything is written under build/dev/ and
// nothing else is touched: the vault always uses the ceremony verifier in
// contracts/src/verifiers/, and the deploy refuses any other key.
//
//   node scripts/build.mjs
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'

const run = (...args) => execFileSync(process.execPath, ['node_modules/snarkjs/build/cli.cjs', ...args], { stdio: 'inherit' })

const R1CS = 'build/transact.r1cs'
const PTAU = 'ptau/ppot_0080_16.ptau'
const DEV = 'build/dev'
if (!existsSync(R1CS)) throw new Error('compile first: circom src/transact.circom --O2 --r1cs --wasm --sym -o build')
mkdirSync(DEV, { recursive: true })

run('groth16', 'setup', R1CS, PTAU, `${DEV}/transact_0000.zkey`)
run('zkey', 'contribute', `${DEV}/transact_0000.zkey`, `${DEV}/transact_dev.zkey`, '--name=furtive-dev', `-e=${randomBytes(32).toString('hex')}`)
run('zkey', 'export', 'verificationkey', `${DEV}/transact_dev.zkey`, `${DEV}/transact_vkey.json`)
run('zkey', 'export', 'solidityverifier', `${DEV}/transact_dev.zkey`, `${DEV}/TransactVerifier.sol`)
console.log(`development keys written to circuits/${DEV}; the ceremony verifier in contracts/ is untouched`)
