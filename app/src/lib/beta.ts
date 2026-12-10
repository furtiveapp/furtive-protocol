// The mainnet beta gate (relayer/src/beta.js): burn-to-enter for Founding Holders,
// invite codes for everyone else. Nobody connects a wallet.
//
// The beta id is a hash of a fixed label and this account's secret key. It is stable
// across devices that share the 12 words, and tells the relayer nothing about the
// account's notes or deposit address.
import type { Account } from '@sdk/wallet.mjs'
import { createNote } from '@sdk/core.mjs'
import { sealNote } from '@sdk/wallet.mjs'
import { BETA_URL as RELAYER_URL, RELAYER_URL as MAINNET_RELAYER, ETH, IS_MAINNET, storeKey } from './config'
import { ownTrades } from './furtive'

export type BetaStatus =
  | { status: 'locked' }
  | { status: 'unlocked'; via: 'burn' | 'code' }
  | { status: 'lapsed'; via: 'burn' }
  | { status: 'waiting'; amount: string; amountWei: string; token: string; to: string; expires: number }

export async function betaId(account: Account): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`furtive-beta-v1:${account.sk.toString(16)}`))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function call(path: string, body?: object): Promise<BetaStatus> {
  const r = await fetch(`${RELAYER_URL}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined)
  const j = await r.json().catch(() => ({ error: 'Could not reach Furtive' }))
  if (!r.ok || j.error) throw new Error(j.error || 'Could not reach Furtive')
  return j
}

export const betaStatus = async (a: Account) => call(`/beta?id=${await betaId(a)}`)
export const betaBurn = async (a: Account) => call('/beta/burn', { id: await betaId(a) })
export const betaCode = async (a: Account, code: string) => call('/beta/code', { id: await betaId(a), code })

/**
 * Founding Holder rebate: half the fee on this account's mainnet trades, paid back once a
 * week as a private note, from the mainnet relayer. The app shows which trades were made
 * for its own account key, asks what they are worth, makes a note for exactly that and
 * seals it for itself; the relayer pays it in. The place is locked to this account.
 * Runs quietly in the background; returns what was paid, or null when nothing was due.
 */
export async function claimRebate(account: Account): Promise<{ amount: bigint; trades: number } | null> {
  if (!IS_MAINNET) return null
  const key = storeKey('furtive.rebate.next')
  try {
    if (Date.now() < Number(localStorage.getItem(key) || 0)) return null
  } catch {}
  const id = await betaId(account)
  const status = await betaStatus(account).catch(() => null)
  if (!status || status.status !== 'unlocked' || status.via !== 'burn') return null
  const claims = (await ownTrades(account)).slice(-200).map((t) => ({ tx: t.tx, blinding: t.blinding.toString() }))
  const pk = account.pk.toString()
  if (!claims.length) return null
  const post = async (path: string, body: object) => {
    const r = await fetch(`${MAINNET_RELAYER}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const j = await r.json().catch(() => ({}))
    if (!r.ok || j.error) throw new Error(j.error || 'Could not reach Furtive')
    return j
  }
  const q = await post('/rebate/quote', { id, pk, claims })
  const later = (ms: number) => {
    try {
      localStorage.setItem(key, String(ms))
    } catch {}
  }
  if (q.next) return later(q.next), null
  if (BigInt(q.amount) === 0n) return later(Date.now() + 86_400_000), null
  const note = await createNote({ pk: account.pk, asset: ETH, amount: BigInt(q.amount) })
  const paid = await post('/rebate/claim', { id, pk, claims, amount: q.amount, npk: note.npk.toString(), sealed: await sealNote(account.viewKey, note) })
  later(Date.now() + 6 * 86_400_000)
  return { amount: BigInt(paid.amount), trades: paid.trades }
}
