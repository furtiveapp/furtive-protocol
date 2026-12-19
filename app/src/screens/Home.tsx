import { Component, lazy, Suspense, useCallback, useRef, useEffect, useMemo, useState, type ReactNode } from 'react'
import { furtiveStats, type FurtiveStats } from '@/lib/furtive-token'
import { AnimatePresence, motion } from 'motion/react'
import qrcode from 'qrcode-generator'
import { formatEther } from 'viem'
import type { Account } from '@sdk/wallet.mjs'
import { Action, Button, Check, Icon, Peeker, Screen, Sheet, Spinner, Ticker, ease, spring, cn } from '@/components/ui'
import { CHAIN, GAS_RESERVE, IS_MAINNET, LISTED, PREVIOUS_VAULT, RELAYER_URL, USDG, explorerTx } from '@/lib/config'
import { betaStatus } from '@/lib/beta'
import { depositAddressFor, verifyEthCredit, moveEthDelivery, addFunds, addTokenFunds, USDGMoveError, arrivedTokens, rememberToken, depositable, type Arrived, leftInPreviousVault, ethUsd, friendly, loadActivity, logActivity, sendOut, type Activity, type Stage, type Wallet } from '@/lib/furtive'
import { eth, parseAmount, short } from '@/lib/format'
import { privacyCheck } from '@/lib/privacy'
import { notify, openLink, pasteText, tap, telegramBack } from '@/lib/telegram'
import { checkToken, findToken, units, type Check as TokenCheck, type Token } from '@/lib/market'
import { ActivityBadge, activitySign, activityTitle, activityTone } from './Tabs'
import { Avatar, TradeSheet } from './Trade'

const fmtEth = (n: number) => (n === 0 ? '0' : n.toLocaleString('en-US', { maximumFractionDigits: 6 }))
const fmtUsd = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
const toEth = (wei: bigint) => Number(wei) / 1e18

type SheetName = 'add' | 'send' | 'settings' | 'trade' | null

export function Home({
  account,
  phrase,
  wallet,
  loading,
  error,
  onRefresh,
  onSignOut,
  onSeeAll,
  onOrder,
  onFurtive,
  onBeta,
}: {
  account: Account
  phrase: string
  wallet: Wallet | null
  loading: boolean
  error: string | null
  onRefresh: () => void
  onSignOut: () => void
  onSeeAll: () => void
  onOrder?: (t: Token) => void
  onFurtive?: () => void
  onBeta?: () => void
}) {
  const [sheet, setSheet] = useState<SheetName>(null)
  const [price, setPrice] = useState<number | null>(null)
  const [activity, setActivity] = useState<Activity[]>(() => loadActivity(account))
  const [tradeStart, setTradeStart] = useState<{ token: Token; side: 'buy' | 'sell' } | undefined>()
  const [tradeLocked, setTradeLocked] = useState(false)
  const [holdings, setHoldings] = useState<{ token: Token; amount: bigint; check: TokenCheck | null }[]>([])
  const [leftBehind, setLeftBehind] = useState(false)
  useEffect(() => {
    leftInPreviousVault(account).then((m) => setLeftBehind(!!m), () => {})
  }, [account])

  // Every token held privately, with its details, re-checked on this phone each
  // time (the watcher). Nothing about what you hold is sent to any Furtive server.
  const heldKey = wallet ? [...wallet.balance.entries()].filter(([a]) => a !== 0n).map(([a, v]) => `${a}:${v}`).join(',') : ''
  useEffect(() => {
    if (!wallet) return
    let live = true
    const entries = [...wallet.balance.entries()].filter(([a, v]) => a !== 0n && v > 0n)
    type Held = { token: Token; amount: bigint; check: TokenCheck | null }
    // rows appear as soon as each token is known; its safety check fills in after,
    // keeping the last check meanwhile, so nothing pops in late or blinks
    Promise.all(
      entries.map(async ([a, amount]) => {
        const token = await findToken('0x' + a.toString(16).padStart(40, '0'))
        return token ? { token, amount, check: null } : null
      }),
    ).then((l) => {
      if (!live) return
      const rows = l.filter(Boolean) as Held[]
      setHoldings((prev) => rows.map((r) => ({ ...r, check: prev.find((p) => p.token.address === r.token.address)?.check ?? null })))
      Promise.all(rows.map((r) => checkToken(r.token).catch(() => null))).then((checks) => live && setHoldings(rows.map((r, i) => ({ ...r, check: checks[i] }))))
    })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [heldKey])
  const warnings = holdings.filter((h) => h.check && h.check.verdict !== 'normal')
  const balance = wallet?.balance.get(0n) ?? 0n
  const waiting = wallet && wallet.depositBalance > GAS_RESERVE ? wallet.depositBalance - GAS_RESERVE : 0n
  const empty = wallet !== null && balance === 0n && waiting === 0n && activity.length === 0 && wallet.balance.size === 0

  useEffect(() => {
    ethUsd().then(setPrice)
    const id = setInterval(() => ethUsd().then(setPrice), 60_000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => telegramBack(sheet ? () => setSheet(null) : null), [sheet])

  const close = useCallback(() => {
    setSheet(null)
    setActivity(loadActivity(account))
    onRefresh()
  }, [account, onRefresh])

  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem('furtive.hidden') === '1'
    } catch {
      return false
    }
  })
  const toggleHidden = () => {
    tap('medium')
    setHidden((h) => {
      try {
        localStorage.setItem('furtive.hidden', h ? '0' : '1')
      } catch {}
      return !h
    })
  }
  const mask = (s: string) => (hidden ? '••••' : s)

  const balanceText = fmtEth(toEth(balance))
  const size = balanceText.length > 9 ? 'text-[42px]' : balanceText.length > 7 ? 'text-[48px]' : 'text-[56px]'

  return (
    <Screen>
      {/* The stage: balance on ink, the Peeker rising from its bottom edge. */}
      <section className="relative mx-2 mt-2 overflow-hidden rounded-[34px] bg-ink px-5 pt-4 pb-0 text-paper">
        {/* Colour that drifts slowly behind the balance: gold, violet and teal on ink. */}
        <motion.div aria-hidden className="pointer-events-none absolute -top-28 -right-20 size-80 rounded-full bg-[radial-gradient(closest-side,rgba(224,169,74,.55),transparent)] blur-2xl" animate={{ x: [0, -24, 0], y: [0, 18, 0] }} transition={{ duration: 14, repeat: Infinity, ease: 'easeInOut' }} />
        <motion.div aria-hidden className="pointer-events-none absolute -bottom-24 -left-24 size-80 rounded-full bg-[radial-gradient(closest-side,rgba(124,92,230,.5),transparent)] blur-2xl" animate={{ x: [0, 30, 0], y: [0, -14, 0] }} transition={{ duration: 17, repeat: Infinity, ease: 'easeInOut' }} />
        <motion.div aria-hidden className="pointer-events-none absolute top-16 left-1/3 size-56 rounded-full bg-[radial-gradient(closest-side,rgba(46,170,150,.32),transparent)] blur-2xl" animate={{ x: [0, 20, -10, 0], y: [0, 10, -6, 0] }} transition={{ duration: 20, repeat: Infinity, ease: 'easeInOut' }} />
        <div aria-hidden className="pointer-events-none absolute inset-0 rounded-[34px] shadow-[inset_0_1px_0_rgba(255,255,255,.08)]" />
        <header className="relative flex h-10 items-center justify-between">
          <span className="text-[17px] font-medium tracking-[-0.03em]">furtive</span>
          <button type="button" onClick={() => onBeta && (tap('light'), onBeta())} aria-label={IS_MAINNET ? 'On mainnet. Change network' : 'On testnet. Change network'} className={cn('flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] backdrop-blur', IS_MAINNET ? 'bg-[#E2B25E]/18 text-[#F1D49B]' : 'bg-paper/10 text-paper/80')}>
            <motion.span className={cn('size-1.5 rounded-full', IS_MAINNET ? 'bg-[#E2B25E] shadow-[0_0_8px_#E2B25E]' : 'bg-[#5DBB83]')} animate={{ opacity: loading ? [1, 0.3, 1] : 1 }} transition={{ duration: 1, repeat: loading ? Infinity : 0 }} />
            {IS_MAINNET ? 'Mainnet' : 'Testnet'}
          </button>
        </header>

        <button type="button" onClick={toggleHidden} className="relative mt-7 block w-full text-left" aria-label={hidden ? 'Show balance' : 'Hide balance'}>
          <span className="flex items-center gap-2 text-[13.5px] text-paper/70">
            <svg viewBox="0 0 24 24" className="size-[14px]" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>
            Private balance
            <span className="rounded-full bg-paper/10 px-2 py-0.5 text-[11px] text-paper/70">{hidden ? 'Tap to show' : 'Tap to hide'}</span>
          </span>
          <span className="mt-2 flex h-[58px] items-baseline gap-2">
            {wallet ? (
              <AnimatePresence mode="wait" initial={false}>
                <motion.span key={hidden ? 'h' : 'v'} initial={{ opacity: 0, filter: 'blur(8px)' }} animate={{ opacity: 1, filter: 'blur(0px)' }} exit={{ opacity: 0, filter: 'blur(8px)' }} transition={{ duration: 0.3 }} className="flex items-baseline gap-2">
                  <span className={cn(size, 'leading-none font-medium tracking-[-0.05em]')}>{hidden ? '••••••' : <Ticker value={toEth(balance)} format={fmtEth} />}</span>
                  <span className="text-[18px] text-paper/60">ETH</span>
                </motion.span>
              </AnimatePresence>
            ) : (
              <span className="mt-2 h-[44px] w-[170px] animate-pulse rounded-2xl bg-paper/10" />
            )}
          </span>
          <span className="mt-1.5 block h-5 text-[15px] text-paper/60 tabular">{wallet && price !== null ? mask(`≈ ${fmtUsd(toEth(balance) * price)}`) : ''}</span>
        </button>

        <div className="relative mt-6 flex items-end justify-between">
          <div className="flex gap-5 pb-6">
            {[
              ['Add', Icon.plus, () => setSheet('add'), false],
              ['Trade', Icon.trade, () => (setTradeStart(undefined), setSheet('trade')), !wallet],
              ['Send', Icon.send, () => setSheet('send'), !wallet || balance === 0n],
            ].map(([label, icon, go, off]) => (
              <motion.button
                key={label as string}
                type="button"
                disabled={off as boolean}
                whileTap={{ scale: 0.9 }}
                transition={spring}
                onClick={() => (tap('light'), (go as () => void)())}
                className="flex flex-col items-center gap-1.5 disabled:opacity-30"
              >
                <span className="grid size-[54px] place-items-center rounded-full bg-paper text-ink">{icon as ReactNode}</span>
                <span className="text-[12.5px] font-medium">{label as string}</span>
              </motion.button>
            ))}
          </div>
          <motion.div initial={{ y: 60 }} animate={{ y: 0 }} transition={{ type: 'spring', stiffness: 140, damping: 16, delay: 0.2 }} className="-mr-1 w-[118px] text-paper">
            <Peeker eye="var(--color-ink)" mood={hidden ? 'closed' : loading && !wallet ? 'busy' : undefined} />
          </motion.div>
        </div>
      </section>

      {/* Below the stage: open, no boxes. */}
      <div className="flex-1 px-5 pt-7 pb-32">
        {leftBehind && PREVIOUS_VAULT && (
          <motion.button
            type="button"
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            whileTap={{ scale: 0.98 }}
            onClick={() => (tap('light'), PREVIOUS_VAULT && openLink(PREVIOUS_VAULT.rescue))}
            className="mb-6 flex w-full items-start gap-3 border-l-2 border-ink pl-3 text-left"
          >
            <span className="flex-1">
              <span className="block text-[15px] font-medium">You have funds in the previous vault</span>
              <span className="mt-0.5 block text-[13.5px] leading-snug text-muted">Furtive moved to a new vault when the ceremony key went live. Tap to take them out with your 12 words, then add them here again.</span>
            </span>
          </motion.button>
        )}
        {empty ? (
          <GetStarted onAdd={() => setSheet('add')} />
        ) : (
          <>
            {warnings.map((w) => (
              <motion.button
                key={w.token.address}
                type="button"
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0 }}
                whileTap={{ scale: 0.98 }}
                onClick={() => (tap('light'), setTradeStart({ token: w.token, side: 'sell' }), setSheet('trade'))}
                className="mb-6 flex w-full items-start gap-3 border-l-2 border-[#C98A2B] pl-3 text-left"
              >
                <span className="flex-1">
                  <span className="block text-[15px] font-medium">Heads up on {w.token.symbol}</span>
                  <span className="mt-0.5 block text-[13.5px] leading-snug text-muted">{w.check?.findings.filter((f) => !f.ok).map((f) => f.label).join(', ')}. Tap to review or sell.</span>
                </span>
              </motion.button>
            ))}

            {waiting > 0n && (
              <motion.button type="button" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} whileTap={{ scale: 0.98 }} onClick={() => (tap('light'), setSheet('add'))} className="mb-6 flex w-full items-center gap-3 text-left">
                <motion.span className="size-2.5 rounded-full bg-ink" animate={{ opacity: [1, 0.25, 1] }} transition={{ duration: 1.6, repeat: Infinity }} />
                <span className="flex-1">
                  <span className="block text-[15px]">{mask(eth(waiting))} ETH arrived</span>
                  <span className="block text-[13px] text-muted">Tap to move it into your private balance</span>
                </span>
                {Icon.chevron}
              </motion.button>
            )}

            <h2 className="px-1 text-[13px] text-muted">Holdings</h2>
            <ul className="mt-1.5 space-y-0.5">
              <li>
                <Row
                  icon={<span className="grid size-10 place-items-center rounded-full bg-[linear-gradient(140deg,#7B8CF0,#4A5BD8)] text-white shadow-[inset_0_1px_0_rgba(255,255,255,.25)]">{Icon.eth}</span>}
                  title="Ether"
                  sub="Private"
                  right={
                    <span className="text-right">
                      <span className="block text-[16px] tabular">{mask(eth(balance))}</span>
                      {price !== null && <span className="block text-[12.5px] text-muted tabular">{mask(fmtUsd(toEth(balance) * price))}</span>}
                    </span>
                  }
                />
              </li>
              {holdings.map((h) => (
                <li key={h.token.address}>
                  <motion.button type="button" whileTap={{ scale: 0.98 }} onClick={() => (tap('light'), setTradeStart({ token: h.token, side: 'sell' }), setSheet('trade'))} className="w-full text-left">
                    <Row icon={<Avatar symbol={h.token.symbol} size={40} image={h.token.image} stock={h.token.stock} />} title={h.token.symbol} sub={h.token.name} right={<span className="text-[16px] tabular">{mask(units(h.amount, h.token.decimals))}</span>} />
                  </motion.button>
                </li>
              ))}
            </ul>

            <div className="mt-8 flex items-center justify-between">
              <h2 className="px-1 text-[13px] text-muted">Recent</h2>
              {activity.length > 3 && (
                <button type="button" onClick={() => (tap('light'), onSeeAll())} className="text-[13.5px] font-medium">
                  See all
                </button>
              )}
            </div>
            {activity.length === 0 ? (
              <p className="mt-3 text-[14px] text-muted-ink">What you do on this phone shows up here.</p>
            ) : (
              <ul className="mt-1.5 space-y-0.5">
                {activity.slice(0, 3).map((a, i) => (
                  <motion.li key={a.hash} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.04, duration: 0.4, ease }}>
                    <button type="button" onClick={() => openLink(explorerTx(a.hash))} className="w-full text-left">
                      <Row
                        icon={<ActivityBadge a={a} />}
                        title={activityTitle(a)}
                        sub={when(a.at)}
                        right={<span className={cn('text-[15px] tabular', activityTone(a))}>{activitySign(a)}{mask(a.amount)} {a.symbol ?? 'ETH'}</span>}
                      />
                    </button>
                  </motion.li>
                ))}
              </ul>
            )}
          </>
        )}
        {error && <p className="mt-5 text-[13.5px] text-muted">{friendly(error)}</p>}
        {onBeta && <BetaRow onOpen={onBeta} />}
        {onFurtive && <FurtiveRow onOpen={onFurtive} />}
      </div>

      <Sheet open={sheet === 'trade'} onClose={close} locked={tradeLocked}>
        {wallet && <TradeSheet key={tradeStart?.token.address ?? 'pick'} account={account} wallet={wallet} start={tradeStart} onLock={setTradeLocked} onDone={close} onRefresh={onRefresh} onOrder={onOrder && ((t) => (close(), onOrder(t)))} />}
      </Sheet>
      <Sheet open={sheet === 'add'} onClose={close}>
        {wallet && <AddSheet account={account} wallet={wallet} onDone={close} />}
      </Sheet>
      <SendSheetHost open={sheet === 'send'} account={account} wallet={wallet} price={price} onClose={close} />
    </Screen>
  )
}

/** The way to $FURTIVE from Home: one quiet row, like Holdings and Recent. */
function BetaRow({ onOpen }: { onOpen: () => void }) {
  return (
    <motion.button type="button" whileTap={{ scale: 0.98 }} onClick={() => (tap('light'), onOpen())} className="mt-6 w-full text-left">
      <Row icon={<span className="grid size-10 place-items-center rounded-full bg-ink"><span className="size-2 rounded-full bg-[#E2B25E] shadow-[0_0_8px_#E2B25E]" /></span>} title={IS_MAINNET ? 'You are on mainnet' : 'Mainnet beta'} sub={IS_MAINNET ? 'Live on mainnet. Tap to switch back to testnet' : 'Founding Holders first. Get your place'} right={<span className="text-muted-ink">{Icon.chevron}</span>} />
    </motion.button>
  )
}

function FurtiveRow({ onOpen }: { onOpen: () => void }) {
  const [st, setSt] = useState<FurtiveStats | null>(null)
  useEffect(() => {
    furtiveStats().then(setSt).catch(() => {})
  }, [])
  const sub = [st?.burnedPct != null && `${st.burnedPct.toFixed(2)}% burned`, st?.founding != null && `${st.founding} Founding Holders`].filter(Boolean).join(' · ') || 'The token of Furtive'
  return (
    <motion.button type="button" whileTap={{ scale: 0.98 }} onClick={() => (tap('light'), onOpen())} className="mt-6 w-full text-left">
      <Row icon={<img src="/token-logo.png" alt="" className="size-10 rounded-full" />} title="$FURTIVE" sub={sub} right={<span className="text-muted-ink">{Icon.chevron}</span>} />
    </motion.button>
  )
}

function Row({ icon, title, sub, right }: { icon: ReactNode; title: string; sub: string; right: ReactNode }) {
  return (
    <div className="flex items-center gap-3.5 rounded-[18px] px-1 py-2.5">
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15.5px]">{title}</span>
        <span className="block text-[13px] text-muted">{sub}</span>
      </span>
      {right}
    </div>
  )
}

function when(at: number) {
  const s = (Date.now() - at) / 1000
  if (s < 60) return 'Just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

function GetStarted({ onAdd }: { onAdd: () => void }) {
  const steps = IS_MAINNET
    ? [
        ['Add ETH or any token', 'Sent to your Furtive address on Robinhood Chain'],
        ['It moves in privately', 'Nobody on the chain can tell it is yours'],
        ['Trade anything', 'Any token, and nobody can tell it was you'],
      ]
    : [
        ['Get free test ETH', 'One tap in Add funds'],
        ['It moves in privately', 'Nobody on the chain can tell it is yours'],
        ['Trade anything', 'Any token, and nobody can tell it was you'],
      ]
  return (
    <div>
      <h2 className="text-[20px] tracking-[-0.02em]">Get started</h2>
      <ol className="mt-4 space-y-3.5">
        {steps.map(([t, d], i) => (
          <motion.li key={t} initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 0.1 + i * 0.08, duration: 0.5, ease }} className="grid grid-cols-[24px_1fr] gap-3">
            <span className="mt-0.5 grid size-6 place-items-center rounded-full bg-ink text-[12px] font-medium text-paper tabular">{i + 1}</span>
            <span>
              <span className="block text-[15px] leading-tight">{t}</span>
              <span className="mt-0.5 block text-[13px] text-muted">{d}</span>
            </span>
          </motion.li>
        ))}
      </ol>
      <Button className="mt-6" onClick={onAdd}>Add funds</Button>
      {IS_MAINNET && <p className="mt-2.5 text-center text-[12px] text-muted-ink">During the beta, ETH goes in up to 0.05 at a time.</p>}
    </div>
  )
}

export function Qr({ text, label = 'Deposit address QR code' }: { text: string; label?: string }) {
  const { d, n } = useMemo(() => {
    const q = qrcode(0, 'M')
    q.addData(text)
    q.make()
    const n = q.getModuleCount()
    let d = ''
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`
    return { d, n }
  }, [text])
  return (
    <svg viewBox={`-2 -2 ${n + 4} ${n + 4}`} className="block size-full" shapeRendering="crispEdges" role="img" aria-label={label}>
      <rect x="-2" y="-2" width={n + 4} height={n + 4} fill="var(--color-card)" />
      <path d={d} fill="var(--color-ink)" />
    </svg>
  )
}

const FromAnotherChain = lazy(() => import('@/flow/FromAnotherChain'))
// PrivyProvider throws on a malformed app ID. Keep native Add funds available.
const flowEnabled = IS_MAINNET && CHAIN.id === 4663 &&
  (import.meta.env.VITE_FLOW_PRIVY_APP_ID?.trim().length === 25 || import.meta.env.VITE_FLOW_PREVIEW === '1')

// A failed import or wallet provider must leave the direct route accessible.
class FlowBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    return this.state.failed
      ? <p role="alert">Spice Flow is unavailable. Reload to check your funding activity before sending more.</p>
      : this.props.children
  }
}

export function AddSheet({ account, wallet, onDone }: { account: Account; wallet: Wallet; onDone: () => void }) {
  const [crossChain, setCrossChain] = useState(false)
  const [eligible, setEligible] = useState<Account>()
  useEffect(() => {
    if (!flowEnabled) return
    let active = true
    betaStatus(account).then((s) => {
      if (active && s.status === 'unlocked') setEligible(account)
    }).catch(() => {})
    return () => { active = false }
  }, [account])
  const recipient = useMemo(() => depositAddressFor(account), [account])
  const currentWallet = recipient === wallet.depositAddress
  const canFund = eligible === account && flowEnabled && currentWallet
  const [copied, setCopied] = useState(false)
  const [arrival, setArrival] = useState<{
    recipient: string; balance: bigint; amount: bigint; kind: 'flow' | 'direct' | 'unknown'
  }>()
  const [retry, setRetry] = useState(0)
  const [flowBusy, setFlowBusy] = useState(false)
  const [tokenBusy, setTokenBusy] = useState(false)
  const [scanningTokens, setScanningTokens] = useState(false)
  const direct = !(canFund && crossChain)
  const checked = direct && arrival?.recipient === recipient && arrival.balance === wallet.depositBalance ? arrival : null
  const amount = checked?.amount
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const [moved, setMoved] = useState<{ amount: bigint; fee?: bigint } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const arrived = wallet.depositBalance > GAS_RESERVE ? wallet.depositBalance - GAS_RESERVE : 0n
  // Free test ETH for a first trade, so nobody has to leave for the faucet.
  // 'faucet' means the free top-up isn't available, so only the faucet link shows.
  const [drip, setDrip] = useState<'idle' | 'asking' | 'sent' | 'faucet'>('idle')
  const [dripError, setDripError] = useState<string | null>(null)
  const askDrip = async () => {
    tap('medium')
    setDrip('asking')
    setDripError(null)
    try {
      const r = await fetch(`${RELAYER_URL}/drip`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: wallet.depositAddress }) })
      const j = await r.json().catch(() => ({}))
      if (r.ok) return setDrip('sent')
      setDripError(j.error || 'Free test ETH is not available right now. Use the faucet below.')
      setDrip(j.reason === 'claimed' || j.reason === 'funded' ? 'faucet' : 'idle')
    } catch {
      setDripError('Free test ETH is not available right now. Use the faucet below.')
      setDrip('idle')
    }
  }

  // The ordinary ETH and token watchers also use the deposit account nonce.
  // Keep them out of the way of an interrupted or in-flight Flow deposit.
  useEffect(() => {
    setArrival(undefined)
    if (!currentWallet || !direct) return
    const controller = new AbortController()
    const balance = wallet.depositBalance
    async function check() {
      const kind = flowEnabled && balance > GAS_RESERVE
        ? await (await import('@/flow/recovery')).classifyArrival(recipient, balance, paid => verifyEthCredit(account, paid), controller.signal) : 'direct'
      const amount = kind === 'flow' || balance <= GAS_RESERVE ? 0n : await depositable(balance)
      if (!controller.signal.aborted) setArrival({ recipient, balance, amount, kind })
    }
    check().catch(() => {
      if (!controller.signal.aborted) setArrival({ recipient, balance, amount: 0n, kind: 'unknown' })
    })
    return () => controller.abort()
  }, [wallet.depositBalance, currentWallet, recipient, direct, retry, account])

  const auto = useRef(false)
  useEffect(() => {
    if (currentWallet && checked?.kind === 'direct' && amount && amount > 0n && !auto.current && !tokenBusy && !flowBusy) {
      auto.current = true
      void move()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checked, amount, currentWallet, tokenBusy, flowBusy])

  // ETH and tokens share a signer. Let the token watcher finish after the
  // direct ETH receipt instead of closing the sheet while it is still busy.
  useEffect(() => {
    if (!done || !checked || tokenBusy || scanningTokens) return
    const id = setTimeout(onDone, 3200)
    return () => clearTimeout(id)
  }, [done, checked, tokenBusy, scanningTokens, onDone])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(wallet.depositAddress)
    } catch {}
    tap('medium')
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  const move = async () => {
    if (!amount || busy || tokenBusy || flowBusy) return
    setBusy(true)
    setError(null)
    try {
      const { hash, fee } = await addFunds(account, amount)
      setMoved({ amount, fee })
      logActivity(account, { kind: 'add', amount: eth(amount), hash, at: Date.now() })
      notify('success')
      setDone(true)
    } catch (e) {
      notify('error')
      setError(friendly(e))
      setBusy(false)
    }
  }

  if (!currentWallet) return <p role="status">Checking your deposit address…</p>
  if (done) {
    return (
      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="flex flex-col items-center py-12 text-center">
        <motion.div initial={{ y: 30, opacity: 0 }} animate={{ y: 0, opacity: 1 }} transition={{ type: 'spring', stiffness: 260, damping: 14 }} className="w-[100px]">
          <Peeker mood="happy" />
        </motion.div>
        <p className="mt-5 text-[22px] tracking-[-0.03em]">
          In the pool, <span className="serif">out of sight.</span>
        </p>
        {moved && (
          <p className="mt-2 text-[14px] text-muted">
            {formatEther(moved.amount)} ETH is now private.{moved.fee !== undefined && <> The network fee was {formatEther(moved.fee)} ETH.</>}
          </p>
        )}
        {flowEnabled && <TokenArrivals key={recipient} account={account} wallet={wallet}
          onBusy={setTokenBusy} onFinalScan={setScanningTokens} paused={checked?.kind !== 'direct'} />}
      </motion.div>
    )
  }

  return (
    <div className="pb-2">
      <h2 className="text-[24px] tracking-[-0.03em]">Add funds</h2>
      {canFund && (
        <div role="group" aria-label="Funding route" className="my-4 flex rounded-full bg-paper-2 p-1">
          {['Robinhood Chain', 'From another chain'].map((label, index) => (
            <button key={label} type="button" disabled={busy || flowBusy || tokenBusy} aria-pressed={crossChain === !!index}
              onClick={() => setCrossChain(!!index)}
              className="min-h-11 flex-1 rounded-full px-1 text-[13px] font-medium text-muted aria-pressed:bg-card aria-pressed:text-ink aria-pressed:shadow-sm">
              {label}
            </button>
          ))}
        </div>
      )}
      {canFund && crossChain ? (
        <FlowBoundary key={recipient}>
          <Suspense fallback={<p role="status">Loading Spice Flow…</p>}>
            <FromAnotherChain recipient={recipient} onBusy={setFlowBusy}
              eligible={async () => (await betaStatus(account)).status === 'unlocked' && depositAddressFor(account) === wallet.depositAddress}
              credit={(payment) => verifyEthCredit(account, payment)}
              move={async (payment, signal) => {
                setBusy(true)
                try {
                  const result = await moveEthDelivery(account, payment, signal)
                  if (result) logActivity(account, { kind: 'add', amount: eth(result.amount), hash: result.hash, at: Date.now() })
                } finally { setBusy(false) }
              }}
              onDone={onDone} />
          </Suspense>
        </FlowBoundary>
      ) : <>
      <p className="mt-1.5 text-[14.5px] leading-relaxed text-muted">Send ETH or any token on Robinhood Chain to this address, from any wallet or exchange. It moves into your private balance by itself, and Furtive covers the gas for tokens.</p>
      <p className="mt-2 text-[13px] leading-relaxed font-medium text-ink">Robinhood Chain only. Tokens sent on another network will not show up here.</p>
      {CHAIN.id === 46630 && wallet.depositBalance <= GAS_RESERVE && drip !== 'faucet' ? (
        <div className="mt-4">
          <Button disabled={drip === 'asking' || drip === 'sent'} onClick={askDrip}>
            {drip === 'asking' ? <Spinner /> : drip === 'sent' ? 'On its way, moving it in next' : 'Get free test ETH for your first trade'}
          </Button>
        </div>
      ) : null}
      {dripError && <p className="mt-2 text-[13.5px] text-muted">{dripError}</p>}
      {CHAIN.id === 46630 ? (
        <button type="button" onClick={() => (tap('light'), openLink('https://faucet.testnet.chain.robinhood.com'))} className="mt-3 text-[14px] font-medium text-ink underline decoration-ink/30 underline-offset-4">
          {drip !== 'faucet' ? 'Or get more from the Robinhood Chain faucet' : 'Need test ETH? Get it free from the Robinhood Chain faucet'}
        </button>
      ) : (
        <p className="mt-3 text-[13.5px] leading-relaxed text-muted">During the beta, ETH moves in up to 0.05 at a time, so a larger amount goes in a piece at a time.</p>
      )}

      <div className="mt-6 flex items-center gap-4">
        <div className="size-[104px] shrink-0 overflow-hidden rounded-[14px]">
          <Qr text={wallet.depositAddress} />
        </div>
        <div className="min-w-0 flex-1 pr-1">
          <span className="text-[12.5px] text-muted">Your deposit address</span>
          <span className="mt-1 block font-mono text-[13px] leading-snug break-all">{wallet.depositAddress}</span>
          <motion.button type="button" whileTap={{ scale: 0.94 }} onClick={copy} className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-paper-2 px-3 py-1.5 text-[13px] font-medium">
            <AnimatePresence mode="wait" initial={false}>
              <motion.span key={copied ? 'y' : 'n'} initial={{ opacity: 0, y: 3 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -3 }} className="inline-flex items-center gap-1.5">
                {copied ? 'Copied' : <>{Icon.copy} Copy</>}
              </motion.span>
            </AnimatePresence>
          </motion.button>
        </div>
      </div>

      <div className="mt-5 flex items-center justify-between rounded-[16px] bg-paper-2 px-4 py-3.5">
        <span className="flex items-center gap-2 text-[14px] text-muted">
          {arrived === 0n && <Spinner className="size-3 border-[1.5px]" />}
          {arrived === 0n ? 'Watching for your deposit' : busy ? 'Arrived, moving it into the pool' : 'Arrived'}
        </span>
        {arrived > 0n && <span className="text-[15px] tabular">{eth(arrived)} ETH</span>}
      </div>
      {error && <p className="mt-3 text-[13.5px] text-danger">{error}</p>}
      </>}
      {checked?.kind === 'flow' && <p className="mt-3 text-sm" role="status">Open From another chain with your original email to finish the ETH deposit. Do not send again.</p>}
      {checked?.kind === 'unknown' && <Button className="mt-3" variant="soft" onClick={() => setRetry(n => n + 1)}>Recheck deposit</Button>}
      {checked?.kind === 'direct' && !busy && (!amount || !!error) &&
        <TokenArrivals key={wallet.depositAddress} account={account} wallet={wallet} onBusy={setTokenBusy} />}

      {!(canFund && crossChain) && error && amount ? (
        <Button className="mt-5" disabled={busy || tokenBusy} onClick={move}>
          {busy ? <Spinner /> : 'Try again'}
        </Button>
      ) : null}
    </div>
  )
}

/**
 * Any token at the deposit address, found and moved in one at a time with no taps.
 * A token that cannot be held safely stays where it is, with the reason shown.
 */
function TokenArrivals({ account, wallet, onBusy, onFinalScan, paused }: {
  account: Account; wallet: Wallet; onBusy: (busy: boolean) => void; onFinalScan?: (busy: boolean) => void; paused?: boolean
}) {
  const [tokens, setTokens] = useState<Arrived[]>([])
  const [state, setState] = useState<Record<string, 'moving' | 'done' | string>>({})
  const [paste, setPaste] = useState('')
  const [nudge, setNudge] = useState(0)
  const busy = useRef(false)
  useEffect(() => {
    let live = true
    const look = () => arrivedTokens(wallet.depositAddress, LISTED.map((t) => t.address)).then((t) => live && setTokens(t)).catch(() => {})
    if (onFinalScan) {
      // A USDG refresh can finish while the next token is still moving.
      onFinalScan(true)
      void look().finally(() => { if (live) onFinalScan(false) })
      return () => { live = false }
    }
    look()
    const id = setInterval(look, 6000)
    return () => ((live = false), clearInterval(id))
  }, [wallet.depositAddress, nudge, onFinalScan])
  useEffect(() => {
    const next = tokens.find((t) => !state[t.address])
    if (paused || !next || busy.current) return
    busy.current = true
    onBusy(true)
    const usdg = IS_MAINNET && next.address === USDG
    setState((s) => ({ ...s, [next.address]: 'moving' }))
    addTokenFunds(account, next.address, next.amount)
      .then(({ hash, amount }) => {
        logActivity(account, { kind: 'add', amount: units(amount, next.decimals, 6), symbol: next.symbol, hash, at: Date.now() })
        notify('success')
        if (!usdg) return setState((s) => ({ ...s, [next.address]: 'done' }))
        // A smaller move can succeed if the pool fills while USDG is in flight.
        // Refresh from the wallet and leave any remainder for an explicit retry.
        setTokens((ts) => ts.filter((t) => t.address !== next.address))
        setState((s) => ({ ...s, [next.address]: amount < next.amount ? 'Only part fit in the pool. Move the rest when space opens.' : '' }))
        setNudge((n) => n + 1)
      })
      .catch((e) => {
        const reason = e instanceof USDGMoveError ? e.message : 'Private credit unconfirmed. Only move the remaining USDG. Do not send again.'
        setState((s) => ({ ...s, [next.address]: usdg ? reason : friendly(e) }))
      })
      .finally(() => { busy.current = false; onBusy(false) })
  }, [tokens, state, account, onBusy, paused])

  const addPasted = () => {
    const a = paste.trim()
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return
    tap('light')
    rememberToken(wallet.depositAddress, a as `0x${string}`)
    setPaste('')
    setNudge((n) => n + 1)
  }

  return (
    <div className="mt-5">
      {tokens.map((t) => {
        const st = state[t.address]
        return (
          <div key={t.address} className="flex items-center justify-between px-1 py-2">
            <span className="flex items-center gap-2 text-[14px] text-muted">
              {st === 'moving' && <Spinner className="size-3 border-[1.5px]" />}
              {st === 'done' ? 'Private now' : st === 'moving' || !st ? 'Arrived, moving it in' : 'Stays at your deposit address'}
            </span>
            <span className="text-[15px] tabular">{units(t.amount, t.decimals, 6)} {t.symbol}</span>
          </div>
        )
      })}
      {tokens.map((t) => (state[t.address] && state[t.address] !== 'moving' && state[t.address] !== 'done' ? (
        <div key={`e${t.address}`} className="px-1 text-[13px]">
          <p className="text-danger">{state[t.address]}</p>
          {IS_MAINNET && t.address === USDG && (
            <button type="button" className="mt-2 font-medium underline underline-offset-4" onClick={() => setState((s) => ({ ...s, [t.address]: '' }))}>
              Move remaining USDG into Furtive
            </button>
          )}
        </div>
      ) : null))}
      {!onFinalScan && <div className="mt-2 flex items-center gap-2 px-1">
        <input value={paste} onChange={(e) => setPaste(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && addPasted()} placeholder="Sent a token? Paste its contract address" className="min-w-0 flex-1 bg-transparent py-2 font-mono text-[13px] outline-none placeholder:font-sans placeholder:text-muted-ink" />
        {/^0x[0-9a-fA-F]{40}$/.test(paste.trim()) && (
          <button type="button" onClick={addPasted} className="text-[14px] font-medium text-ink underline decoration-ink/30 underline-offset-4">
            Look
          </button>
        )}
      </div>}
    </div>
  )
}

function SendSheetHost({ open, account, wallet, price, onClose }: { open: boolean; account: Account; wallet: Wallet | null; price: number | null; onClose: () => void }) {
  const [locked, setLocked] = useState(false)
  return (
    <Sheet open={open} onClose={onClose} locked={locked}>
      {wallet && <SendSheet account={account} wallet={wallet} price={price} onLock={setLocked} onDone={onClose} />}
    </Sheet>
  )
}

const STEPS: [Stage, string][] = [
  ['preparing', 'Getting ready'],
  ['proving', 'Making your proof on this phone'],
  ['sending', 'Sending it through the pool'],
]

function SendSheet({ account, wallet, price, onLock, onDone }: { account: Account; wallet: Wallet; price: number | null; onLock: (b: boolean) => void; onDone: () => void }) {
  const balance = wallet.balance.get(0n) ?? 0n
  const [amountText, setAmountText] = useState('')
  const [to, setTo] = useState('')
  const [stage, setStage] = useState<Stage | null>(null)
  const [hash, setHash] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const amount = parseAmount(amountText)
  const validTo = /^0x[0-9a-fA-F]{40}$/.test(to.trim())
  const tooMuch = amount !== null && amount > balance
  const ready = amount !== null && !tooMuch && validTo
  // what this phone added, from its own activity log: the check never leaves the device
  const adds = useMemo(
    () => loadActivity(account).flatMap((a) => (a.kind === 'add' && !a.incoming ? [{ amount: parseAmount(a.amount.replace(/,/g, '')) ?? 0n, at: a.at }] : [])),
    [account],
  )
  const risks = ready ? privacyCheck({ amount, to: to.trim(), depositAddress: wallet.depositAddress, adds }) : []

  const send = async () => {
    if (!amount) return
    setError(null)
    onLock(true)
    try {
      const h = await sendOut(account, wallet.notes, amount, to.trim(), setStage)
      setHash(h)
      logActivity(account, { kind: 'send', amount: eth(amount), to: to.trim(), hash: h, at: Date.now() })
      notify('success')
    } catch (e) {
      notify('error')
      setStage(null)
      setError(friendly(e))
    } finally {
      onLock(false)
    }
  }

  if (stage) {
    const at = STEPS.findIndex(([s]) => s === stage)
    const done = stage === 'done'
    return (
      <div className="flex flex-col items-center pt-4 pb-2 text-center">
        <AnimatePresence mode="wait">
          {done ? (
            <motion.div key="ok" initial={{ y: 30, opacity: 0 }} animate={{ y: 0, opacity: 1 }} transition={{ type: 'spring', stiffness: 260, damping: 14 }} className="w-[110px]">
              <Peeker mood="happy" />
            </motion.div>
          ) : (
            <motion.div key="busy" className="w-[96px]" animate={{ y: [0, -5, 0] }} transition={{ duration: 1.8, repeat: Infinity, ease: 'easeInOut' }}>
              <Peeker busy={stage === 'proving'} />
            </motion.div>
          )}
        </AnimatePresence>
        <AnimatePresence mode="wait">
          <motion.h2 key={stage} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.35, ease }} className="mt-6 text-[26px] leading-[1.08] tracking-[-0.035em]">
            {done ? (
              <>
                {eth(amount ?? 0n)} ETH sent, <span className="serif">quietly.</span>
              </>
            ) : (
              STEPS[at]?.[1]
            )}
          </motion.h2>
        </AnimatePresence>
        {!done && (
          <div className="mt-6 flex w-full max-w-[220px] gap-1.5">
            {STEPS.map(([s], i) => (
              <span key={s} className="h-1 flex-1 overflow-hidden rounded-full bg-ink/10">
                <motion.span className="block h-full rounded-full bg-ink" initial={{ width: 0 }} animate={{ width: i < at ? '100%' : i === at ? '60%' : 0 }} transition={{ duration: 0.8, ease }} />
              </span>
            ))}
          </div>
        )}
        {done && hash && (
          <motion.p initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 0.4 }} className="mt-3 text-[14px] text-muted">
            To {short(to)}.{' '}
            <button type="button" className="text-ink underline underline-offset-4" onClick={() => openLink(explorerTx(hash))}>
              View it
            </button>
          </motion.p>
        )}
        {done && (
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.35, duration: 0.35, ease }} className="w-full">
            <Button className="mt-8" onClick={onDone}>Done</Button>
          </motion.div>
        )}
      </div>
    )
  }

  return (
    <div className="pb-2">
      <h2 className="text-[24px] tracking-[-0.03em]">Send privately</h2>
      <p className="mt-1.5 text-[14.5px] leading-relaxed text-muted">It leaves from the shared pool, so nobody on the chain can tell it came from you.</p>

      <div className="mt-6 text-center">
        <div className="flex items-baseline justify-center gap-2">
          <input
            inputMode="decimal"
            placeholder="0"
            value={amountText}
            onChange={(e) => setAmountText(e.target.value)}
            style={{ width: `${Math.max(1, amountText.length) * 0.6 + 0.3}em` }}
            className={cn('max-w-[78%] bg-transparent text-center text-[48px] leading-none font-medium tracking-[-0.05em] tabular outline-none placeholder:text-muted-ink', tooMuch && 'text-danger')}
          />
          <span className="text-[20px] text-muted">ETH</span>
        </div>
        <p className="mt-2 h-5 text-[14px] text-muted tabular">{amount !== null && price !== null ? `≈ ${fmtUsd(toEth(amount) * price)}` : ''}</p>
        <div className="mt-2 flex items-center justify-center gap-2 text-[13.5px] text-muted">
          <span className={cn(tooMuch && 'text-danger')}>{tooMuch ? 'More than you have' : `${eth(balance)} ETH available`}</span>
          <motion.button whileTap={{ scale: 0.92 }} type="button" onClick={() => (tap('light'), setAmountText(eth(balance).replace(/,/g, '')))} className="rounded-full bg-paper-2 px-2.5 py-1 text-[12.5px] font-medium text-ink">
            Max
          </motion.button>
        </div>
      </div>

      <div className="mt-6 flex items-center gap-2 rounded-[16px] bg-paper-2 px-4 py-3 transition-shadow focus-within:shadow-[0_0_0_1.5px_var(--color-ink)]">
        <label className="min-w-0 flex-1">
          <span className="text-[12.5px] text-muted">To</span>
          <input
            placeholder="0x…"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className="mt-0.5 block w-full bg-transparent font-mono text-[14.5px] outline-none placeholder:text-muted-ink"
          />
        </label>
        <motion.button
          type="button"
          whileTap={{ scale: 0.92 }}
          onClick={async () => {
            tap('light')
            const t = (await pasteText()).trim()
            if (t) setTo(t)
          }}
          className="shrink-0 rounded-full bg-paper-2 px-3 py-1.5 text-[13px] font-medium"
        >
          Paste
        </motion.button>
      </div>
      <p className={cn('mt-2 text-[12.5px]', to && !validTo ? 'text-danger' : 'text-muted-ink')}>{to && !validTo ? 'That is not a Robinhood Chain address.' : 'A fresh wallet keeps it the most private.'}</p>
      <AnimatePresence initial={false}>
        {risks.length > 0 && (
          <motion.div key="risks" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
            <div className="mt-4 rounded-[18px] bg-[#B7832F]/10 px-4 py-3.5">
              <p className="flex items-center gap-2 text-[12.5px] font-medium uppercase tracking-[0.12em] text-[#8A6220]">
                <span className="size-1.5 rounded-full bg-[#B7832F]" />
                Privacy check
              </p>
              {risks.map((r) => (
                <div key={r.kind} className="mt-2.5">
                  <p className="text-[14.5px] font-medium tracking-[-0.01em]">{r.title}</p>
                  <p className="mt-0.5 text-[13.5px] leading-relaxed text-muted">{r.detail}</p>
                </div>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      {error && <p className="mt-3 text-[13.5px] text-danger">{error}</p>}

      <Button className="mt-5" disabled={!ready} onClick={send}>
        {risks.length ? 'Send anyway' : 'Send privately'}
      </Button>
    </div>
  )
}

function SettingsSheet({ phrase, onSignOut }: { phrase: string; onSignOut: () => void }) {
  const [view, setView] = useState<'menu' | 'phrase' | 'signout'>('menu')
  const [shown, setShown] = useState(false)
  const words = phrase.split(' ')
  const items: [string, string, () => void][] = [
    ['Recovery phrase', 'View your 12 words', () => setView('phrase')],
    ['Sign out of this phone', 'You will need your 12 words to come back', () => setView('signout')],
  ]

  return (
    <AnimatePresence mode="wait" initial={false}>
      {view === 'menu' && (
        <motion.div key="menu" initial={{ opacity: 0, x: -16 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -16 }} transition={spring} className="pb-2">
          <h2 className="text-[24px] tracking-[-0.03em]">Settings</h2>
          <div className="mt-5 overflow-hidden rounded-[22px] bg-card shadow-[0_0_0_1px_rgba(22,23,27,.06)]">
            {items.map(([t, d, go], i) => (
              <motion.button key={t} type="button" whileTap={{ scale: 0.99 }} onClick={() => (tap('light'), go())} className={cn('flex w-full items-center gap-3 px-4 py-4 text-left', i > 0 && 'border-t border-ink/[0.06]')}>
                <span className="flex-1">
                  <span className="block text-[15.5px]">{t}</span>
                  <span className="block text-[13px] text-muted">{d}</span>
                </span>
                {Icon.chevron}
              </motion.button>
            ))}
          </div>
          <p className="mt-5 text-center text-[12.5px] text-muted-ink">Furtive on Robinhood Chain {IS_MAINNET ? 'mainnet' : 'testnet'}</p>
        </motion.div>
      )}

      {view === 'phrase' && (
        <motion.div key="phrase" initial={{ opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 16 }} transition={spring} className="pb-2">
          <h2 className="text-[24px] tracking-[-0.03em]">Recovery phrase</h2>
          <p className="mt-1.5 text-[14.5px] leading-relaxed text-muted">Make sure nobody can see your screen.</p>
          <div className="relative mt-5">
            <ol className="grid grid-cols-3 gap-2">
              {words.map((w, i) => (
                <motion.li key={i} animate={{ filter: shown ? 'blur(0px)' : 'blur(7px)' }} transition={{ delay: shown ? i * 0.03 : 0 }} className="flex items-baseline gap-1.5 rounded-2xl bg-card px-3 py-3 text-[15px] shadow-[0_0_0_1px_rgba(22,23,27,.05)]">
                  <span className="w-4 text-[11px] text-muted-ink tabular">{i + 1}</span>
                  {w}
                </motion.li>
              ))}
            </ol>
            {!shown && (
              <button type="button" onClick={() => (tap('medium'), setShown(true))} className="absolute inset-0 grid place-items-center">
                <span className="rounded-full bg-ink px-5 py-3 text-[15px] font-medium text-paper">Tap to reveal</span>
              </button>
            )}
          </div>
          <Button variant="soft" className="mt-5" onClick={() => (setShown(false), setView('menu'))}>Done</Button>
        </motion.div>
      )}

      {view === 'signout' && (
        <motion.div key="signout" initial={{ opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 16 }} transition={spring} className="pb-2">
          <h2 className="text-[24px] tracking-[-0.03em]">Sign out of this phone?</h2>
          <p className="mt-1.5 text-[14.5px] leading-relaxed text-muted">Your money stays safe in the pool. To get back in you will need your 12 words. Without them nobody can recover it, not even us.</p>
          <div className="mt-6 space-y-2">
            <Button className="bg-danger" onClick={onSignOut}>Sign out</Button>
            <Button variant="soft" onClick={() => setView('menu')}>Keep me signed in</Button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
