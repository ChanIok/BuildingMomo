import { afterEach, expect, it, vi } from 'vitest'
import { onRequest } from '../server/pages/functions/_middleware.js'

const site = 'https://editor.example.com'
const origin = 'https://origin.example.com'
function run(path: string, init: RequestInit = {}) {
  return onRequest({
    request: new Request(site + path, init),
    env: { MOMO_PUBLIC_ORIGIN: site, MOMO_ORIGIN_URL: origin, MOMO_ORIGIN_TOKEN: 'test' },
    next: () => new Response('asset'),
  })
}

afterEach(() => vi.unstubAllGlobals())

it('forwards login and WebSocket handshakes to Go and preserves the upstream response', async () => {
  const upstream = new Response(null, { headers: { 'Set-Cookie': 'test' } })
  const send = vi.fn().mockResolvedValue(upstream)
  vi.stubGlobal('fetch', send)
  for (const path of ['/api/login', '/api/cloud-schemes', '/api/cloud-schemes/join']) {
    expect(await run(path, { method: 'POST', headers: { Origin: site } })).toBe(upstream)
    expect(send).toHaveBeenLastCalledWith(
      origin + path,
      expect.objectContaining({ method: 'POST' })
    )
  }
  const ws = '/api/cloud-schemes/ws?code=test'
  expect(await run(ws, { headers: { Origin: site, Upgrade: 'websocket' } })).toBe(upstream)
  const [url, options] = send.mock.lastCall!
  expect(url).toBe(origin + ws)
  expect(options.headers.get('Upgrade')).toBe('websocket')
  expect(options.headers.get('X-Momo-Origin-Token')).toBe('test')
})

it('keeps admin routes and requests from unrelated origins away from Go', async () => {
  expect((await run('/api/cloud-schemes/admin/list')).status).toBe(404)
  expect((await run('/api/login', { method: 'POST' })).status).toBe(403)
})

it('serves protected assets only after Go confirms the session', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', send)
  const path = '/assets/furniture-v3/manifest.json'
  const headers = { Cookie: 'momo_session=4102444800.' + 'a'.repeat(32) + '.' + 'b'.repeat(43) }
  expect((await run('/assets/data/home-buildable-area.json')).status).toBe(200)
  expect((await run(path)).status).toBe(403)
  expect((await run(path, { headers })).status).toBe(403)
  expect((await run(path, { headers })).status).toBe(200)
  expect((await run('/assets/terrain/model.glb', { headers })).status).toBe(200)
  expect(send).toHaveBeenCalledTimes(2)
  expect(send.mock.calls[0][0]).toBe(origin + '/internal/auth')
})
