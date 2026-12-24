const methods = new Map([
  ['/api/login', 'POST'],
  ['/api/cloud-schemes', 'POST'],
  ['/api/cloud-schemes/join', 'POST'],
  ['/api/cloud-schemes/ws', 'GET'],
])
const publicData = new Set([
  '/assets/data/building-momo-furniture.json',
  '/assets/data/home-buildable-area.json',
])
const sessions = new Map()

function deny(status = 403) {
  return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } })
}

function upstream({ request, env }, path, session) {
  const headers = session ? new Headers() : new Headers(request.headers)
  headers.delete('host')
  headers.delete('authorization')
  headers.set('X-Momo-Origin-Token', env.MOMO_ORIGIN_TOKEN)
  if (session) headers.set('Cookie', 'momo_session=' + session)
  return fetch(env.MOMO_ORIGIN_URL + path, {
    method: session ? 'GET' : request.method,
    headers,
    body: session ? null : request.body,
    redirect: 'manual',
  })
}

// Only cache successful Go checks within this isolate, never beyond session expiry.
async function authorized(context) {
  const cookie = context.request.headers.get('Cookie') || ''
  const match = cookie.match(/(?:^|;\s*)momo_session=((\d+)\.[a-f0-9]{32}\.[\w-]{43})(?:;|$)/)
  if (!match) return false
  const [, session, expires] = match
  const now = Date.now()
  if (Number(expires) * 1000 <= now) return false
  if (sessions.get(session) > now) return true
  const response = await upstream(context, '/internal/auth', session)
  if (response.status !== 204) return false
  if (sessions.size >= 256) sessions.delete(sessions.keys().next().value)
  sessions.set(session, now + 300_000)
  return true
}

export async function onRequest(context) {
  const { request, env } = context
  const url = new URL(request.url)
  const site = env.MOMO_PUBLIC_ORIGIN
  if (!site || !env.MOMO_ORIGIN_URL || !env.MOMO_ORIGIN_TOKEN) return deny(503)
  if (url.pathname.startsWith('/api/')) {
    if (methods.get(url.pathname) !== request.method) return deny(404)
    if (url.origin !== site || request.headers.get('Origin') !== site) return deny()
    return upstream(context, url.pathname + url.search)
  }

  let path
  try {
    path = decodeURIComponent(url.pathname)
  } catch {
    return deny(400)
  }
  if (/[\\%]/.test(path) || path.includes('//') || path.split('/').includes('..')) return deny(400)
  if (!/^\/assets\/(colors|data|furniture-v3|terrain)\//.test(path) || publicData.has(path)) {
    return context.next()
  }
  if (!(await authorized(context))) return deny()
  const asset = await context.next()
  const response = new Response(asset.body, asset)
  response.headers.set('Cache-Control', 'private, no-cache')
  return response
}
