// Copies the ceremony proving files into public/zk, gzipped and named by their hash,
// as app/src/lib/config.ts expects. The development key is never copied.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
mkdirSync('public/zk', { recursive: true })
const ZK = readFileSync('src/lib/config.ts', 'utf8').match(/wasm: '\/zk\/([^']+)', zkey: '\/zk\/([^']+)'/)
for (const [src, name] of [['../circuits/build/transact_js/transact.wasm', ZK[1]], ['../circuits/build/transact_final.zkey', ZK[2]]]) {
  const bytes = readFileSync(src)
  const tag = createHash('sha256').update(bytes).digest('hex').slice(0, 10)
  if (!name.includes(tag)) throw new Error(`${src} does not match ${name} in config.ts`)
  writeFileSync(`public/zk/${name}`, gzipSync(bytes, { level: 9 }))
}
console.log('ceremony proving files copied')
