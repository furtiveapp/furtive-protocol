import { getChainMeta } from '@spicenet-io/spiceflow-core'
import { rpcOverrides } from './src/flow/rpc'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import { fileURLToPath } from 'node:url'

import { cloudflare } from "@cloudflare/vite-plugin";

const nodeLibs = () => nodePolyfills({ include: ['buffer', 'process', 'util', 'stream', 'events', 'os', 'path', 'fs', 'constants'], globals: { Buffer: true, process: true } })

function flowWorker(mode: string) {
  const env = loadEnv(mode, process.cwd(), 'VITE_FLOW_')
  if (env.VITE_FLOW_PREVIEW === '1' || env.VITE_FLOW_PRIVY_APP_ID?.trim().length === 25)
    return { main: './src/flow/markets.worker.ts' }
}

export default defineConfig(({ mode }) => ({
  // Node shims only where snarkjs runs (the proof worker); the main screen needs none.
  plugins: [react(), tailwindcss(), cloudflare({ config: flowWorker(mode) }), {
    // The adjacent Furtive SDK uses the app's hashes. Wallet dependencies need
    // their own versions, so do not globally deduplicate this package.
    name: 'furtive-sdk-hashes',
    enforce: 'pre',
    resolveId(id, importer) {
      if (importer?.includes('/sdk/src/') && id.startsWith('@noble/hashes/'))
        return this.resolve(id, fileURLToPath(new URL('./src/main.tsx', import.meta.url)), { skipSelf: true })
    },
  }, {
    // Core ships provider-specific fallback URLs. Distribute only public transports.
    name: 'public-flow-rpcs',
    apply: 'build',
    renderChunk(code) {
      for (const [id, url] of Object.entries(rpcOverrides)) {
        const builtin = getChainMeta(Number(id))?.rpcUrl
        if (builtin) code = code.replaceAll(builtin, url)
      }
      if (/\.alchemy\.com\/v2\/[\w-]{10}/.test(code)) throw new Error('Unexpected RPC credential in bundle')
      return { code, map: null }
    },
  }],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@sdk': fileURLToPath(new URL('../sdk/src', import.meta.url)),
    },
    dedupe: ['snarkjs', 'circomlibjs', 'poseidon-lite', 'viem', '@zk-kit/lean-imt', '@scure/bip39'],
  },
  worker: { format: 'es', plugins: () => [nodeLibs()] },
  server: { fs: { allow: ['..'] } },
  build: { target: 'es2022' },
  optimizeDeps: { esbuildOptions: { target: 'es2022' } },
}))
