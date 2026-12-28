#!/usr/bin/env node
// The connector of message-summarize for an assistant in the cloud (claude.ai) over Streamable HTTP, without
// dependencies (RF-84). What it offers is in connector.mjs; the OAuth door is door.mjs; this file reads
// the environment and starts them.
//
// It is meant to be reachable from the internet behind an HTTPS proxy such as Tailscale Funnel. Never publish the daemon
// itself.
//
// Variables:
//   MSUM_TOKEN or MSUM_TOKEN_FILE   the web token of the daemon (required)
//   MSUM_URL             the daemon (default http://127.0.0.1:8787)
//   MSUM_ACCOUNT         the account used when a tool names none (default: the connected one)
//   MSUM_RESOLVE_HOST=1  call the daemon by IP: it only accepts loopback names or an IP as Host
//   PUBLIC_URL           the public address, for example https://msum.example.ts.net (required)
//   OAUTH_CLIENT_ID      required
//   OAUTH_CLIENT_SECRET  required, 32 characters or more
//   OAUTH_SIGNING_KEY    required, 32 characters or more
//   OAUTH_APPROVAL_KEY   optional, 20 characters or more: lets Grok Bot register itself, read only (RF-87)
//   OAUTH_SELF_REGISTERED_SEND=1  it can also send messages; needs connector.sendMessages in the daemon too
//   MCP_HOST, MCP_PORT   where to listen (default 127.0.0.1:8790)
//   MCP_LOG=1            one line per request: no tokens, no query, no chat text

import { readFileSync } from 'node:fs'
import { createConnector } from './connector.mjs'
import { createDoor } from './door.mjs'

const env = process.env
const PUBLIC_URL = (env.PUBLIC_URL || '').replace(/\/+$/, '')
const CLIENT_ID = env.OAUTH_CLIENT_ID || ''
const CLIENT_SECRET = env.OAUTH_CLIENT_SECRET || ''
const SIGNING_KEY = env.OAUTH_SIGNING_KEY || ''
const SELF_SEND = env.OAUTH_SELF_REGISTERED_SEND === '1'
const APPROVAL_KEY = (env.OAUTH_APPROVAL_KEY || '').trim()
const TOKEN = env.MSUM_TOKEN || (env.MSUM_TOKEN_FILE ? readFileSync(env.MSUM_TOKEN_FILE, 'utf8').trim() : '')
const missing = [
  !TOKEN && 'MSUM_TOKEN or MSUM_TOKEN_FILE',
  !/^https:\/\/[^/]+$/.test(PUBLIC_URL) && 'PUBLIC_URL (https://host, no path)',
  !CLIENT_ID && 'OAUTH_CLIENT_ID',
  CLIENT_SECRET.length < 32 && 'OAUTH_CLIENT_SECRET (32+ characters)',
  SIGNING_KEY.length < 32 && 'OAUTH_SIGNING_KEY (32+ characters)',
  APPROVAL_KEY && APPROVAL_KEY.length < 20 && 'OAUTH_APPROVAL_KEY (20+ characters, or none)',
].filter(Boolean)
if (missing.length) {
  console.error(`Missing or not valid: ${missing.join(', ')}.`)
  process.exit(1)
}

const daemon = {
  url: env.MSUM_URL || 'http://127.0.0.1:8787',
  token: TOKEN,
  account: env.MSUM_ACCOUNT,
  resolveHost: env.MSUM_RESOLVE_HOST === '1',
}
const server = createDoor({
  publicUrl: PUBLIC_URL,
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  signingKey: SIGNING_KEY,
  log: env.MCP_LOG === '1',
  handle: createConnector(daemon).handle,
  ...(APPROVAL_KEY && {
    selfRegistered: {
      approvalKey: APPROVAL_KEY,
      sends: SELF_SEND,
      handle: createConnector({ ...daemon, restricted: true, send: SELF_SEND }).handle,
    },
  }),
})
const HOST = env.MCP_HOST || '127.0.0.1'
const PORT = Number(env.MCP_PORT) || 8790
server.listen(PORT, HOST, () =>
  console.log(`msum-mcp listening on http://${HOST}:${PORT}/mcp · public: ${PUBLIC_URL}/mcp`),
)
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)))
