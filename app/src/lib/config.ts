import { defineChain } from 'viem'

// Robinhood Chain testnet. Mainnet values go here at launch.
export const CHAIN = defineChain({
  id: 46630,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc.testnet.chain.robinhood.com'] } },
  blockExplorers: { default: { name: 'Explorer', url: 'https://explorer.testnet.chain.robinhood.com' } },
})

export const VAULT = '0xC091878aB83f32c1827Aa4c44F51b162e997E0b0' as const
export const VAULT_FROM_BLOCK = 160663694n
/** The vault before this one. Funds left there come out with its own rescue page,
 *  which carries the proving key that vault checks. Set by tools/new-vault.mjs. */
export const PREVIOUS_VAULT: { address: `0x${string}`; fromBlock: bigint; rescue: string } | null = { address: '0xD67e1B54BFC3a89e5669C674B4AE097c8B5927aE', fromBlock: 160364083n, rescue: 'https://app.furtive.app/rescue-v2' }
export const RELAYER_URL = import.meta.env.VITE_RELAYER_URL || 'http://127.0.0.1:8787'
export const ETH = '0x0000000000000000000000000000000000000000' as const
export const ADAPTER = '0xC9083d143b2C91bde06A2a854dB481Abe8C4324D' as const
export const QUOTER = '0x520B8fC1a687eeD97Ad4015c4242A2111d8332aE' as const
export const POOL_MANAGER = '0x8366a39CC670B4001A1121B8F6A443A643e40951' as const

/** Tokens the app suggests. Anything else can be found by pasting its address. */
export type Listed = { address: string; symbol: string; name: string; tiers: [number, number][]; stock?: boolean; image?: string; decimals?: number }
export const LISTED: Listed[] = [
  { address: '0xAe3917FD6bF7cf6dD378cd4ba3110BeEd841959f', symbol: 'PEEK', name: 'Peek Test Coin', tiers: [[3000, 60]] },
  // Robinhood Stock Tokens from the testnet faucet, in pools Furtive opened at real mainnet prices.
  { address: '0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E', symbol: 'TSLA', name: 'Tesla', tiers: [[2900, 60]], stock: true, image: 'https://coin-images.coingecko.com/coins/images/102174112/large/0x322f0929c4625ed5bad873c95208d54e1c003b2d.png' },
  { address: '0x5884aD2f920c162CFBbACc88C9C51AA75eC09E02', symbol: 'AMZN', name: 'Amazon', tiers: [[2900, 60]], stock: true, image: 'https://coin-images.coingecko.com/coins/images/102174126/large/0x12f190a9f9d7d37a250758b26824b97ce941bf54.png' },
  { address: '0x1FBE1a0e43594b3455993B5dE5Fd0A7A266298d0', symbol: 'PLTR', name: 'Palantir', tiers: [[2900, 60]], stock: true, image: 'https://coin-images.coingecko.com/coins/images/102174117/large/0x894e1ec2d74ffe5aef8dc8a9e84686accb964f2a.png' },
  { address: '0x3b8262A63d25f0477c4DDE23F83cfe22Cb768C93', symbol: 'NFLX', name: 'Netflix', tiers: [[2800, 60]], stock: true, image: 'https://coin-images.coingecko.com/coins/images/102174165/large/0xe0444ef8bf4ed74f74fd73686e2ddf4c1c5591e8.png' },
  { address: '0x71178BAc73cBeb415514eB542a8995b82669778d', symbol: 'AMD', name: 'AMD', tiers: [[2900, 60]], stock: true, image: 'https://coin-images.coingecko.com/coins/images/102174114/large/0x86923f96303d656e4aa86d9d42d1e57ad2023fdc.png' },
]

/** Kept in the deposit wallet so it can always pay for its own deposit. */
export const GAS_RESERVE = 20_000_000_000_000n // 0.00002 ETH

// Compressed, and named by their contents so phones can keep them forever.
export const ZK = { wasm: '/zk/transact-5e39c4a14d.wasm.gz', zkey: '/zk/transact-5ac3145e81.zkey.gz' }
// The full SHA-256 of each file once unpacked. The prover refuses anything else, so a
// swapped file can never make proofs on this phone. The zkey's is the ceremony's own.
export const ZK_SHA256: Record<string, string> = {
  [ZK.wasm]: '5e39c4a14d433eccd28072b4efd728dba5492be795b9c2ed8cc4b298a8fe07f9',
  [ZK.zkey]: '5ac3145e815c84f5b581a39d93b993ca2f3f62517306c955dac32ab417c8d5e0',
}
export const explorerTx = (hash: string) => `${CHAIN.blockExplorers.default.url}/tx/${hash}`
