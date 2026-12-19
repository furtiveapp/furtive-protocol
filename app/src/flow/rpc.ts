// Credential-free mainnet transports. Robinhood uses the app's configured RPC at runtime.
export const rpcOverrides: Record<number, string> = {
  1: 'https://eth.drpc.org',
  56: 'https://bsc-dataseed.bnbchain.org',
  137: 'https://polygon.drpc.org',
  143: 'https://rpc.monad.xyz',
  4114: 'https://rpc.mainnet.citrea.xyz',
  4663: 'https://rpc.mainnet.chain.robinhood.com',
  8453: 'https://mainnet.base.org',
  42161: 'https://arb1.arbitrum.io/rpc',
  99901: 'https://rpc.elysium.kinetiq.xyz',
}
