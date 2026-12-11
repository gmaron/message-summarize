#!/usr/bin/env node
// MCP server (stdio, no dependencies) that lets Claude ask the local message-summarize daemon for summaries of
// WhatsApp chats. It only talks to the daemon's web API on loopback, with the token from /data/web-token.
//
// Env:
//   MSUM_URL    default http://127.0.0.1:8787
//   MSUM_TOKEN  the web token (docker compose -f docker/compose.yaml exec message-summarize cat /data/web-token)
//   MSUM_ACCOUNT  default account id (else the first one the daemon lists)

const BASE = (process.env.MSUM_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '')
const TOKEN = process.env.MSUM_TOKEN ?? ''
const ASK_TIMEOUT_MS = Number(process.env.MSUM_ASK_TIMEOUT_MS ?? 600_000)

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let data
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    data = { raw: text }
  }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(data)}`)
  return data
}

async function accountOf(args) {
  if (args.account) return args.account
  if (process.env.MSUM_ACCOUNT) return process.env.MSUM_ACCOUNT
  const data = await api('GET', '/api/accounts')
  const list = Array.isArray(data) ? data : (data.accounts ?? data.items ?? [])
  const first = list[0]
  const id = typeof first === 'string' ? first : first?.id
  if (!id) throw new Error('No account found in the daemon. Link one first (msum link).')
  return id
}

const enc = encodeURIComponent
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const tools = [
  {
    name: 'list_accounts',
    description: 'List the WhatsApp accounts linked in message-summarize, with their state.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => api('GET', '/api/accounts'),
  },
  {
    name: 'list_chats',
    description:
      'List or search the stored WhatsApp chats (name, id, group or not, last message time, message and unread counts). Use it to find the exact name of a chat before asking about it.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to search in the chat name or id.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 30 },
        account: { type: 'string' },
      },
    },
    run: async (a) => {
      const id = await accountOf(a)
      const q = new URLSearchParams({ q: a.query ?? '', limit: String(a.limit ?? 30) })
      const data = await api('GET', `/api/accounts/${enc(id)}/conversations?${q}`)
      return {
        total: data.total,
        items: (data.items ?? []).map((c) => ({
          id: c.id,
          name: c.name,
          isGroup: c.isGroup,
          lastMessageAt: c.lastMessageAt ? new Date(c.lastMessageAt).toISOString() : null,
          messages: c.messages,
          unread: c.unread,
          excluded: c.excluded,
          localOnly: c.localOnly,
        })),
      }
    },
  },
  {
    name: 'summarize_chats',
    description:
      'Ask message-summarize a question over the WhatsApp chats (for example "Resumí estos chats", "¿Qué me quedó pendiente?") and wait for the answer. The daemon reads the messages and answers with its configured LLM. Can take a few minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'What to ask about the chats.' },
        period: { type: 'string', enum: ['today', 'h24', 'd3', 'd7'], default: 'h24' },
        selection: {
          type: 'string',
          enum: ['unanswered', 'unread', 'all'],
          default: 'all',
          description: 'Which messages of each chat to read.',
        },
        chats: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 20,
          description: 'Filters by chat name or id. Empty: every chat.',
        },
        deliver: {
          type: 'boolean',
          default: false,
          description: 'Also send the answer to the own WhatsApp chat ("Message yourself").',
        },
        account: { type: 'string' },
      },
      required: ['question'],
    },
    run: async (a) => {
      const id = await accountOf(a)
      const started = await api('POST', `/api/accounts/${enc(id)}/ask`, {
        question: a.question,
        period: a.period ?? 'h24',
        selection: a.selection ?? 'all',
        chats: a.chats ?? [],
        deliver: a.deliver ?? false,
      })
      const deadline = Date.now() + ASK_TIMEOUT_MS
      while (Date.now() < deadline) {
        await sleep(3000)
        const { asks } = await api('GET', `/api/accounts/${enc(id)}/asks`)
        const ask = (asks ?? []).find((x) => x.id === started.id)
        if (!ask) throw new Error(`Request ${started.id} disappeared.`)
        if (ask.state === 'failed') throw new Error(`The request failed: ${ask.error ?? 'unknown'}`)
        if (ask.state === 'done') {
          const r = ask.result ?? {}
          return (
            `${r.answer ?? ''}\n\n---\n` +
            `provider: ${r.provider}; chats: ${r.chats}; messages: ${r.messages}` +
            (r.leftOutLocalOnly ? `; local-only chats left out: ${r.leftOutLocalOnly}` : '') +
            (ask.deliver ? `; delivery: ${ask.delivery}` : '')
          )
        }
      }
      throw new Error(`Timed out waiting for request ${started.id}; it may still finish (see the Ask tab).`)
    },
  },
  {
    name: 'list_digests',
    description: 'List the latest periodic digests the daemon generated (history of runs).',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 }, account: { type: 'string' } },
    },
    run: async (a) => {
      const id = await accountOf(a)
      return api('GET', `/api/accounts/${enc(id)}/history?limit=${a.limit ?? 10}`)
    },
  },
  {
    name: 'get_digest',
    description: 'Get one digest run with its full text, by the id that list_digests returns.',
    inputSchema: {
      type: 'object',
      properties: { runId: { type: 'integer' }, account: { type: 'string' } },
      required: ['runId'],
    },
    run: async (a) => {
      const id = await accountOf(a)
      return api('GET', `/api/accounts/${enc(id)}/history/${a.runId}`)
    },
  },
]

// --- JSON-RPC over stdio (newline-delimited) ---
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)

async function handle(msg) {
  const { id, method, params } = msg
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'message-summarize', version: '0.1.0' },
      },
    })
  }
  if (method === 'tools/list') {
    return send({
      jsonrpc: '2.0',
      id,
      result: { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) },
    })
  }
  if (method === 'tools/call') {
    const tool = tools.find((t) => t.name === params?.name)
    if (!tool) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool ${params?.name}` } })
    try {
      const out = await tool.run(params.arguments ?? {})
      const text = typeof out === 'string' ? out : JSON.stringify(out, null, 2)
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } })
    } catch (e) {
      return send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: String(e.message ?? e) }] },
      })
    }
  }
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} })
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
    const line = buffer.slice(0, nl).trim()
    buffer = buffer.slice(nl + 1)
    if (!line) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    handle(msg).catch((e) => process.stderr.write(`${e?.stack ?? e}\n`))
  }
})
