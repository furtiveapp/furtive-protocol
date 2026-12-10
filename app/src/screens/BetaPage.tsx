// Mainnet beta: how to get in. Founding Holders burn a pinch of $FURTIVE from their holder
// wallet (no wallet connects to anything); everyone else enters an invite code.
import { useEffect, useState } from 'react'
import { motion } from 'motion/react'
import type { Account } from '@sdk/wallet.mjs'
import { Check, Screen, Spinner, TopBar, cn, spring } from '@/components/ui'
import { openLink, tap } from '@/lib/telegram'
import { betaBurn, betaCode, betaStatus, type BetaStatus } from '@/lib/beta'
import { IS_MAINNET, MAINNET_READY } from '@/lib/config'
import { changeNetwork } from '@/lib/network'
import { Qr } from '@/screens/Home'

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`
const CHAIN = 4663
// The burn as a payment request: any wallet that reads EIP-681 opens with the token, the
// amount and the dead address filled in. MetaMask takes the same request as a web link.
const burnUri = (s: { token: string; to: string; amountWei: string }) => `ethereum:${s.token}@${CHAIN}/transfer?address=${s.to}&uint256=${s.amountWei}`
const metamaskLink = (s: { token: string; to: string; amountWei: string }) => `https://metamask.app.link/send/${s.token}@${CHAIN}/transfer?address=${s.to}&uint256=${s.amountWei}`

export function BetaPage({ account, onBack }: { account: Account; onBack: () => void }) {
  const [st, setSt] = useState<BetaStatus | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let live = true
    const load = () => betaStatus(account).then((s) => live && setSt(s)).catch((e) => live && setErr(e.message))
    load()
    // while a burn is pending, check every 10 seconds; the relayer reads new burns each minute
    const id = setInterval(() => document.visibilityState === 'visible' && load(), 10_000)
    return () => {
      live = false
      clearInterval(id)
    }
  }, [account])

  const startBurn = async () => {
    tap('light')
    setBusy(true)
    setErr(null)
    try {
      setSt(await betaBurn(account))
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not reach Furtive')
    }
    setBusy(false)
  }

  return (
    <Screen>
      <TopBar onBack={onBack} />
      <section className="relative mx-2 overflow-hidden rounded-[34px] bg-ink px-5 pt-6 pb-6 text-paper">
        <div aria-hidden className="pointer-events-none absolute -top-28 -right-24 size-80 rounded-full bg-[radial-gradient(closest-side,rgba(224,169,74,.5),transparent)] blur-2xl" />
        <div className="relative flex items-center gap-2">
          <span className="flex items-center gap-1.5 rounded-full bg-paper/10 px-2.5 py-1 text-[11.5px] text-paper/80">
            <span className="size-1.5 rounded-full bg-[#E2B25E] shadow-[0_0_8px_#E2B25E]" />
            Robinhood Chain mainnet
          </span>
        </div>
        <h1 className="relative mt-5 text-[34px] leading-[1.05] font-medium tracking-[-0.04em]">Mainnet beta</h1>
        <p className="relative mt-2 text-[14.5px] leading-relaxed text-paper/65">Private trading on Robinhood Chain mainnet. Founding Holders get in first, then people with an invite code.</p>
        <button type="button" onClick={() => (tap('light'), openLink('https://furtive.app/beta'))} className="relative mt-4 text-[13.5px] font-medium text-[#F1D49B] underline decoration-[#F1D49B]/40 underline-offset-4">Who can join, and the rules</button>
      </section>

      <div className="px-5 pb-12">
        {!st && !err && (
          <div className="mt-10 grid place-items-center">
            <Spinner />
          </div>
        )}
        {err && !st && <p className="mt-8 px-1 text-center text-[14px] text-muted">{err}</p>}

        {st?.status === 'unlocked' && (
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="mt-8 flex flex-col items-center text-center">
            <span className="grid size-16 place-items-center rounded-full bg-[#3F8F5E]/12 text-[#3F8F5E]">
              <Check className="size-7" />
            </span>
            <h2 className="mt-4 text-[24px] font-medium tracking-[-0.03em]">You're in.</h2>
            <p className="mt-1.5 max-w-[280px] text-[14px] leading-relaxed text-muted">
              {st.via === 'burn' ? 'Your burn landed and your account is on the list. Keep 1M $FURTIVE at every Friday snapshot to keep your place.' : 'Your invite worked and your account is on the list.'}{' '}
              {IS_MAINNET ? 'You are on mainnet. Trade anything, privately.' : MAINNET_READY ? 'Mainnet is open for you.' : 'When the beta opens, it opens right here.'}
            </p>
            {MAINNET_READY && (
              <motion.button type="button" whileTap={{ scale: 0.97 }} transition={spring} onClick={() => (tap('medium'), changeNetwork(IS_MAINNET ? 'testnet' : 'mainnet', account))} className={cn('mt-6 flex h-[54px] w-full items-center justify-center rounded-full text-[16px] font-medium', IS_MAINNET ? 'bg-card text-ink shadow-[inset_0_0_0_1px_rgba(22,23,27,.1)]' : 'bg-ink text-paper')}>
                {IS_MAINNET ? 'Back to testnet' : 'Open mainnet'}
              </motion.button>
            )}
            {MAINNET_READY && !IS_MAINNET && <p className="mt-3 max-w-[290px] text-[12.5px] leading-relaxed text-muted-ink">Same 12 words, separate balances. Your testnet funds stay on testnet. During the beta, ETH goes in up to 0.05 at a time, and you can trade any token with a pool.</p>}
          </motion.div>
        )}

        {st?.status === 'lapsed' && (
          <div className="mt-8 px-1 text-center">
            <h2 className="text-[22px] font-medium tracking-[-0.03em]">Your place has lapsed</h2>
            <p className="mx-auto mt-1.5 max-w-[300px] text-[14px] leading-relaxed text-muted">Your holder wallet dropped off the Founding Holders list at a Friday snapshot, so the place it held has gone. An invite code still works.</p>
            <div className="mt-6 text-left"><CodeEntry account={account} onDone={setSt} /></div>
          </div>
        )}

        {st?.status === 'locked' && (
          <>
            <h2 className="mt-7 px-1 text-[13px] text-muted">Founding Holder</h2>
            <p className="mt-1.5 px-1 text-[14px] leading-relaxed text-muted-ink">For wallets on the Founding Holders list, holding 1M $FURTIVE or more at the Friday snapshot. Prove yours by burning a pinch of $FURTIVE from it. You never connect your wallet to anything.</p>
            <motion.button type="button" whileTap={{ scale: 0.97 }} transition={spring} disabled={busy} onClick={startBurn} className="mt-3 flex h-[54px] w-full items-center justify-center rounded-full bg-ink text-[16px] font-medium text-paper disabled:opacity-50">
              {busy ? <Spinner /> : 'Get my burn amount'}
            </motion.button>
            {err && <p className="mt-2 px-1 text-[13px] text-[#B7832F]">{err}</p>}
            <Divider />
            <CodeEntry account={account} onDone={setSt} />
          </>
        )}

        {st?.status === 'waiting' && (
          <>
            <div className="mt-6 rounded-[26px] bg-card p-5 shadow-[inset_0_0_0_1px_rgba(22,23,27,.08)]">
              <div className="text-[11.5px] font-medium tracking-[.14em] text-[#B7832F] uppercase">Burn to enter</div>
              <Copyable big label="Send exactly" value={st.amount} suffix="$FURTIVE" />
              <motion.button type="button" whileTap={{ scale: 0.97 }} transition={spring} onClick={() => (tap('medium'), openLink(metamaskLink(st)))} className="mt-4 flex h-[52px] w-full items-center justify-center rounded-full bg-ink text-[15.5px] font-medium text-paper">
                Open in MetaMask, filled in
              </motion.button>
              <div className="mt-4 flex items-center gap-4">
                <div className="size-[104px] flex-none overflow-hidden rounded-[14px] shadow-[inset_0_0_0_1px_rgba(22,23,27,.08)]">
                  <Qr text={burnUri(st)} label="Burn request QR code" />
                </div>
                <p className="text-[12.5px] leading-relaxed text-muted">Holder wallet on another device or app? Scan this with it. The token, the amount and the address come filled in.</p>
              </div>
              <Copyable label="To the dead address" value={st.to} display={short(st.to)} />
              <Copyable label="$FURTIVE contract" value={st.token} display={short(st.token)} />
              <ol className="mt-4 space-y-1.5 border-t border-ink/8 pt-4 text-[13px] leading-relaxed text-muted">
                <li>1. Tap the button or scan the code from the wallet that holds your $FURTIVE. Or copy the details above and send it yourself.</li>
                <li>2. Check it reads exactly this amount, then confirm. Your wallet may warn that it is a burn address: that is expected, it is only this pinch.</li>
                <li>3. Come back here. We unlock you within a minute or two of it landing.</li>
              </ol>
              <div className="mt-4 flex items-center gap-2 text-[13.5px] font-medium text-[#B7832F]">
                <motion.span animate={{ opacity: [1, 0.3, 1] }} transition={{ duration: 1.6, repeat: Infinity }} className="size-2 rounded-full bg-[#E2B25E]" />
                Waiting for your burn
              </div>
            </div>
            <p className="mt-3 px-2 text-center text-[12px] leading-relaxed text-muted-ink">The amount is yours alone for 48 hours. Only a wallet on the Founding Holders list can unlock this way; if yours is not on it, use an invite code instead. The burn shows on chain like any other; the link to this account stays private with Furtive.</p>
            <Divider />
            <CodeEntry account={account} onDone={setSt} />
          </>
        )}
      </div>
    </Screen>
  )
}

function Divider() {
  return (
    <div className="my-6 flex items-center gap-3 px-1 text-[12px] text-muted-ink">
      <span className="h-px flex-1 bg-ink/8" />
      or
      <span className="h-px flex-1 bg-ink/8" />
    </div>
  )
}

function Copyable({ label, value, display, suffix, big }: { label: string; value: string; display?: string; suffix?: string; big?: boolean }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
    } catch {}
    tap('medium')
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  return (
    <button type="button" onClick={copy} className={cn('flex w-full items-end justify-between text-left', big ? 'mt-3' : 'mt-3.5')}>
      <span>
        <span className="block text-[12.5px] text-muted">{label}</span>
        <span className={cn('block tabular', big ? 'mt-0.5 text-[32px] font-medium tracking-[-0.04em]' : 'mt-0.5 font-mono text-[14.5px]')}>
          {display ?? value}
          {suffix && <span className="ml-1.5 text-[15px] font-normal tracking-normal text-muted">{suffix}</span>}
        </span>
      </span>
      <span className="pb-1 text-[13.5px] font-medium">{copied ? 'Copied' : 'Copy'}</span>
    </button>
  )
}

function CodeEntry({ account, onDone }: { account: Account; onDone: (s: BetaStatus) => void }) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const ok = code.replace(/[^a-z0-9]/gi, '').length >= 6
  const go = async () => {
    if (!ok) return
    tap('light')
    setBusy(true)
    setErr(null)
    try {
      onDone(await betaCode(account, code))
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not reach Furtive')
    }
    setBusy(false)
  }
  return (
    <div>
      <h2 className="px-1 text-[13px] text-muted">Invite code</h2>
      <div className="mt-2 flex h-[54px] items-center gap-2 rounded-[18px] bg-card pr-2 pl-4 shadow-[inset_0_0_0_1px_rgba(22,23,27,.08)]">
        <input
          value={code}
          onChange={(e) => (setCode(e.target.value.toUpperCase()), setErr(null))}
          onKeyDown={(e) => e.key === 'Enter' && go()}
          placeholder="Enter your code"
          spellCheck={false}
          autoCapitalize="characters"
          className="min-w-0 flex-1 bg-transparent font-mono text-[16px] tracking-[.18em] outline-none placeholder:font-sans placeholder:text-[15px] placeholder:tracking-normal placeholder:text-muted-ink"
        />
        <motion.button type="button" whileTap={ok ? { scale: 0.94 } : undefined} onClick={go} disabled={!ok || busy} className="flex h-[40px] items-center rounded-full bg-ink px-4 text-[14px] font-medium text-paper disabled:opacity-30">
          {busy ? <Spinner /> : 'Enter'}
        </motion.button>
      </div>
      {err && <p className="mt-2 px-1 text-[13px] text-[#B7832F]">{err}</p>}
    </div>
  )
}
