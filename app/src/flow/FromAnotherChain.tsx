import { Buffer } from 'buffer'
import { useCallback, useState } from 'react'
import { getEmbeddedConnectedWallet, PrivyProvider, useActiveWallet, useConnectWallet, useCreateWallet, usePrivy, useWallets } from '@privy-io/react-auth'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { relayerService, SpiceFlowProvider, useSpiceAccount } from '@spicenet-io/spiceflow-ui'
import { createConfig, http, WagmiProvider } from 'wagmi'
import { isAddressEqual, type Address, type Chain } from 'viem'
import { Button } from '@/components/ui'
import { short } from '@/lib/format'
import { api, networks, previewExecutor, rpcOverrides } from './quote'
import { liquidityVenues } from './markets'
import { Funding, type Host, type CustomToken } from './Funding'

// Loaded only on the cross-chain tab. Privy's authorization encoding uses Buffer.
globalThis.Buffer ??= Buffer
relayerService.setBaseUrl(api)
const appId = import.meta.env.VITE_FLOW_PRIVY_APP_ID?.trim()
const preview = import.meta.env.VITE_FLOW_PREVIEW === '1'
const chains: [Chain, ...Chain[]] = [networks[0].chain, ...networks.slice(1).map(n => n.chain)]
const ids = chains.map(c => c.id)
const config = createConfig({
  chains, connectors: [], multiInjectedProviderDiscovery: false,
  transports: Object.fromEntries(ids.map(id => [id, http(rpcOverrides[id])])),
})

type Props = Host & { addToken: (token: CustomToken) => void }

function Wallet(props: Props) {
  const { ready, user, authenticated, login, logout } = usePrivy()
  const { wallets, ready: loaded } = useWallets()
  const { setActiveWallet } = useActiveWallet()
  const { createWallet } = useCreateWallet()
  const { embeddedAddress, externalAddress } = useSpiceAccount()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [funding, setFunding] = useState(false)
  const onBusy = useCallback((value: boolean) => {
    setFunding(value)
    props.onBusy(value)
  }, [props.onBusy])
  const { connectWallet } = useConnectWallet({
    onSuccess: ({ wallet }) => {
      if (!authenticated || !embeddedAddress) return
      if (wallet.type !== 'ethereum' || wallet.connectorType === 'embedded' ||
          wallet.address.toLowerCase() === embeddedAddress.toLowerCase() ||
          wallet.address.toLowerCase() === props.recipient.toLowerCase()) {
        setError('Choose a separate external Ethereum wallet.')
        return
      }
      setActiveWallet(wallet)
      setError('')
    },
    onError: () => setError('Source wallet connection did not finish. Try again.'),
  })
  const setup = async (action: () => Promise<unknown>) => {
    setError('')
    setBusy(true)
    try { await action() } catch { setError('Could not finish wallet setup. Try again with the same login.') }
    finally { setBusy(false) }
  }
  if (!ready || (authenticated && !loaded)) return <p role="status">Checking your funding wallet…</p>
  if (!authenticated) return <>
    <p>Use a separate funding wallet to send ETH to Furtive. Sign in with the same email to recover it later.</p>
    <p className="mt-2 text-sm text-muted">Your Furtive recovery words stay separate. Never enter them here.</p>
    <Button className="mt-5" onClick={() => login({ loginMethods: ['email'] })}>Sign in with email</Button>
  </>
  const embedded = getEmbeddedConnectedWallet(wallets)
  const accounts = user?.linkedAccounts.filter(a => a.type === 'wallet' && a.chainType === 'ethereum' && a.connectorType === 'embedded') ?? []
  const [linked] = accounts
  const recoverable = !!user?.email?.address && !user.isGuest
  const canCreate = recoverable && !accounts.length && !embedded && !embeddedAddress
  const valid = recoverable && accounts.length === 1 && linked.type === 'wallet' && !linked.delegated && !linked.imported &&
    embedded && embeddedAddress && embedded.address.toLowerCase() === embeddedAddress.toLowerCase() &&
    linked.address.toLowerCase() === embeddedAddress.toLowerCase() && !isAddressEqual(embeddedAddress, props.recipient) &&
    (!externalAddress || (!isAddressEqual(externalAddress, props.recipient) && !isAddressEqual(externalAddress, embeddedAddress)))
  const connectSource = () => {
    setError('')
    connectWallet({ walletChainType: 'ethereum-only' })
  }
  return <>
    {canCreate ? <>
      <p>Create a separate funding wallet with this email. Use this email to recover it. Your Furtive recovery words stay separate.</p>
      <Button className="mt-4" disabled={busy} onClick={() => setup(() => createWallet())}>Create funding wallet</Button>
    </> : valid ? <>
      <div className="flex items-center justify-between gap-2 text-sm">
        <span>Flow wallet · {short(embeddedAddress)}</span>
        <button className="font-medium underline underline-offset-4" disabled={busy || funding} onClick={connectSource}>
          {externalAddress ? 'Change wallet' : 'Connect source wallet'}
        </button>
      </div>
      <Funding key={user.id + embeddedAddress + externalAddress} {...props} onBusy={onBusy} executor={embeddedAddress} />
    </> : <p role="alert">Sign in with the email for your original funding wallet. Keep the Furtive deposit address separate.</p>}
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    <button className="mt-3 text-sm text-muted underline" disabled={busy || funding} onClick={() => setup(logout)}>Sign out of Flow</button>
  </>
}

export default function FromAnotherChain(props: Host) {
  const [tokens, setTokens] = useState<CustomToken[]>([])
  const [query] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: 1 } } }))
  const addToken = (token: CustomToken) => setTokens([token])
  const content = (
    <SpiceFlowProvider provider="privy" network="mainnet" mode="7702" nativeChainId={4663}
      apiUrl={api} appName="Furtive" supportedChainIds={ids} rpcOverrides={rpcOverrides}
      liquidityVenues={liquidityVenues} additionalSourceTokens={tokens}>
      {preview ? <Funding {...props} executor={previewExecutor} preview addToken={addToken} /> :
        <Wallet {...props} addToken={addToken} />}
    </SpiceFlowProvider>
  )
  return <WagmiProvider config={config} reconnectOnMount={false}>
    <QueryClientProvider client={query}>
      {preview ? content : appId && (
        <PrivyProvider appId={appId} config={{
          loginMethods: ['email'], supportedChains: chains,
          embeddedWallets: { ethereum: { createOnLogin: 'off' } },
          appearance: { theme: 'light', accentColor: '#16171B' },
        }}>{content}</PrivyProvider>
      )}
    </QueryClientProvider>
  </WagmiProvider>
}
