// Explorer exposes mainnet settlement data without cross-origin browser access.
// Read only the two public resources for Robinhood USDG. No caller-provided
// paths, headers, wallet addresses or credentials reach the upstream service.
const settlements = 'https://explorer.spicenet.io/_rollup/modules/settlements/'
const usdg = 'evm:4663:0x5fc5360d0400a0fd4f2af552add042d716f1d168'

export default {
  async fetch(request: Request) {
    const url = new URL(request.url)
    if (url.pathname !== '/api/flow-markets' || url.search) return new Response(null, { status: 404 })
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } })
    const headers = { 'Cache-Control': 'no-store' }
    const signal = AbortSignal.timeout(10_000)
    const read = async (path: string) => {
      const response = await fetch(settlements + path, { signal, redirect: 'manual', cache: 'no-store' })
      if (!response.ok) throw Error('Settlement data unavailable.')
      return response.json()
    }
    try {
      const [config, liquidity] = await Promise.all([
        read('token-config/find?chainToken=' + encodeURIComponent(usdg)),
        read('escrow/balances'),
      ])
      return Response.json({ config, liquidity }, { headers })
    } catch {
      return Response.json({}, { status: 503, headers })
    }
  },
}
