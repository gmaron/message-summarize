// The door of the connector (RF-84): Streamable HTTP behind a minimal OAuth 2.1 authorization server with ONE fixed client.
//   - /authorize accepts only that client_id, PKCE S256 and an https redirect_uri of claude.ai or claude.com.
//   - /token demands the client_secret and checks PKCE: without the secret there is no token.
//   - Tokens are signed with HMAC, without state: they survive a restart. Changing the signing key revokes all.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'

const MAX_BODY = 1_000_000
const KEEPALIVE_MS = 15_000
const CODE_TTL = 5 * 60
const ACCESS_TTL = 60 * 60
const REFRESH_TTL = 180 * 24 * 60 * 60
const REDIRECT_HOSTS = new Set(['claude.ai', 'claude.com'])

/**
 * @param {{ publicUrl: string, clientId: string, clientSecret: string, signingKey: string, log?: boolean,
 *   handle: (method: string, params?: unknown) => Promise<object> }} options `handle` answers a JSON-RPC request.
 * @returns the server, not listening yet.
 */
export function createDoor(options) {
  const {
    publicUrl: PUBLIC_URL,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    signingKey: SIGNING_KEY,
    handle,
  } = options
  const RESOURCE = `${PUBLIC_URL}/mcp`

  // ---------- signed tokens ----------

  const b64 = (buf) => Buffer.from(buf).toString('base64url')
  const sha256 = (s) => createHash('sha256').update(s).digest()
  const sameSecret = (a, b) => timingSafeEqual(sha256(String(a)), sha256(String(b)))
  const now = () => Math.floor(Date.now() / 1000)

  function sign(typ, claims, ttl) {
    const payload = b64(JSON.stringify({ typ, ...claims, exp: now() + ttl, jti: b64(randomBytes(9)) }))
    return `${payload}.${b64(createHmac('sha256', SIGNING_KEY).update(payload).digest())}`
  }

  function verify(token, typ) {
    if (typeof token !== 'string') return null
    const [payload, mac, extra] = token.split('.')
    if (!payload || !mac || extra !== undefined) return null
    const want = b64(createHmac('sha256', SIGNING_KEY).update(payload).digest())
    if (!sameSecret(mac, want)) return null
    let claims
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    } catch {
      return null
    }
    if (claims.typ !== typ || claims.cid !== CLIENT_ID || !(claims.exp > now())) return null
    return claims
  }

  // ---------- HTTP ----------

  function send(res, status, body, headers = {}) {
    const json = typeof body !== 'string'
    res.writeHead(status, {
      'Content-Type': json ? 'application/json' : 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    })
    res.end(json ? JSON.stringify(body) : body)
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0
      const chunks = []
      req.on('data', (c) => {
        size += c.length
        if (size > MAX_BODY) {
          reject(Object.assign(new Error('too large'), { status: 413 }))
          req.destroy()
        } else chunks.push(c)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })
  }

  const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  }

  // ---------- OAuth ----------

  const protectedResource = () => ({
    resource: RESOURCE,
    authorization_servers: [PUBLIC_URL],
    bearer_methods_supported: ['header'],
    resource_name: 'message-summarize',
  })

  const authServer = () => ({
    issuer: PUBLIC_URL,
    authorization_endpoint: `${PUBLIC_URL}/authorize`,
    token_endpoint: `${PUBLIC_URL}/token`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    scopes_supported: ['mcp'],
  })

  function redirectAllowed(uri) {
    try {
      const u = new URL(uri)
      return u.protocol === 'https:' && REDIRECT_HOSTS.has(u.hostname) && !u.username && !u.password
    } catch {
      return false
    }
  }

  function authorize(res, q) {
    const redirectUri = q.get('redirect_uri') ?? ''
    // Without a valid client_id and redirect_uri it redirects nowhere (no open redirect).
    if (!sameSecret(q.get('client_id') ?? '', CLIENT_ID)) return send(res, 400, 'Unknown client_id')
    if (!redirectAllowed(redirectUri)) return send(res, 400, 'redirect_uri not allowed')
    const back = new URL(redirectUri)
    const fail = (error) => {
      back.searchParams.set('error', error)
      if (q.get('state')) back.searchParams.set('state', q.get('state'))
      res.writeHead(302, { Location: back.toString(), 'Cache-Control': 'no-store' })
      res.end()
    }
    if (q.get('response_type') !== 'code') return fail('unsupported_response_type')
    const challenge = q.get('code_challenge') ?? ''
    if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge))
      return fail('invalid_request')
    const code = sign('code', { cid: CLIENT_ID, ch: challenge, ru: redirectUri, sc: q.get('scope') || 'mcp' }, CODE_TTL)
    back.searchParams.set('code', code)
    if (q.get('state')) back.searchParams.set('state', q.get('state'))
    back.searchParams.set('iss', PUBLIC_URL)
    res.writeHead(302, { Location: back.toString(), 'Cache-Control': 'no-store' })
    res.end()
  }

  function issue(scope) {
    return {
      access_token: sign('access', { cid: CLIENT_ID, aud: RESOURCE, sc: scope }, ACCESS_TTL),
      token_type: 'Bearer',
      expires_in: ACCESS_TTL,
      refresh_token: sign('refresh', { cid: CLIENT_ID, sc: scope }, REFRESH_TTL),
      scope,
    }
  }

  async function token(req, res) {
    const err = (status, error, extra = {}) => send(res, status, { error }, { ...CORS, ...extra })
    let form
    try {
      form = new URLSearchParams(await readBody(req))
    } catch {
      return err(400, 'invalid_request')
    }
    // The client: client_secret_basic or client_secret_post.
    let id = form.get('client_id')
    let secret = form.get('client_secret')
    const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization ?? '')
    if (basic) {
      const raw = Buffer.from(basic[1], 'base64').toString('utf8')
      const i = raw.indexOf(':')
      if (i > 0) {
        id = decodeURIComponent(raw.slice(0, i))
        secret = decodeURIComponent(raw.slice(i + 1))
      }
    }
    if (!sameSecret(id ?? '', CLIENT_ID) || !sameSecret(secret ?? '', CLIENT_SECRET)) {
      return err(401, 'invalid_client', { 'WWW-Authenticate': 'Basic realm="msum-mcp"' })
    }

    const grant = form.get('grant_type')
    if (grant === 'authorization_code') {
      const code = verify(form.get('code'), 'code')
      if (!code || code.ru !== form.get('redirect_uri')) return err(400, 'invalid_grant')
      const verifier = form.get('code_verifier') ?? ''
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !sameSecret(b64(sha256(verifier)), code.ch)) {
        return err(400, 'invalid_grant')
      }
      return send(res, 200, issue(code.sc), CORS)
    }
    if (grant === 'refresh_token') {
      const refresh = verify(form.get('refresh_token'), 'refresh')
      if (!refresh) return err(400, 'invalid_grant')
      return send(res, 200, issue(refresh.sc), CORS)
    }
    return err(400, 'unsupported_grant_type')
  }

  function bearerOk(req) {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')
    const claims = m && verify(m[1], 'access')
    return Boolean(claims && claims.aud === RESOURCE)
  }

  const challenge = (error) =>
    `Bearer resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource"${error ? `, error="${error}"` : ''}`

  // ---------- MCP ----------

  const rpc = (msg) => ({ jsonrpc: '2.0', ...msg })
  const answer = async (msg) => rpc({ id: msg.id, ...(await handle(msg.method, msg.params)) })

  const isRequest = (m) =>
    m && typeof m === 'object' && typeof m.method === 'string' && m.id !== undefined && m.id !== null

  async function mcp(req, res) {
    if (req.method !== 'POST') return send(res, 405, 'Method not allowed', { Allow: 'POST' })

    let body
    try {
      body = JSON.parse(await readBody(req))
    } catch (error) {
      if (error.status === 413) return send(res, 413, 'Too large')
      return send(res, 400, rpc({ id: null, error: { code: -32700, message: 'Parse error' } }))
    }

    const batch = Array.isArray(body)
    const messages = batch ? body : [body]
    const requests = messages.filter(isRequest)
    if (requests.length === 0) {
      res.writeHead(202)
      return res.end()
    }

    const wantsStream = (req.headers.accept ?? '').includes('text/event-stream')
    const slow = requests.some((m) => m.method === 'tools/call')

    if (wantsStream && slow) {
      // SSE: keeps the connection alive while a slow answer is on its way.
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
      res.flushHeaders()
      const write = (obj) => {
        if (!res.writableEnded) res.write(`event: message\ndata: ${JSON.stringify(obj)}\n\n`)
      }
      const keepalive = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n')
      }, KEEPALIVE_MS)
      try {
        const results = await Promise.all(requests.map(answer))
        for (const r of results) write(r)
      } finally {
        clearInterval(keepalive)
        res.end()
      }
      return
    }

    const results = await Promise.all(requests.map(answer))
    send(res, 200, batch ? results : results[0])
  }

  // ---------- routes ----------

  const server = createServer(async (req, res) => {
    let url
    try {
      url = new URL(req.url ?? '/', 'http://x')
    } catch {
      return send(res, 404, 'Not found')
    }
    const path = url.pathname.replace(/\/+$/, '') || '/'
    // Diagnostics: no tokens and no query (the code and the state are never written).
    if (options.log) {
      const t0 = Date.now()
      const auth = req.headers.authorization ? req.headers.authorization.split(' ')[0] : '-'
      res.on('finish', () =>
        console.log(
          `${new Date().toISOString()} ${req.method} ${url.pathname} → ${res.statusCode} ${Date.now() - t0}ms auth=${auth} accept="${req.headers.accept ?? ''}" ct="${req.headers['content-type'] ?? ''}" proto="${req.headers['mcp-protocol-version'] ?? ''}" ua="${req.headers['user-agent'] ?? ''}"`,
        ),
      )
    }
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS)
        return res.end()
      }
      if (
        req.method === 'GET' &&
        (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')
      ) {
        return send(res, 200, protectedResource(), CORS)
      }
      if (
        req.method === 'GET' &&
        ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration'].includes(path)
      ) {
        return send(res, 200, authServer(), CORS)
      }
      if (req.method === 'GET' && path === '/authorize') return authorize(res, url.searchParams)
      if (req.method === 'POST' && path === '/token') return await token(req, res)
      if (path === '/mcp') {
        if (!bearerOk(req)) {
          const hasAuth = Boolean(req.headers.authorization)
          return send(
            res,
            401,
            { error: hasAuth ? 'invalid_token' : 'unauthorized' },
            {
              ...CORS,
              'WWW-Authenticate': challenge(hasAuth ? 'invalid_token' : undefined),
            },
          )
        }
        return await mcp(req, res)
      }
      return send(res, 404, 'Not found')
    } catch (error) {
      console.error('error:', error.message)
      if (!res.headersSent) send(res, 500, 'Internal error')
      else res.end()
    }
  })

  server.requestTimeout = 60_000
  server.headersTimeout = 30_000

  return server
}
