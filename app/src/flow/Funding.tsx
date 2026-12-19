import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { assetPositionId, relayerService, useSpiceActionActivity, type Asset } from '@spicenet-io/spiceflow-ui'
import { formatUnits, isAddress, type Address } from 'viem'
import { Button, Peeker } from '@/components/ui'
import { explorerTx } from '@/lib/config'
import { short } from '@/lib/format'
import { assertEthCapacity, readEthCapacity } from '@/lib/furtive'
import { networks, previewSources, slippage, useFundingQuote, type Review } from './quote'
import { parseBudget } from './markets'
import { previousFunding, verifyDelivery } from './recovery'
import { fundingHistoryKey, type Delivery } from './delivery'

export type Host = {
  recipient: Address
  eligible: () => Promise<boolean>
  move: (paid: Delivery, signal: AbortSignal) => Promise<void>
  credit: (paid: Delivery) => Promise<bigint>
  onBusy: (busy: boolean) => void
  onDone: () => void
}
export type CustomToken = { address: Address; chainId: number }
type Props = Host & { executor: Address; preview?: boolean; addToken: (token: CustomToken) => void }
const usd = (n: bigint) => formatUnits(n, 6) + ' USDG'
const ether = (n: bigint) => formatUnits(n, 18) + ' ETH'
const privateAmount = (paid: Delivery) => paid.amount - paid.reserve!
const label = (id: number) => id === 4663 ? 'Robinhood Chain' : networks.find(n => n.id === id)?.label
const selectClass = 'block mt-1 h-11 w-full min-w-0 rounded-xl bg-paper-2 px-2 text-[15px] text-ink'

function Costs({ plan, preview }: { plan: Review; preview: boolean }) {
  const { source, cap, net, sourceFeeSymbol, sourceFeeDecimals, delegations } = plan
  const external = source.location === 'external'
  const sourceFee = (n: bigint) => formatUnits(n, sourceFeeDecimals) + ' ' + sourceFeeSymbol
  return <>
    <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-2 gap-y-1.5 text-[13px] tabular [&_dt]:text-muted [&_dd]:text-right [&_dd]:break-all">
      <dt>Maximum spend</dt><dd>{formatUnits(cap, source.decimals)} {source.symbol}</dd>
      <dt>Source gas</dt><dd>{sourceFee(plan.sourceGas)}</dd>
      <dt>Robinhood gas</dt><dd>{usd(plan.gas)}</dd>
      <dt>Spicenet fee</dt><dd>{plan.sourcePlatform > 0n && sourceFee(plan.sourcePlatform) + ' + '}{usd(plan.platform)}</dd>
      {plan.bridge > 0n && <><dt>Bridge fee</dt><dd>{usd(plan.bridge)}</dd></>}
      <dt>Swapped to ETH</dt><dd>{usd(plan.swapInput)}</dd>
      <dt>Slippage per swap</dt><dd>{slippage * 100}%</dd>
      {external && plan.externalGas !== undefined && <><dt>Extra wallet gas (est.)</dt><dd>{formatUnits(plan.externalGas, 18)} {plan.nativeSymbol}</dd></>}
      <dt>ETH delivered</dt><dd>{ether(net)}</dd>
      <dt>Vault gas reserve</dt><dd>{ether(plan.reserve)}</dd>
      <dt className="col-span-2 mt-1 text-sm">Private balance increase</dt>
      <dd className="col-span-2 text-base font-medium">{ether(net - plan.reserve)}</dd>
    </dl>
    <p className="mt-3 text-[13px] leading-relaxed text-muted">
      {preview ? 'Example for a new wallet. ' : ''}
      {plan.registration && 'Sign once to register the Flow wallet. '}
      {delegations.length > 0 && <>Authorize the Flow wallet on {delegations.map(label).join(' and ')}. </>}
      Sign one funding request.{external && ' Confirm one transfer to your Flow wallet and pay network gas separately.'}
      {' '}Extra swap output stays in the Flow wallet. Furtive deposits the ETH automatically. Unused gas stays at your deposit address.
    </p>
  </>
}

export function Funding({ recipient, executor, eligible, credit, move, onBusy, onDone, preview = false, addToken }: Props) {
  const queryClient = useQueryClient()
  const [chain, setChain] = useState(8453)
  const [source, select] = useState<Asset | null>(() => preview ? previewSources.find(a => a.chainId === 8453 && a.symbol === 'USDC') ?? null : null)
  const [amount, setAmount] = useState(preview ? '25' : '')
  const [contract, setContract] = useState('')
  const [paid, setPaid] = useState<Delivery>()
  const moving = useRef<AbortController>()
  const attempted = useRef<string>()
  const [vaultError, setVaultError] = useState('')
  const [depositing, setDepositing] = useState(false)
  const consent = useRef<Review>()
  const rechecked = useRef<string>()
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; moving.current?.abort() }
  }, [])
  const capacity = useQuery({
    queryKey: ['eth-capacity', recipient], queryFn: () => readEthCapacity(recipient),
    refetchInterval: 20_000,
  })
  const history = useSpiceActionActivity(executor, !preview)
  const latest = history.actions[0]
  const historyKey = fundingHistoryKey(history.actions)
  const previous = useQuery({
    queryKey: ['delivery', executor, recipient, historyKey],
    enabled: !preview && !!latest && !paid,
    queryFn: ({ signal }) => previousFunding(history.actions, executor, recipient, signal),
    refetchInterval: q => q.state.error || (q.state.data && !q.state.data.paid) ? 10_000 : false,
    staleTime: Infinity, gcTime: 0,
  })
  const delivery = paid ?? previous.data?.paid
  const privateCredit = useQuery({
    queryKey: ['credit', recipient, delivery?.hash], enabled: !!delivery && !depositing,
    queryFn: () => credit(delivery!),
    refetchInterval: q => delivery && q.state.data === privateAmount(delivery) ? false : 8000,
    staleTime: Infinity,
  })
  const credited = !!delivery && privateCredit.data === privateAmount(delivery)

  // Only the first accepted delivery starts a move automatically. Reopening
  // the sheet checks the original note. A manual retry cannot resend funding.
  async function deposit(payment: Delivery) {
    if (moving.current || !mounted.current) return
    moving.current = new AbortController()
    attempted.current = payment.hash
    setDepositing(true)
    setVaultError('')
    try {
      await move(payment, moving.current.signal)
    } catch (err) {
      const message = err instanceof Error && err.message.length < 140 ? err.message : 'Check your private balance before retrying.'
      setVaultError(message)
    } finally {
      moving.current = undefined
      setDepositing(false)
      void capacity.refetch()
      if (delivery) void privateCredit.refetch()
    }
  }
  const checking = !preview && (!history.updatedAt || !!history.error || (!!latest && !previous.isSuccess))
  const held = checking || (!!previous.data && !previous.data.paid) || (!!delivery && !credited)
  const room = !capacity.error && capacity.data
  const available = room ? room.available : 0n
  const { flow, review, error, sources, selected } = useFundingQuote({
    source, amount, executor, recipient, preview, terms: room || undefined, submitDisabled: held || !available,
    async beforeSubmit(plan) {
      const [allowed, actions] = await Promise.all([
        eligible(), relayerService.getWalletActions(executor, { signal: AbortSignal.timeout(10_000) }),
        assertEthCapacity(recipient, plan.net, plan.reserve, plan.nonce).catch(error => {
          void capacity.refetch()
          throw error
        }),
      ])
      if (!mounted.current || !allowed || fundingHistoryKey(actions) !== historyKey)
        throw Error('Check beta access and your latest funding activity before continuing.')
      consent.current = plan
    },
    async onSuccess(hash) {
      if (!consent.current) throw Error('Checking the original payment.')
      const result = await verifyDelivery(hash, executor, recipient, consent.current)
      if (!result) throw Error('Could not verify the Furtive deposit address.')
      setPaid(result)
      if (attempted.current !== hash) await deposit(result)
      const verified = await credit(result)
      if (verified !== privateAmount(result)) throw Error('Waiting for your private balance.')
      queryClient.setQueryData(['credit', recipient, result.hash], verified)
    },
  })
  const { status } = flow
  // Retry only the SDK's host callback. This never submits another action.
  useEffect(() => {
    if (credited && paid && status.finalizationError && !status.finalizing && rechecked.current !== paid.hash) {
      rechecked.current = paid.hash
      flow.retryFinalization()
    }
  }, [credited, paid, status.finalizationError, status.finalizing])
  const options = sources.filter(a => a.chainId === chain)
  const active = status.isExecuting || status.finalizing || status.pending || !!status.submissionStatus ||
    !!status.actionId || !!status.txHash || !!status.finalizationError
  // The SDK caps spending by both its live inventory and the selected balance.
  useEffect(() => {
    if (!active && selected && selected.balance !== source?.balance) select(selected)
  }, [active, selected, source])
  const locked = depositing || !!status.isExecuting || !!status.finalizing || !!status.pending || !!status.submissionStatus
  useEffect(() => {
    onBusy(locked)
    return () => onBusy(false)
  }, [onBusy, locked])
  const valid = !!selected && !!parseBudget(amount, selected.decimals)
  const limitError = capacity.error ? 'The vault limit is unavailable.' :
    room && !available ? 'The ETH pool is full.' :
    review && review.net <= review.reserve ? 'Increase the amount to cover the vault gas reserve.' :
    review && room && review.net - review.reserve > available ? 'Choose a smaller amount.' : null
  const problem = limitError || status.error || status.recoveryError || (valid && error)
  const receipt = delivery && <a href={explorerTx(delivery.hash)} target="_blank" rel="noreferrer" className="underline underline-offset-4">View delivery</a>
  const finalized = credited && !status.finalizationError && !status.finalizing
  const nonceUsed = delivery && room && room.nonce !== delivery.nonce
  if (delivery && (paid || (!active && !credited))) return (
    <div role="status" className="py-5 text-center text-sm">
      {finalized && <div className="mx-auto w-20"><Peeker mood="happy" /></div>}
      <h3 className="my-3 text-xl">{ether(finalized ? privateAmount(delivery) : delivery.amount)} {finalized ? 'is now private' : 'delivered'}</h3>
      {receipt}
      {finalized ? <Button className="mt-5" onClick={onDone}>Done</Button> : credited ?
        <><p className="mt-3">Confirming private credit…</p>
          {status.finalizationError && !status.finalizing && <Button variant="soft" onClick={() => flow.retryFinalization()}>Recheck credit</Button>}</> :
        <>
          <p className="mt-3 text-muted">{nonceUsed ? 'The deposit address has been used. Check the original vault transaction with Furtive if private credit is still missing.' :
            vaultError || (privateCredit.error ? 'Could not verify private credit. Checking again.' :
            'Waiting for Furtive to credit your private balance.')} Do not send again.</p>
          {room && !nonceUsed && !depositing && !status.finalizing && !privateCredit.error && privateCredit.data === 0n &&
            <Button className="mt-4" variant="soft" onClick={() => void deposit(delivery)}>
              Move {ether(privateAmount(delivery))} into Furtive
            </Button>}
        </>}
    </div>
  )
  const stopped = previous.data?.stopped
  const original = stopped ? previous.data?.action : status.actionId ? history.actions.find(a => a.actionId === status.actionId) :
    !status.isExecuting && !status.submissionStatus ? previous.data?.action ?? (previous.error ? latest : undefined) : undefined
  const first = original?.intents[0].steps[0]
  if (active || held) return <div role="status" className="my-5 space-y-2 text-[14px]">
    {first && ['completed', 'success'].includes(first.status) && <p>Source funding confirmed.</p>}
    <p>{stopped ? 'The original payout stopped. Contact Spicenet support with this action ID. Do not send again.' :
      status.finalizationError || status.statusMsg || (previous.error || history.error ?
        'Could not verify your last payment. Do not send again.' : original ? 'Checking the original delivery…' : 'Checking your funding activity…')}</p>
    {status.error && <p>{status.error}</p>}
    {(status.actionId || original) && <p className="break-all text-muted">Action ID {original?.actionId ?? status.actionId}</p>}
    {first?.transactionHash && <p className="break-all text-muted">Source transaction {first.transactionHash}</p>}
    {!stopped && (status.submissionStatus || status.pending || previous.data) &&
      <p>Keep the same wallet. Wait for confirmation before sending more.</p>}
    {status.finalizationError && !status.finalizing && <Button variant="soft" onClick={() => flow.retryFinalization()}>Check delivery</Button>}
  </div>

  return <div className="mt-3 text-[14px]">
    {preview && <p className="mb-3 text-muted">Quote preview · No funds will be sent</p>}
    {credited && <p className="mb-3">Last deposit · {ether(privateAmount(delivery))} private · {receipt}</p>}
    <div className="grid grid-cols-2 gap-2">
      <label className="text-[13px] text-muted">From
        <select className={selectClass} value={chain} onChange={e => {
          const id = Number(e.target.value)
          setChain(id); setContract(''); setAmount('')
          select(sources.find(a => a.chainId === id && a.symbol === 'USDC') ?? null)
        }}>
          {networks.filter(n => n.id !== 4663).map(n => <option key={n.id} value={n.id}>{n.label}</option>)}
        </select>
      </label>
      <label className="text-[13px] text-muted">Token
        <select className={selectClass} value={selected ? assetPositionId(selected) : ''} onChange={e => {
          select(options.find(a => assetPositionId(a) === e.target.value) ?? null); setAmount('')
        }}>
          <option value="">Choose token</option>
          {options.map(a => <option key={assetPositionId(a)} value={assetPositionId(a)}>
            {a.symbol}{!preview && (a.location === 'external' ? ' · Wallet' : ' · Flow')}{a.isDiscovered ? ' · ' + short(a.address) : ''}
          </option>)}
        </select>
      </label>
    </div>
    {!preview && <>
      <p className="mt-2 text-sm text-muted break-all">
        {selected ? <>Available · {formatUnits(selected.balance, selected.decimals)} {selected.symbol} in {short(selected.owner!)}
          {!selected.isNative && <span className="block font-mono text-xs">{selected.address}</span>}</> :
          flow.assets.loading ? 'Checking balances…' : flow.assets.error || (!options.length && 'No eligible balance here. Connect a source wallet or choose another network.')}
      </p>
      <details className="mt-2 text-sm"><summary>Find a token by address</summary>
        <input className={selectClass} aria-label="Token contract" placeholder="0x…" value={contract} onChange={e => setContract(e.target.value.trim())} />
        <button className="py-2 underline" disabled={!isAddress(contract)} onClick={() => {
          if (isAddress(contract)) addToken({ chainId: chain, address: contract })
        }}>Look up on {label(chain)}</button>
      </details>
    </>}
    <label className="mt-3 flex items-center justify-between gap-2 rounded-2xl bg-paper-2 px-4 py-3">
      <input aria-label="Amount to send" inputMode="decimal" autoComplete="off" className="w-0 flex-1 bg-transparent text-2xl tabular"
        placeholder="0.00" value={amount} onChange={e => setAmount(e.target.value.replace(',', '.'))} />
      <span>{selected?.symbol}</span>
    </label>
    <p className="mt-3 break-all text-[13px] text-muted">ETH · Robinhood Chain · Your deposit address
      <span className="block font-mono text-xs text-ink">{recipient}</span></p>
    {room && <p className="mt-1 text-[13px] text-muted">Vault space · {ether(room.room)} · {ether(room.per)} limit per deposit</p>}
    {review && review.net > review.reserve && <Costs plan={review} preview={preview} />}
    {problem ? <p className="mt-3 text-sm text-danger" role="alert">{problem.length > 200 ? 'Quote unavailable. Check your token, amount and wallet.' : problem}</p> :
      amount && source && !valid ? <p role="alert">Check the amount and token balance.</p> :
      valid && !review && <p role="status" className="mt-2 text-muted">Checking route and fees…</p>}
    <p className="mt-3 text-[13px] text-muted">Funding is public and links your wallets. Only the amount Furtive moves into the vault becomes private. If the pool fills, your ETH stays at your deposit address.</p>
    <p className="mt-3 text-[14px] font-medium leading-snug">Spice Flow holds your funds in escrow during the cross-chain transfer.</p>
    {!preview && <Button className="mt-4" disabled={!review || !flow.canExecute || !available || !!limitError || !valid}
      onClick={() => void flow.submit()}>Confirm funding</Button>}
    <p className="mt-3 text-center text-xs text-muted">Powered by Spice Flow</p>
  </div>
}
