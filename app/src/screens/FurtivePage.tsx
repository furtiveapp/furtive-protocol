// The $FURTIVE screen: the token, live, and what holding it does. One screen, no
// scrolling on most phones. Read-only: the token is on mainnet, the app on testnet.
import { useEffect, useState } from 'react'
import { motion } from 'motion/react'
import { Screen, Spinner, TopBar, cn, spring } from '@/components/ui'
import { openLink, tap } from '@/lib/telegram'
import { IS_MAINNET } from '@/lib/config'
import { CHART_URL, EXPLORER_URL, FURTIVE_CA, compactUsd, furtiveBalance, furtiveStats, holdsEnough, nextSnapshot, tinyUsd, type FurtiveStats } from '@/lib/furtive-token'

const icons = {
  pct: <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M19 5 5 19" /><circle cx="7" cy="7" r="2.5" /><circle cx="17" cy="17" r="2.5" /></svg>,
  fire: <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round"><path d="M12 3c1 4 5 6 5 11a5 5 0 0 1-10 0c0-2.5 1.5-4 2.5-5 .3 2 1.3 3 2.5 3-1-3 0-6 0-9Z" /></svg>,
  lock: <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><rect x="5" y="11" width="14" height="10" rx="2.5" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>,
}

export function FurtivePage({ onBack }: { onBack: () => void }) {
  const [s, setS] = useState<FurtiveStats | null>(null)
  useEffect(() => {
    furtiveStats().then(setS)
  }, [])
  const price = s?.price != null ? tinyUsd(s.price) : null

  return (
    <Screen>
      <TopBar onBack={onBack} />
      <section className="relative mx-2 overflow-hidden rounded-[34px] bg-ink px-5 pt-5 pb-5 text-paper">
        <div aria-hidden className="pointer-events-none absolute -top-28 -right-24 size-80 rounded-full bg-[radial-gradient(closest-side,rgba(224,169,74,.5),transparent)] blur-2xl" />
        <div aria-hidden className="pointer-events-none absolute -bottom-36 -left-24 size-80 rounded-full bg-[radial-gradient(closest-side,rgba(124,92,230,.35),transparent)] blur-2xl" />
        <div className="relative flex items-center gap-2.5">
          <img src="/token-logo.png" alt="" className="size-[34px] rounded-full" />
          <div>
            <div className="text-[16px] font-medium tracking-[-0.02em]">$FURTIVE</div>
            <div className="text-[12px] text-paper/55">Robinhood Chain</div>
          </div>
          <span className="ml-auto flex items-center gap-1.5 rounded-full bg-paper/10 px-2.5 py-1 text-[11.5px] text-paper/80">
            <span className="size-1.5 rounded-full bg-[#5DBB83]" />
            Live
          </span>
        </div>
        <div className="relative mt-6 text-[13.5px] text-paper/60">Price</div>
        <div className="relative mt-1 h-[48px] text-[46px] leading-none font-medium tracking-[-0.05em] tabular">
          {price === null ? (
            <span className="block h-[44px] w-[190px] animate-pulse rounded-2xl bg-paper/10" />
          ) : typeof price === 'string' ? (
            price
          ) : (
            <>
              {price.lead}
              <span className="align-[-4px] text-[24px] tracking-normal">{price.zeros}</span>
              {price.digits}
            </>
          )}
        </div>
        <div className="relative mt-6 grid grid-cols-3 border-t border-paper/12 pt-4">
          {[
            ['Market cap', s?.marketCap != null ? compactUsd(s.marketCap) : null],
            ['Burned', s?.burnedPct != null ? `${s.burnedPct.toFixed(2)}%` : null],
            ['Founding', s?.founding != null ? String(s.founding) : null],
          ].map(([k, v], i) => (
            <div key={k} className={cn(i > 0 && 'border-l border-paper/12 pl-3.5')}>
              <div className="text-[12px] text-paper/55">{k}</div>
              <div className="mt-1 h-6 text-[19px] font-medium tracking-[-0.02em] tabular">{s ? (v ?? '—') : <span className="block h-5 w-12 animate-pulse rounded-lg bg-paper/10" />}</div>
            </div>
          ))}
        </div>
      </section>

      <div className="px-5 pb-12">
        <h2 className="mt-7 px-1 text-[13px] text-muted">What holding does</h2>
        <ul className="mt-1">
          {[
            [icons.pct, 'Half off fees for a year', 'Hold 1M at every Friday snapshot', true],
            [icons.fire, 'Burned every week', 'Bought back and burned weekly', false],
            [icons.lock, 'Stake for lower fees', 'Pay less on every trade', true],
          ].map(([icon, t, sub, later]) => (
            <li key={t as string} className="flex items-center gap-3.5 px-1 py-2.5">
              <span className="grid size-10 shrink-0 place-items-center rounded-full bg-paper-2">{icon}</span>
              <span className="min-w-0 flex-1">
                <span className="block text-[15.5px]">{t}</span>
                <span className="block text-[12.5px] text-muted">{sub}</span>
              </span>
              {later && <span className="rounded-full bg-paper-2 px-2 py-0.5 text-[11px] text-muted">Mainnet</span>}
            </li>
          ))}
        </ul>

        <div className="mt-5 flex items-baseline justify-between px-1">
          <h2 className="text-[13px] text-muted">Founding Holders</h2>
          <span className="text-[12.5px] text-muted">Next snapshot {nextSnapshot()}</span>
        </div>
        <FoundingCheck qualifying={s?.qualifying ?? []} />

        <h2 className="mt-7 px-1 text-[13px] text-muted">Official contract</h2>
        <Contract />
        <div className="mt-1.5 flex gap-2.5">
          {[
            ['Chart', CHART_URL],
            ['Explorer', EXPLORER_URL],
          ].map(([l, u]) => (
            <motion.button key={l} type="button" whileTap={{ scale: 0.96 }} transition={spring} onClick={() => (tap('light'), openLink(u))} className="h-12 flex-1 rounded-full bg-paper-2 text-[15px] font-medium">
              {l}
            </motion.button>
          ))}
        </div>
        <p className="mt-4 px-2 text-center text-[12px] leading-relaxed text-muted-ink">{IS_MAINNET ? 'Buy $FURTIVE privately in Trade, like any other token.' : "This is testnet. $FURTIVE lives on mainnet: switch with /mainnet to trade it privately."}</p>
      </div>
    </Screen>
  )
}

function FoundingCheck({ qualifying }: { qualifying: string[] }) {
  const [addr, setAddr] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)
  const valid = /^0x[0-9a-fA-F]{40}$/.test(addr.trim())
  const check = async () => {
    if (!valid) return
    tap('light')
    setBusy(true)
    setResult(null)
    const a = addr.trim().toLowerCase()
    try {
      const held = await furtiveBalance(a)
      const inSnapshots = qualifying.includes(a)
      if (inSnapshots && holdsEnough(held)) setResult({ ok: true, text: 'On track. This wallet has qualified at every snapshot so far.' })
      else if (inSnapshots) setResult({ ok: false, text: 'Qualified so far, but holds under 1M now. Top up before Friday to stay in.' })
      else if (holdsEnough(held)) setResult({ ok: false, text: 'Holds enough now, but missed an earlier snapshot, so it does not qualify.' })
      else setResult({ ok: false, text: 'Not a Founding Holder. It needs 1M at every snapshot from the first.' })
    } catch {
      setResult({ ok: false, text: 'Could not check right now. Try again in a moment.' })
    }
    setBusy(false)
  }
  return (
    <div className="mt-2.5">
      <div className="flex h-[52px] items-center gap-2 rounded-[18px] bg-card pr-2 pl-4 shadow-[inset_0_0_0_1px_rgba(22,23,27,.08)]">
        <input
          value={addr}
          onChange={(e) => (setAddr(e.target.value), setResult(null))}
          onKeyDown={(e) => e.key === 'Enter' && check()}
          placeholder="Paste a wallet to check"
          spellCheck={false}
          autoCapitalize="off"
          className="min-w-0 flex-1 bg-transparent font-mono text-[14px] outline-none placeholder:font-sans placeholder:text-[15px] placeholder:text-muted-ink"
        />
        <motion.button type="button" whileTap={valid ? { scale: 0.94 } : undefined} onClick={check} disabled={!valid || busy} className="flex h-[38px] items-center rounded-full bg-ink px-4 text-[14px] font-medium text-paper disabled:opacity-30">
          {busy ? <Spinner /> : 'Check'}
        </motion.button>
      </div>
      {result && (
        <motion.p initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} className="mt-2.5 flex items-start gap-2 px-1 text-[13px] leading-relaxed text-muted">
          <span className={cn('mt-[7px] size-1.5 shrink-0 rounded-full', result.ok ? 'bg-[#3F8F5E]' : 'bg-[#B7832F]')} />
          {result.text}
        </motion.p>
      )}
    </div>
  )
}

function Contract() {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(FURTIVE_CA)
    } catch {}
    tap('medium')
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  return (
    <button type="button" onClick={copy} className="flex w-full items-center px-1 py-3 text-left">
      <span className="flex-1 font-mono text-[14px]">{`${FURTIVE_CA.slice(0, 6)}…${FURTIVE_CA.slice(-4)}`}</span>
      <span className="text-[13.5px] font-medium">{copied ? 'Copied' : 'Copy'}</span>
    </button>
  )
}
