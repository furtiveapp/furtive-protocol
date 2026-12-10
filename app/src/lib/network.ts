// One switch for the whole of Furtive: the app and the Telegram chat change network together.
// The chat follows only if the account has a beta place; the bot checks that itself, keeps
// only "this chat is on mainnet", and never stores the beta id.
import type { Account } from '@sdk/wallet.mjs'
import { switchNetwork } from './config'
import { betaId } from './beta'
import { BOT } from './furtive'
import { initData } from './telegram'

export async function changeNetwork(to: 'testnet' | 'mainnet', account: Account | null) {
  // the app shows its loading screen from this moment until the reload, so nothing flashes
  window.dispatchEvent(new Event('furtive:switching'))
  const signed = initData()
  if (signed) {
    const body = JSON.stringify({ initData: signed, network: to, betaId: to === 'mainnet' && account ? await betaId(account) : undefined })
    // tell the chat, but never keep the person waiting on it
    await Promise.race([fetch(`${BOT}/network`, { method: 'POST', headers: { 'content-type': 'application/json' }, body, keepalive: true }).catch(() => {}), new Promise((r) => setTimeout(r, 1500))])
  }
  switchNetwork(to)
}
