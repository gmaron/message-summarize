// The door of the connector (RF-84): Streamable HTTP behind a minimal OAuth 2.1 authorization server with ONE fixed client
// and, only if the owner sets an approval key, clients that register themselves (RF-87).
// The fixed client:
//   - /authorize accepts only that client_id, PKCE S256 and an https redirect_uri of claude.ai or claude.com.
//   - /token demands the client_secret and checks PKCE: without the secret there is no token.
//   - Tokens are signed with HMAC, without state: they survive a restart. Changing the signing key revokes all.
// A client that registers itself (RFC 7591), such as Grok Bot:
//   - Anyone can register, so registering gives nothing: /authorize shows a page and only the approval key goes on.
//   - The callback must be one of a closed list. It has no secret: PKCE ties the code to whoever asked for it.
//   - Its tokens are signed with another key, made from the approval key: they never open what the fixed client opens, and
//     changing the approval key revokes them all and leaves the fixed client alone.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'

const MAX_BODY = 1_000_000
const KEEPALIVE_MS = 15_000
const CODE_TTL = 5 * 60
const ACCESS_TTL = 60 * 60
const REFRESH_TTL = 180 * 24 * 60 * 60
const REDIRECT_HOSTS = new Set(['claude.ai', 'claude.com'])
const CLIENT_TTL = 10 * 365 * 24 * 60 * 60
/** The callbacks of Grok Bot, whole: the ones its client publishes and the ones it was seen to register. */
const SELF_REGISTERED_CALLBACKS = new Set([
  'https://www.cursor.com/agents/mcp/oauth/callback',
  'https://www.cursor.com/bot/mcp/oauth/callback',
  'https://grok.com/connectors-oauth-exchange-code/',
  'http://localhost:8787/callback',
  'http://127.0.0.1:8787/callback',
  'cursor://anysphere.cursor-mcp/oauth/callback',
])
/** After this many wrong approval keys in the window (seconds), of anybody, none is looked at until it passes. */
const MAX_WRONG_KEYS = 10
const WRONG_KEYS_WINDOW = 60
/** The longest path worth looking at. */
const MAX_PATH = 200
const PAGE = {
  es: {
    title: 'Permitir el acceso a tus chats',
    whatSends: 'Una aplicación pide leer los chats de WhatsApp de esta instalación y MANDAR MENSAJES en tu nombre:',
    what: 'Una aplicación pide leer los chats de WhatsApp de esta instalación. No puede mandar mensajes ni marcarlos como leídos:',
    where: 'El permiso se entrega a:',
    warning: 'Seguí solo si acabás de iniciar vos esta conexión. Si te mandaron este enlace, cerrá la página.',
    wrong: 'La clave no es correcta.',
    key: 'Clave de aprobación',
    allow: 'Permitir',
  },
  en: {
    title: 'Allow access to your chats',
    whatSends: 'An application asks to read the WhatsApp chats of this installation and to SEND MESSAGES as you:',
    what: 'An application asks to read the WhatsApp chats of this installation. It cannot send messages or mark them as read:',
    where: 'The permission goes to:',
    warning:
      'Go on only if you have just started this connection yourself. If someone sent you this link, close the page.',
    wrong: 'The key is not correct.',
    key: 'Approval key',
    allow: 'Allow',
  },
}

/**
 * @param {{ publicUrl: string, clientId: string, clientSecret: string, signingKey: string, log?: boolean,
 *   handle: (method: string, params?: unknown) => Promise<object>,
 *   selfRegistered?: { approvalKey: string, sends?: boolean, handle: (method: string, params?: unknown) => Promise<object> },
 *   }} options `handle` answers a JSON-RPC request; `selfRegistered.handle`, the ones of a client that registered itself,
 *   and `selfRegistered.sends` says that it can send messages.
 * @returns the server, not listening yet.
 */
export function createDoor(options) {
  const {
    publicUrl: PUBLIC_URL,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    signingKey: SIGNING_KEY,
    selfRegistered,
  } = options
  const RESOURCE = `${PUBLIC_URL}/mcp`

  // ---------- signed tokens ----------

  const b64 = (buf) => Buffer.from(buf).toString('base64url')
  const sha256 = (s) => createHash('sha256').update(s).digest()
  const sameSecret = (a, b) => timingSafeEqual(sha256(String(a)), sha256(String(b)))
  const now = () => Math.floor(Date.now() / 1000)

  /** Who a token is for: the key that signs it and what it opens. */
  const FIXED = { key: SIGNING_KEY, handle: options.handle }
  // What it can do is part of the key: an approval to read never turns into one to send.
  const realmName = selfRegistered?.sends ? 'self-registered+send' : 'self-registered'
  const SELF = selfRegistered && {
    key: createHmac('sha256', SIGNING_KEY).update(`${realmName}:${selfRegistered.approvalKey}`).digest(),
    handle: selfRegistered.handle,
  }

  function sign(realm, typ, claims, ttl) {
    const payload = b64(JSON.stringify({ typ, ...claims, exp: now() + ttl, jti: b64(randomBytes(9)) }))
    return `${payload}.${b64(createHmac('sha256', realm.key).update(payload).digest())}`
  }

  function verify(realm, token, typ, cid) {
    if (typeof token !== 'string') return null
    const [payload, mac, extra] = token.split('.')
    if (!payload || !mac || extra !== undefined) return null
    const want = b64(createHmac('sha256', realm.key).update(payload).digest())
    if (!sameSecret(mac, want)) return null
    let claims
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    } catch {
      return null
    }
    if (claims.typ !== typ || !(claims.exp > now())) return null
    if (cid !== undefined && claims.cid !== cid) return null
    return claims
  }

  /** The client that registered itself with this id, or null. The id is its registration, signed: nothing is stored. */
  function selfRegisteredClient(id) {
    const registered = SELF && verify(SELF, id, 'client')
    return registered ? { cid: registered.jti, callbacks: registered.ru } : null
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
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', ...(SELF ? ['none'] : [])],
    ...(SELF ? { registration_endpoint: `${PUBLIC_URL}/register` } : {}),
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

  /** RFC 7591. It keeps the callbacks it knows of the ones asked for, and refuses when none is left. */
  async function register(req, res) {
    let asked
    try {
      asked = JSON.parse(await readBody(req))
    } catch {
      return send(res, 400, { error: 'invalid_client_metadata' }, CORS)
    }
    const uris = Array.isArray(asked?.redirect_uris) ? asked.redirect_uris : []
    const callbacks = [...SELF_REGISTERED_CALLBACKS].filter((uri) => uris.includes(uri))
    if (callbacks.length === 0) return send(res, 400, { error: 'invalid_redirect_uri' }, CORS)
    const registration = {
      client_id: sign(SELF, 'client', { ru: callbacks }, CLIENT_TTL),
      client_id_issued_at: now(),
      redirect_uris: callbacks,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'mcp',
    }
    return send(res, 201, registration, CORS)
  }

  /** The page where the owner lets a client in. It shows nothing the client chose, only the callback, which is ours. */
  function approvalPage(req, res, callback, wrong) {
    const lang = /^\s*es\b/i.test(req.headers['accept-language'] ?? '') ? 'es' : 'en'
    const t = PAGE[lang]
    const page = `<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>message-summarize</title>
<style>body{font:16px/1.5 system-ui;max-width:26rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a;background:#fff}
input,button{font:inherit;width:100%;box-sizing:border-box;padding:.6rem;margin:.4rem 0}code{word-break:break-all}
[role=alert]{color:#a40000}</style>
<h1>${t.title}</h1>
<p>${selfRegistered.sends ? t.whatSends : t.what} <code>${new URL(PUBLIC_URL).hostname}</code></p>
<p>${t.where} <code>${callback}</code></p>
<p><strong>${t.warning}</strong></p>
${wrong ? `<p role="alert">${t.wrong}</p>` : ''}
<form method="post"><label for="key">${t.key}</label>
<input id="key" name="approval_key" type="password" autocomplete="current-password" required autofocus>
<button>${t.allow}</button></form></html>`
    // No form-action: Chrome would also apply it to the redirect that follows, which goes to the client.
    send(res, wrong ? 403 : 200, page, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
    })
  }

  /** When the latest wrong keys came. Past the limit no key is looked at, not even the right one. */
  let wrongKeys = []
  /** Whether the key of the form is the right one, or null when it was not looked at. */
  async function approved(req) {
    const key = new URLSearchParams(await readBody(req)).get('approval_key') ?? ''
    wrongKeys = wrongKeys.filter((at) => now() - at < WRONG_KEYS_WINDOW)
    if (wrongKeys.length >= MAX_WRONG_KEYS) return null
    if (sameSecret(key.trim(), selfRegistered.approvalKey)) return true
    wrongKeys.push(now())
    return false
  }

  async function authorize(req, res, q) {
    const redirectUri = q.get('redirect_uri') ?? ''
    // Without a valid client_id and redirect_uri it redirects nowhere (no open redirect).
    const fixed = sameSecret(q.get('client_id') ?? '', CLIENT_ID)
    const own = fixed ? null : selfRegisteredClient(q.get('client_id'))
    if (!fixed && !own) return send(res, 400, 'Unknown client_id')
    if (fixed && req.method !== 'GET') return send(res, 404, 'Not found')
    if (fixed ? !redirectAllowed(redirectUri) : !own.callbacks.includes(redirectUri))
      return send(res, 400, 'redirect_uri not allowed')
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
    if (own) {
      if (req.method !== 'POST') return approvalPage(req, res, redirectUri, false)
      const right = await approved(req)
      if (right === null)
        return send(res, 429, 'Too many wrong keys. Try again in a minute.', { 'Retry-After': `${WRONG_KEYS_WINDOW}` })
      if (!right) return approvalPage(req, res, redirectUri, true)
    }
    const claims = { cid: own ? own.cid : CLIENT_ID, ch: challenge, ru: redirectUri, sc: q.get('scope') || 'mcp' }
    const code = sign(own ? SELF : FIXED, 'code', claims, CODE_TTL)
    back.searchParams.set('code', code)
    if (q.get('state')) back.searchParams.set('state', q.get('state'))
    back.searchParams.set('iss', PUBLIC_URL)
    // 303 after the form: the browser must not send the key on to the client.
    res.writeHead(own ? 303 : 302, { Location: back.toString(), 'Cache-Control': 'no-store' })
    res.end()
  }

  /** `until`: when the approval of a client that registered itself ends. Renewing does not move it: it has no secret. */
  function issue(realm, cid, scope, until = now() + REFRESH_TTL) {
    return {
      access_token: sign(realm, 'access', { cid, aud: RESOURCE, sc: scope }, ACCESS_TTL),
      token_type: 'Bearer',
      expires_in: ACCESS_TTL,
      refresh_token: sign(realm, 'refresh', { cid, sc: scope, until }, realm === SELF ? until - now() : REFRESH_TTL),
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
    // One that registered itself has no secret; the fixed one never gets anything without it.
    const own = selfRegisteredClient(id)
    if (!own && (!sameSecret(id ?? '', CLIENT_ID) || !sameSecret(secret ?? '', CLIENT_SECRET))) {
      return err(401, 'invalid_client', { 'WWW-Authenticate': 'Basic realm="msum-mcp"' })
    }

    const realm = own ? SELF : FIXED
    const cid = own ? own.cid : CLIENT_ID
    const grant = form.get('grant_type')
    if (grant === 'authorization_code') {
      const code = verify(realm, form.get('code'), 'code', cid)
      if (!code || code.ru !== form.get('redirect_uri')) return err(400, 'invalid_grant')
      const verifier = form.get('code_verifier') ?? ''
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !sameSecret(b64(sha256(verifier)), code.ch)) {
        return err(400, 'invalid_grant')
      }
      return send(res, 200, issue(realm, cid, code.sc), CORS)
    }
    if (grant === 'refresh_token') {
      const refresh = verify(realm, form.get('refresh_token'), 'refresh', cid)
      if (!refresh) return err(400, 'invalid_grant')
      return send(res, 200, issue(realm, cid, refresh.sc, refresh.until), CORS)
    }
    return err(400, 'unsupported_grant_type')
  }

  /** Whose token a request brings, or undefined. */
  function realmOf(req) {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')
    if (!m) return undefined
    if (verify(FIXED, m[1], 'access', CLIENT_ID)?.aud === RESOURCE) return FIXED
    return SELF && verify(SELF, m[1], 'access')?.aud === RESOURCE ? SELF : undefined
  }

  const challenge = (error) =>
    `Bearer resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource"${error ? `, error="${error}"` : ''}`

  // ---------- MCP ----------

  const rpc = (msg) => ({ jsonrpc: '2.0', ...msg })

  const isRequest = (m) =>
    m && typeof m === 'object' && typeof m.method === 'string' && m.id !== undefined && m.id !== null

  async function mcp(req, res, handle) {
    const answer = async (msg) => rpc({ id: msg.id, ...(await handle(msg.method, msg.params)) })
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
    if (url.pathname.length > MAX_PATH) return send(res, 404, 'Not found')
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
      if (path === '/authorize' && (req.method === 'GET' || req.method === 'POST'))
        return await authorize(req, res, url.searchParams)
      if (SELF && req.method === 'POST' && path === '/register') return await register(req, res)
      if (req.method === 'POST' && path === '/token') return await token(req, res)
      if (path === '/mcp') {
        const realm = realmOf(req)
        if (!realm) {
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
        return await mcp(req, res, realm.handle)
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
