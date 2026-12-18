import test from 'node:test'
import assert from 'node:assert/strict'
import markets from '../src/flow/markets.worker'

const url = 'https://app.furtive.app/api/flow-markets'
const explorer = 'https://explorer.spicenet.io/_rollup/modules/settlements/'
const mapping = explorer + 'token-config/find?chainToken=evm%3A4663%3A0x5fc5360d0400a0fd4f2af552add042d716f1d168'

test('only the two public mainnet settlement reads can reach Explorer', async t => {
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    calls.push(input)
    assert.equal(init.headers, undefined)
    assert.equal(init.cache, 'no-store')
    assert.equal(init.redirect, 'manual')
    return Response.json(input === mapping ? { tokenConfigs: [] } : { balances: [] })
  })
  for (const path of [url + '?address=anything', url + '/other']) {
    assert.equal((await markets.fetch(new Request(path))).status, 404)
  }
  assert.equal((await markets.fetch(new Request(url, { method: 'POST' }))).status, 405)
  assert.equal(calls.length, 0)
  const result = await markets.fetch(new Request(url, { headers: { 'X-Test': 'do not forward' } }))
  assert.deepEqual(calls, [mapping, explorer + 'escrow/balances'])
  assert.equal(result.status, 200)
  assert.equal(result.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await result.json(), { config: { tokenConfigs: [] }, liquidity: { balances: [] } })
})

test('redirects, upstream errors and invalid JSON stop the quote', async t => {
  for (const status of [302, 503, 200]) {
    const mock = t.mock.method(globalThis, 'fetch', async (input: string) =>
      input === mapping ? Response.json({}) : new Response('upstream detail', { status }))
    const result = await markets.fetch(new Request(url))
    assert.equal(result.status, 503)
    assert.deepEqual(await result.json(), {})
    mock.mock.restore()
  }
})
