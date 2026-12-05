// $FURTIVE, read live: price and market cap from DexScreener, the burned total from
// the chain (what the dead address holds), Founding Holders from furtive.app.
// The token lives on mainnet while the app runs on testnet, so this is read-only.

export const FURTIVE_CA = '0x61529dF7672D8aCaBb50cBb260978be4dD7C5c59'
export const CHART_URL = 'https://dexscreener.com/robinhood/0x5a60cc49522e950d8d61b508bacbaf61a4bee303ae993f807f0b0b1301276c75'
export const EXPLORER_URL = `https://robinhoodchain.blockscout.com/token/${FURTIVE_CA}`
const RPC = 'https://rpc.mainnet.chain.robinhood.com'
const DEAD = '000000000000000000000000000000000000dEaD'
const SUPPLY = 1_000_000_000
const MIN_FOUNDING = 1_000_000

export type FurtiveStats = { price: number | null; marketCap: number | null; burnedPct: number | null; founding: number | null; qualifying: string[] }

async function burned(): Promise<number | null> {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: FURTIVE_CA, data: '0x70a08231' + DEAD.padStart(64, '0') }, 'latest'] }),
  }).then((r) => r.json())
  const n = Number(BigInt(r.result) / 10n ** 18n)
  return n > 0 ? (n / SUPPLY) * 100 : null
}

async function market(): Promise<{ price: number; marketCap: number } | null> {
  const j = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${FURTIVE_CA}`).then((r) => r.json())
  const p = (j.pairs ?? []).sort((a: { liquidity?: { usd?: number } }, b: { liquidity?: { usd?: number } }) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0]
  return p ? { price: Number(p.priceUsd), marketCap: Number(p.marketCap ?? p.fdv) } : null
}

async function founding(): Promise<{ count: number; qualifying: string[] } | null> {
  const j = await fetch('https://furtive.app/founding/index.json').then((r) => r.json())
  return { count: j.qualifying.length, qualifying: j.qualifying.map((a: string) => a.toLowerCase()) }
}

let cache: { at: number; stats: FurtiveStats } | null = null

export async function furtiveStats(): Promise<FurtiveStats> {
  if (cache && Date.now() - cache.at < 60_000) return cache.stats
  const [b, m, f] = await Promise.allSettled([burned(), market(), founding()])
  const stats: FurtiveStats = {
    burnedPct: b.status === 'fulfilled' ? b.value : null,
    price: m.status === 'fulfilled' && m.value ? m.value.price : null,
    marketCap: m.status === 'fulfilled' && m.value ? m.value.marketCap : null,
    founding: f.status === 'fulfilled' && f.value ? f.value.count : null,
    qualifying: f.status === 'fulfilled' && f.value ? f.value.qualifying : [],
  }
  cache = { at: Date.now(), stats }
  return stats
}

/** What a wallet holds right now, in whole tokens. */
export async function furtiveBalance(address: string): Promise<number> {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: FURTIVE_CA, data: '0x70a08231' + address.slice(2).toLowerCase().padStart(64, '0') }, 'latest'] }),
  }).then((r) => r.json())
  return Number(BigInt(r.result) / 10n ** 18n)
}

export const holdsEnough = (n: number) => n >= MIN_FOUNDING

/** The next Friday snapshot (today, if it is Friday). */
export function nextSnapshot(now = new Date()) {
  const d = new Date(now)
  d.setDate(d.getDate() + ((5 - d.getDay() + 7) % 7))
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
}

/** $0.00001122 reads as $0.0₄1122: the zeros counted, the digits that matter kept. */
export function tinyUsd(n: number): { lead: string; zeros: number; digits: string } | string {
  if (n >= 0.01) return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 })
  const s = n.toFixed(20).split('.')[1]
  const zeros = s.match(/^0*/)![0].length
  return { lead: '$0.0', zeros, digits: s.slice(zeros, zeros + 4) }
}

export const compactUsd = (n: number) => '$' + n.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 })
