import { writeFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import type { MessageKind } from '../../../../src/domain/model.js'
import { disposeHarnesses, FakeAnswerer, ME, until } from '../../../support/cli-harness.js'
import { BASE, disposeWorlds, type World, world } from '../../../support/web-world.js'

afterEach(async () => {
  await disposeWorlds()
  disposeHarnesses()
})

const ANA = '9911963367943@s.whatsapp.net'
const BETO = '9912465397241@s.whatsapp.net'
const CLINIC = '9922979713568@s.whatsapp.net'
const HIDDEN = '9933979713568@s.whatsapp.net'
const GROUP = '120363146125332922@g.us'
const HOUR = 3_600_000
const T = Date.parse('2026-11-17T12:00:00Z')

/** The chat CLINIC is local only and HIDDEN is excluded, by a pattern of its name. */
const PRIVATE = {
  ...BASE,
  excludePatterns: ['hidden'],
  localOnlyPatterns: [`id:${CLINIC}`],
  provider: { primary: 'claude-cli', ollama: { model: 'llama-test' } },
}
const OPEN = { ...PRIVATE, connector: { includeLocalOnly: true } }

interface Line {
  chat: string
  text: string | null
  at?: number
  fromMe?: boolean
  sender?: string
  kind?: MessageKind
  transcript?: string
  quoted?: string
}
const NAMES: Record<string, string> = {
  [ANA]: 'Ana Test',
  [BETO]: 'Beto Test',
  [CLINIC]: 'Clinic Test',
  [HIDDEN]: 'Hidden Test',
  [GROUP]: 'Group Test',
  [ME]: 'Myself',
}

/** Written straight into the database: capture would refuse the excluded chat, and a pattern can come later. */
function seed(w: World, lines: readonly Line[]): void {
  const runtime = w.h.runtime('alpha')
  try {
    const { db } = runtime
    lines.forEach((line, n) => {
      const isGroup = line.chat === GROUP
      const name = NAMES[line.chat] as string
      db.prepare('INSERT OR IGNORE INTO participants (id, saved_name, public_name) VALUES (?, ?, NULL)').run(
        line.chat,
        name,
      )
      db.prepare(
        'INSERT OR IGNORE INTO conversations (id, is_group, name, participant_id, address) VALUES (?, ?, ?, ?, ?)',
      ).run(
        line.chat,
        isGroup ? 1 : 0,
        isGroup ? name : null,
        isGroup ? null : line.chat,
        `+${line.chat.split('@')[0]}`,
      )
      db.prepare(
        `INSERT INTO messages (conversation_id, id, sender_id, sender_name, sender_address, from_me, timestamp, kind, text,
           transcript, read, quoted_kind, quoted_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      ).run(
        line.chat,
        `m${n}`,
        line.fromMe ? null : (line.sender ?? line.chat),
        null,
        line.fromMe ? null : '+990000000',
        line.fromMe ? 1 : 0,
        line.at ?? T + n * 1_000,
        line.kind ?? 'text',
        line.text,
        line.transcript ?? null,
        line.quoted === undefined ? null : 'text',
        line.quoted ?? null,
      )
    })
  } finally {
    runtime.close()
  }
}

async function ready(lines: readonly Line[], options: Parameters<typeof world>[0] = {}): Promise<World> {
  const w = await world({ accounts: ['alpha'], linked: ['alpha'], start: false, config: PRIVATE, ...options })
  seed(w, lines)
  return w
}

const get = (w: World, path: string) => w.api('GET', `/api/accounts/alpha/reader/${path}`)
const texts = (body: Record<string, unknown>) => (body.messages as { text: string }[]).map((m) => m.text)
const names = (body: Record<string, unknown>) => (body.items as { name: string }[]).map((c) => c.name)
const chat = (id: string) => `chat=${encodeURIComponent(id)}`

const SAMPLE: readonly Line[] = [
  { chat: ANA, text: 'needle from ana' },
  { chat: CLINIC, text: 'needle from the clinic' },
  { chat: HIDDEN, text: 'needle from the hidden one' },
  { chat: ME, text: 'needle of my own notes', fromMe: true },
]

/** Every GET of the connector that can hold something of a chat. */
const EVERY_READ = [
  'chats',
  'chats?state=unanswered',
  'chats?q=test',
  'messages',
  'messages?order=newest',
  'search?q=needle&context=5',
]

describe('what the connector may read (RF-14, RF-43, RF-84)', () => {
  it('is behind the token and only for an account that exists', async () => {
    const w = await ready(SAMPLE)
    for (const path of [...EVERY_READ, 'digests', 'digests/1', 'asks/1']) {
      expect((await w.api('GET', `/api/accounts/alpha/reader/${path}`, undefined, null)).status).toBe(401)
      expect((await w.api('GET', `/api/accounts/ghost/reader/${path}`)).status).toBe(404)
    }
    expect((await w.api('POST', '/api/accounts/alpha/reader/asks', {}, null)).status).toBe(401)
  })

  it('no read shows an excluded chat, a local only chat or the own chat, not even the name', async () => {
    const w = await ready(SAMPLE)
    for (const path of EVERY_READ) {
      const reply = await get(w, path)
      expect(reply.status).toBe(200)
      const said = JSON.stringify(reply.body)
      expect(said).toContain('Ana Test')
      for (const secret of ['Clinic', 'clinic', 'Hidden', 'hidden', 'Myself', 'own notes', CLINIC, HIDDEN, ME]) {
        expect(said).not.toContain(secret)
      }
    }
  })

  it('naming a closed chat answers the same as one that does not exist', async () => {
    const w = await ready(SAMPLE)
    for (const id of [CLINIC, HIDDEN, ME, '1@s.whatsapp.net']) {
      for (const path of [`messages?${chat(id)}`, `messages?${chat(ANA)}&${chat(id)}`, `search?q=needle&${chat(id)}`]) {
        expect(await get(w, path)).toEqual({ status: 404, body: { error: 'notFound' } })
      }
    }
  })

  it('with connector.includeLocalOnly, a local only chat is read and marked; the excluded and the own stay out', async () => {
    const w = await ready(SAMPLE, { config: OPEN })
    for (const path of EVERY_READ) {
      const said = JSON.stringify((await get(w, path)).body)
      expect(said).toContain('Clinic Test')
      for (const secret of ['Hidden', 'hidden', 'Myself', 'own notes', HIDDEN, ME]) expect(said).not.toContain(secret)
    }
    const { body } = await get(w, `messages?${chat(CLINIC)}`)
    expect(texts(body)).toEqual(['needle from the clinic'])
    expect(body.chats).toEqual([expect.objectContaining({ id: CLINIC, localOnly: true })])
  })

  it('a mark of the account applies to the next request, and an account cannot open the local only chats', async () => {
    const w = await ready(SAMPLE)
    const file = w.h.accountOf('alpha').configFile
    writeFileSync(file, JSON.stringify({ excludePatterns: [`id:${ANA}`] }))
    expect((await get(w, 'chats')).body).toMatchObject({ total: 0, items: [] })
    writeFileSync(file, JSON.stringify({ connector: { includeLocalOnly: true } }))
    expect(await get(w, 'chats')).toEqual({ status: 422, body: { error: 'invalidConfig' } })
  })
})

describe('GET .../reader/chats (RF-84)', () => {
  it('counts the messages of the range and the unanswered ones, newest chat first', async () => {
    const w = await ready([
      { chat: ANA, text: 'old', at: T - 48 * HOUR },
      { chat: ANA, text: 'answered', at: T },
      { chat: ANA, text: 'my answer', at: T + 1, fromMe: true },
      { chat: BETO, text: 'one', at: T + 2 },
      { chat: BETO, text: 'two', at: T + 3 },
    ])
    const { body } = await get(w, 'chats?since=2026-11-17')
    expect(body).toMatchObject({ total: 2, timezone: 'UTC' })
    expect(body.items).toEqual([
      expect.objectContaining({ id: BETO, messages: 2, unanswered: 2, lastMessageAt: T + 3, localOnly: false }),
      expect.objectContaining({ id: ANA, messages: 2, unanswered: 0 }),
    ])
    expect(names((await get(w, 'chats?state=unanswered')).body)).toEqual(['Beto Test - ( +9912465397241 )'])
    expect((await get(w, 'chats?since=2026-11-18')).body.total).toBe(0)
    expect((await get(w, 'chats?q=BETO')).body.total).toBe(1)
    expect((await get(w, 'chats?limit=1&offset=1')).body).toMatchObject({ total: 2, items: [{ id: ANA }] })
  })

  it('filters by unread', async () => {
    const w = await ready(SAMPLE)
    expect((await get(w, 'chats?state=unread')).body.total).toBe(0)
    const runtime = w.h.runtime('alpha')
    runtime.db.prepare("UPDATE conversations SET unread_kind = 'count', unread_count = 2").run()
    runtime.close()
    expect((await get(w, 'chats?state=unread')).body).toMatchObject({ total: 1, items: [{ id: ANA }] })
  })
})

describe('GET .../reader/messages (RF-84)', () => {
  it('gives the message as it was written: who, when, the quote and the transcript', async () => {
    const w = await ready([
      { chat: GROUP, text: 'the original', sender: ANA },
      { chat: ANA, text: null, kind: 'audio', transcript: 'what the audio says' },
      { chat: GROUP, text: 'a reply', fromMe: true, quoted: 'the original' },
      { chat: GROUP, text: 'not shown', kind: 'other' },
    ])
    const { body } = await get(w, 'messages')
    expect(body.messages).toEqual([
      expect.objectContaining({ chat: GROUP, at: T, fromMe: false, sender: 'Ana Test', text: 'the original' }),
      expect.objectContaining({ chat: ANA, kind: 'audio', text: null, transcript: 'what the audio says' }),
      expect.objectContaining({
        fromMe: true,
        sender: null,
        reply: { kind: 'text', text: 'the original', fromStatus: false },
      }),
    ])
    expect(body.nextCursor).toBeNull()
  })

  it('pages both ways without losing or repeating, also with equal timestamps', async () => {
    const w = await ready(Array.from({ length: 7 }, (_, n) => ({ chat: n % 2 ? ANA : BETO, text: `${n}`, at: T })))
    const all = ['0', '1', '2', '3', '4', '5', '6']
    for (const order of ['oldest', 'newest']) {
      const pages: string[][] = []
      let cursor: string | null = ''
      while (cursor !== null) {
        const { body }: { body: Record<string, unknown> } = await get(
          w,
          `messages?limit=3&order=${order}&cursor=${cursor}`,
        )
        pages.push(texts(body))
        cursor = body.nextCursor as string | null
      }
      expect(pages.map((p) => p.length)).toEqual([3, 3, 1])
      expect((order === 'newest' ? pages.reverse() : pages).flat()).toEqual(all)
    }
  })

  it('gives only what is unread, from the first unread message of each chat on (RF-31)', async () => {
    const w = await ready([
      { chat: ANA, text: 'read' },
      { chat: ANA, text: 'unread 1' },
      { chat: BETO, text: 'nothing unread here' },
      { chat: GROUP, text: 'before the mark', sender: BETO },
      { chat: GROUP, text: 'marked by hand', sender: BETO },
      { chat: ANA, text: 'unread 2' },
      { chat: CLINIC, text: 'private' },
      { chat: HIDDEN, text: 'excluded' },
    ])
    const runtime = w.h.runtime('alpha')
    const mark = runtime.db.prepare('UPDATE conversations SET unread_kind = ?, unread_count = ? WHERE id = ?')
    for (const id of [ANA, CLINIC, HIDDEN]) mark.run('count', 2, id)
    mark.run('count', 0, BETO)
    mark.run('markedUnread', null, GROUP)
    runtime.close()

    const unread = ['unread 1', 'marked by hand', 'unread 2']
    expect(texts((await get(w, 'messages?state=unread')).body)).toEqual(unread)
    expect(texts((await get(w, `messages?state=unread&${chat(ANA)}`)).body)).toEqual(['unread 1', 'unread 2'])
    expect(texts((await get(w, `messages?state=unread&${chat(BETO)}`)).body)).toEqual([])
    expect((await get(w, `messages?state=unread&${chat(CLINIC)}`)).status).toBe(404)

    for (const order of ['oldest', 'newest']) {
      const found: string[] = []
      let cursor: string | null = ''
      while (cursor !== null) {
        const { body } = await get(w, `messages?state=unread&order=${order}&limit=1&cursor=${cursor}`)
        found.push(...texts(body))
        cursor = body.nextCursor as string | null
      }
      expect(found).toEqual(order === 'oldest' ? unread : unread.toReversed())
    }
  })

  it('leaves out of the unread ones a message already read, and joins with the last hours', async () => {
    const now = Date.now()
    const w = await ready([
      { chat: ANA, text: 'read on the phone', at: now - 6 * HOUR },
      { chat: ANA, text: 'unread, old', at: now - 5 * HOUR },
      { chat: ANA, text: 'unread, new', at: now - HOUR },
      { chat: BETO, text: 'read, new', at: now - HOUR + 1 },
    ])
    const runtime = w.h.runtime('alpha')
    runtime.db.prepare("UPDATE conversations SET unread_kind = 'count', unread_count = 3 WHERE id = ?").run(ANA)
    runtime.db.prepare("UPDATE messages SET read = 1 WHERE text = 'read on the phone'").run()
    runtime.close()
    expect(texts((await get(w, 'messages?state=unread')).body)).toEqual(['unread, old', 'unread, new'])
    expect(texts((await get(w, 'messages?state=unread&hours=3')).body)).toEqual(['unread, new'])
    expect(texts((await get(w, 'messages?hours=3')).body)).toEqual(['unread, new', 'read, new'])
    expect(names((await get(w, 'chats?hours=3')).body)).toHaveLength(2)
  })

  it('ends a page before the most characters, but always gives one message', async () => {
    const long = 'x'.repeat(900)
    const w = await ready([
      { chat: ANA, text: 'y'.repeat(5_000) },
      { chat: ANA, text: long },
      { chat: ANA, text: long },
    ])
    const first = (await get(w, 'messages?maxChars=1000')).body
    expect(first.messages).toHaveLength(1)
    const second = (await get(w, `messages?maxChars=1000&cursor=${first.nextCursor}`)).body
    expect(texts(second)).toEqual([long])
    expect((await get(w, `messages?maxChars=1000&cursor=${second.nextCursor}`)).body.nextCursor).toBeNull()
  })

  it('refuses parameters that are not valid', async () => {
    const w = await ready(SAMPLE)
    for (const bad of [
      'cursor=abc',
      'since=yesterday',
      'until=2026-02-30',
      'order=random',
      'limit=-1',
      'days=x',
      'hours=x',
      'state=read',
    ]) {
      expect(await get(w, `messages?${bad}`)).toEqual({ status: 400, body: { error: 'invalidRequest' } })
    }
  })

  it('answers empty for an account with no database', async () => {
    const w = await world({ accounts: ['alpha'] })
    expect((await get(w, 'messages')).body).toMatchObject({ messages: [], nextCursor: null })
    expect((await get(w, 'chats')).body).toMatchObject({ total: 0, items: [] })
  })
})

describe('GET .../reader/search (RF-84)', () => {
  it('finds in texts and transcripts, without case or accents, with the messages around', async () => {
    const w = await ready([
      { chat: ANA, text: 'before' },
      { chat: BETO, text: 'of another chat' },
      { chat: ANA, text: 'La REUNIÓN es el jueves' },
      { chat: ANA, text: 'after' },
      { chat: BETO, text: null, kind: 'audio', transcript: 'reunion del jueves' },
    ])
    const { body } = await get(w, 'search?q=reunion%20jueves&context=1')
    const hits = body.hits as { message: { chat: string }; before: { text: string }[]; after: { text: string }[] }[]
    expect(hits.map((h) => h.message.chat)).toEqual([BETO, ANA])
    expect(hits[1]?.before.map((m) => m.text)).toEqual(['before'])
    expect(hits[1]?.after.map((m) => m.text)).toEqual(['after'])
    expect((await get(w, `search?q=reunion&${chat(ANA)}`)).body.hits).toHaveLength(1)
    expect((await get(w, 'search?q=%25')).body.hits).toEqual([])
    expect((await get(w, 'search?q=%20')).status).toBe(400)
  })

  it('pages from the newest back', async () => {
    const w = await ready(Array.from({ length: 3 }, (_, n) => ({ chat: ANA, text: `needle ${n}` })))
    const first = (await get(w, 'search?q=needle&limit=2&context=0')).body
    const second = (await get(w, `search?q=needle&limit=2&context=0&cursor=${first.nextCursor}`)).body
    const found = [first, second].flatMap((b) => (b.hits as { message: { text: string } }[]).map((h) => h.message.text))
    expect(found).toEqual(['needle 2', 'needle 1', 'needle 0'])
    expect(second.nextCursor).toBeNull()
  })
})

describe('GET .../reader/digests (RF-43, RF-84)', () => {
  function digest(w: World, providers: Record<string, number>): void {
    const runtime = w.h.runtime('alpha')
    const id = Number(
      runtime.db
        .prepare('INSERT INTO digests (since, until, created_at, text, summarized, failed) VALUES (1, 2, 3, ?, 1, 1)')
        .run('DIGEST-TEXT').lastInsertRowid,
    )
    runtime.db
      .prepare(
        `INSERT INTO digest_runs (trigger_kind, started_at, finished_at, outcome, summarized, failed, providers,
           failed_conversations, digest_id, since, until) VALUES ('manual', 1, 2, 'committed', 1, 1, ?, ?, ?, 1, 2)`,
      )
      .run(JSON.stringify(providers), JSON.stringify([{ id: CLINIC, name: 'Clinic Test', reason: 'failed' }]), id)
    runtime.close()
  }

  it('gives the text without the names of the chats that failed', async () => {
    const w = await ready([])
    digest(w, { 'claude-cli': 1 })
    const { body } = await get(w, 'digests/1')
    expect(body).toMatchObject({ id: 1, text: 'DIGEST-TEXT', withheld: false })
    expect(JSON.stringify([body, (await get(w, 'digests')).body])).not.toContain('Clinic')
    expect((await get(w, 'digests/9')).status).toBe(404)
  })

  it('withholds a digest a local provider had a part in, unless local only chats may go out', async () => {
    const closed = await ready([])
    digest(closed, { 'claude-cli': 3, ollama: 1 })
    expect((await get(closed, 'digests/1')).body).toMatchObject({ withheld: true, text: null })
    const open = await ready([], { config: OPEN })
    digest(open, { 'claude-cli': 3, ollama: 1 })
    expect((await get(open, 'digests/1')).body).toMatchObject({ withheld: false, text: 'DIGEST-TEXT' })
  })
})

describe('the requests of the connector (RF-43, RF-76, RF-84)', () => {
  const ask = { question: 'what is pending?', period: 'h24', selection: 'all', deliver: true }
  const recent = SAMPLE.map((line) => ({ ...line, at: Date.now() - HOUR }))

  async function askWith(config: Record<string, unknown>, local: boolean) {
    const answerer = Object.assign(new FakeAnswerer(), { local })
    const w = await ready(recent, { config, answerer })
    await w.host.start()
    await until(() => w.host.daemonOf('alpha') !== undefined, 'the unit')
    expect(await w.api('POST', '/api/accounts/alpha/reader/asks', ask)).toEqual({ status: 202, body: { id: 1 } })
    await until(async () => (await get(w, 'asks/1')).body.state === 'done', 'the answer')
    return { w, input: answerer.requests[0]?.input ?? '', body: (await get(w, 'asks/1')).body }
  }

  it('never sends the answer to WhatsApp, and leaves local only chats out even with a local provider', async () => {
    const { w, input, body } = await askWith(PRIVATE, true)
    expect(body).toMatchObject({ deliver: false, delivery: 'off', result: { chats: 1 } })
    // Not even how many were left out: that would tell that they exist.
    expect(JSON.stringify(body)).not.toContain('leftOutLocalOnly')
    expect(input).toContain('needle from ana')
    expect(input).not.toContain('clinic')
    expect(input).not.toContain('hidden')
    expect(w.h.connection.sent).toEqual([])
  })

  it('with the option on, an external provider still does not get them (RF-43)', async () => {
    expect((await askWith(OPEN, false)).input).not.toContain('clinic')
    expect((await askWith(OPEN, true)).input).toContain('clinic')
  })

  it('naming a closed chat in a request answers the same as one that does not exist', async () => {
    const { w } = await askWith(PRIVATE, true)
    for (const id of [CLINIC, HIDDEN, ME, '1@s.whatsapp.net']) {
      const chats = [`id:${ANA}`, `id:${id}`]
      expect(await w.api('POST', '/api/accounts/alpha/reader/asks', { ...ask, chats })).toEqual({
        status: 404,
        body: { error: 'notFound' },
      })
    }
    expect((await w.api('POST', '/api/accounts/alpha/reader/asks', { ...ask, chats: ['clinic'] })).status).toBe(400)
  })

  it('a running unit adds the marks and the own ids that only it knows', async () => {
    const { w } = await askWith(PRIVATE, true)
    const runtime = w.host.runtimeOf('alpha')
    if (runtime === undefined) throw new Error('not running')
    expect((await get(w, 'chats')).body.total).toBe(1)
    runtime.ownIds.set([ME, ANA])
    expect((await get(w, 'chats')).body.total).toBe(0)
    runtime.ownIds.set([ME])
    const { config } = runtime
    runtime.reconfigure({ ...config, digest: { ...config.digest, excludePatterns: [`id:${ANA}`] } })
    expect((await get(w, 'chats')).body.total).toBe(0)
    expect((await get(w, `messages?${chat(ANA)}`)).status).toBe(404)
  })

  it('does not give an answer that could read local only chats once the installation closes them', async () => {
    const { w } = await askWith(OPEN, true)
    expect((await get(w, 'asks/1')).status).toBe(200)
    writeFileSync(w.h.layout.configFile, JSON.stringify(PRIVATE))
    expect((await get(w, 'asks/1')).status).toBe(404)
  })

  it('does not show the requests made in the web', async () => {
    const { w } = await askWith(PRIVATE, true)
    await w.api('POST', '/api/accounts/alpha/ask', { ...ask, deliver: false })
    await until(() => w.eventsOf('ask').length === 2, 'the second answer')
    expect((await get(w, 'asks/2')).status).toBe(404)
  })
})

describe('POST .../reader/send (RF-85)', () => {
  const SENDING = { ...PRIVATE, connector: { sendMessages: true } }

  async function sender(config: Record<string, unknown> = SENDING, lines: readonly Line[] = SAMPLE) {
    const w = await ready(lines, { config })
    await w.host.start()
    await until(() => w.host.daemonOf('alpha') !== undefined, 'the unit')
    w.h.connection.emit({ state: 'connected' })
    const send = (body: unknown, token?: null) => w.api('POST', '/api/accounts/alpha/reader/send', body, token)
    return { w, send, sent: w.h.connection.sentToChats }
  }

  it('is off by default and behind the token, and an account cannot turn it on', async () => {
    const { w, send, sent } = await sender(PRIVATE)
    expect(await send({ chat: ANA, text: 'hola' })).toEqual({ status: 403, body: { error: 'sendingOff' } })
    expect((await send({ chat: ANA, text: 'hola' }, null)).status).toBe(401)
    writeFileSync(w.h.accountOf('alpha').configFile, JSON.stringify({ connector: { sendMessages: true } }))
    expect((await send({ chat: ANA, text: 'hola' })).status).toBe(422)
    expect(sent).toEqual([])
  })

  it('sends the text to a contact or a group named by id, whole name or number', async () => {
    const { send, sent } = await sender(SENDING, [...SAMPLE, { chat: GROUP, text: 'hi', fromMe: true }])
    for (const chat of [ANA, 'ana TEST', '+9911963367943', '+99 1196 3367943', 'Ana Test - ( +9911963367943 )']) {
      expect(await send({ chat, text: 'hola\n¿todo bien?' })).toMatchObject({
        status: 200,
        body: { chat: { id: ANA } },
      })
    }
    expect((await send({ chat: GROUP, text: 'hola' })).body).toMatchObject({
      chat: { id: GROUP, isGroup: true },
    })
    expect(sent.map((m) => m.to)).toEqual([ANA, ANA, ANA, ANA, ANA, GROUP])
    expect(sent[0]?.text).toBe('hola\n¿todo bien?')
  })

  it('sends nothing to a closed chat, a part of a name, a number with no chat, or without a text', async () => {
    const { send, sent } = await sender()
    for (const chat of [
      CLINIC,
      'Clinic Test',
      HIDDEN,
      'Hidden Test',
      'Myself',
      'Ana',
      'test',
      '+9900000000',
      '1@lid',
    ]) {
      expect(await send({ chat, text: 'hola' })).toEqual({ status: 404, body: { error: 'notFound' } })
    }
    for (const body of [
      undefined,
      { chat: ANA },
      { chat: ANA, text: ' ' },
      { chat: '', text: 'x' },
      { chat: ANA, text: 'x'.repeat(4_001) },
    ]) {
      expect((await send(body)).status).toBe(400)
    }
    expect(sent).toEqual([])
  })

  it('does not choose between two chats of the same name', async () => {
    const { w, send, sent } = await sender(SENDING, [...SAMPLE, { chat: BETO, text: 'hi' }])
    const runtime = w.h.runtime('alpha')
    runtime.db.prepare("UPDATE participants SET saved_name = 'Ana Test' WHERE id = ?").run(BETO)
    runtime.close()
    expect(await send({ chat: 'Ana Test', text: 'hola' })).toEqual({ status: 409, body: { error: 'ambiguousChat' } })
    expect(sent).toEqual([])
    expect((await send({ chat: BETO, text: 'hola' })).status).toBe(200)
  })

  it('a name other people chose is not enough: a push name, or the name of a group, even one the owner writes in', async () => {
    const { w, send, sent } = await sender(SENDING, [...SAMPLE, { chat: GROUP, text: 'hi', fromMe: true }])
    const runtime = w.h.runtime('alpha')
    runtime.db.prepare("UPDATE participants SET saved_name = NULL, public_name = 'Mum' WHERE id = ?").run(ANA)
    runtime.close()
    for (const chat of ['Mum', 'Group Test']) {
      expect(await send({ chat, text: 'hola' })).toEqual({ status: 409, body: { error: 'ambiguousChat' } })
    }
    expect(sent).toEqual([])
    // The number decides, whatever name is next to it.
    expect((await send({ chat: 'Mum - ( +9911963367943 )', text: 'hola' })).status).toBe(200)
    expect((await send({ chat: GROUP, text: 'hola' })).status).toBe(200)
  })

  it('a saved contact is not taken for a stranger, or a closed chat, that has the same name', async () => {
    for (const other of [BETO, HIDDEN]) {
      const { w, send, sent } = await sender(SENDING, [...SAMPLE, { chat: BETO, text: 'hi' }])
      writeFileSync(w.h.accountOf('alpha').configFile, JSON.stringify({ excludePatterns: [`id:${HIDDEN}`] }))
      const runtime = w.h.runtime('alpha')
      runtime.db.prepare("UPDATE participants SET saved_name = NULL, public_name = 'Ana Test' WHERE id = ?").run(other)
      runtime.close()
      expect(await send({ chat: 'Ana Test', text: 'hola' })).toEqual({ status: 409, body: { error: 'ambiguousChat' } })
      expect(sent).toEqual([])
    }
  })

  it('writes to the own chat, stored or not, without giving its number, and it still cannot be read', async () => {
    for (const lines of [SAMPLE, SAMPLE.filter((line) => line.chat !== ME)]) {
      const { w, send, sent } = await sender(SENDING, lines)
      const runtime = w.host.runtimeOf('alpha')
      await until(() => runtime?.identity.get() === ME, 'the account to be bound')
      for (const chat of ['me', ME, `+${ME.split('@')[0]}`]) {
        const reply = await send({ chat, text: 'note' })
        expect(reply).toEqual({
          status: 200,
          body: { chat: { id: 'me', name: 'me', isGroup: false, localOnly: false }, markedRead: null },
        })
      }
      expect(sent.map((m) => m.to)).toEqual([ME, ME, ME])
      expect((await get(w, `messages?${chat(ME)}`)).status).toBe(404)
      expect(JSON.stringify((await get(w, 'chats')).body)).not.toContain(ME)
    }
  })

  it('stops after 10 messages in 10 minutes', async () => {
    const { send, sent } = await sender()
    for (let n = 0; n < 10; n++) expect((await send({ chat: ANA, text: `${n}` })).status).toBe(200)
    expect(await send({ chat: ANA, text: 'one more' })).toEqual({ status: 429, body: { error: 'tooManyMessages' } })
    expect(sent).toHaveLength(10)
  })

  it('says when it is not connected and when it cannot know whether it was sent', async () => {
    const { w, send, sent } = await sender()
    w.h.connection.sendFails = true
    expect(await send({ chat: ANA, text: 'hola' })).toEqual({ status: 502, body: { error: 'sendUnconfirmed' } })
    w.h.connection.emit({ state: 'connecting' })
    expect(await send({ chat: ANA, text: 'hola' })).toEqual({ status: 409, body: { error: 'notRunning' } })
    expect(sent).toEqual([])
  })
})

describe('POST .../reader/read (RF-86)', () => {
  const MARKING = { ...PRIVATE, connector: { sendMessages: true, markRead: true } }

  async function marker(config: Record<string, unknown> = MARKING, lines: readonly Line[] = SAMPLE) {
    const w = await ready(lines, { config })
    await w.host.start()
    await until(() => w.host.daemonOf('alpha') !== undefined, 'the unit')
    w.h.connection.emit({ state: 'connected' })
    const post = (path: string, body: unknown, token?: null) =>
      w.api('POST', `/api/accounts/alpha/reader/${path}`, body, token)
    const sql = (text: string, ...args: (string | number)[]) => {
      const runtime = w.h.runtime('alpha')
      runtime.db.prepare(text).run(...args)
      runtime.close()
    }
    const unreadOf = async (id: string) =>
      ((await get(w, 'chats')).body.items as { id: string; unread: unknown }[]).find((c) => c.id === id)?.unread
    return { w, post, sql, unreadOf, marked: w.h.connection.markedRead }
  }
  const THREE: readonly Line[] = [
    { chat: ANA, text: 'one' },
    { chat: ANA, text: 'two' },
    { chat: ANA, text: 'mine', fromMe: true },
    { chat: ANA, text: 'three' },
  ]

  it('is off by default and behind the token, for the sending too', async () => {
    const { post, marked } = await marker({ ...PRIVATE, connector: { sendMessages: true } })
    expect(await post('read', { chat: ANA })).toEqual({ status: 403, body: { error: 'markReadOff' } })
    expect((await post('read', { chat: ANA }, null)).status).toBe(401)
    expect((await post('send', { chat: ANA, text: 'hola' })).body.markedRead).toBeNull()
    expect(marked).toEqual([])
  })

  it('marks the unread messages of others, on the phone and here', async () => {
    const { post, sql, unreadOf, marked } = await marker(MARKING, THREE)
    sql("UPDATE conversations SET unread_kind = 'count', unread_count = 2 WHERE id = ?", ANA)
    expect(await post('read', { chat: 'ana test' })).toMatchObject({ status: 200, body: { chat: { id: ANA } } })
    expect(marked).toEqual([
      [
        { id: 'm3', chat: ANA, sender: null },
        { id: 'm1', chat: ANA, sender: null },
      ],
    ])
    expect(await unreadOf(ANA)).toEqual({ kind: 'count', count: 0 })
  })

  it('marks the newest one even when nothing counts as unread here: the phone may not know', async () => {
    const { post, marked } = await marker(MARKING, THREE)
    await post('read', { chat: ANA })
    expect(marked).toEqual([[{ id: 'm3', chat: ANA, sender: null }]])
  })

  it('names the chat and the author as WhatsApp wrote them, or by the LID that is known', async () => {
    const { w, post, sql, marked } = await marker(MARKING, [...THREE, { chat: GROUP, text: 'hi', sender: BETO }])
    w.h.connection.aliasPairs.push([ANA, '99900000001@lid'], [BETO, '99900000002@lid'])
    await post('read', { chat: ANA })
    await post('read', { chat: GROUP })
    sql("UPDATE messages SET key_chat = ?, key_sender = '99900000003@lid' WHERE id = 'm4'", GROUP)
    await post('read', { chat: GROUP })
    expect(marked.map((keys) => keys[0])).toEqual([
      { id: 'm3', chat: '99900000001@lid', sender: null },
      { id: 'm4', chat: GROUP, sender: '99900000002@lid' },
      { id: 'm4', chat: GROUP, sender: '99900000003@lid' },
    ])
  })

  it('marks nothing of a closed chat, the own one, or one that is not sure', async () => {
    const { post, marked } = await marker(MARKING, [...SAMPLE, { chat: GROUP, text: 'hi' }])
    for (const chat of [CLINIC, HIDDEN, 'Hidden Test', ME, 'me', 'Ana']) {
      expect(await post('read', { chat })).toEqual({ status: 404, body: { error: 'notFound' } })
    }
    expect((await post('read', { chat: 'Group Test' })).status).toBe(409)
    expect((await post('read', {})).status).toBe(400)
    expect(marked).toEqual([])
  })

  it('sending marks the chat, unless asked not to, and never the own one', async () => {
    const { w, post, marked } = await marker(MARKING, THREE)
    expect((await post('send', { chat: ANA, text: 'x', markRead: false })).body.markedRead).toBeNull()
    expect((await post('send', { chat: 'me', text: 'x' })).body.markedRead).toBeNull()
    expect((await post('send', { chat: ANA, text: 'x', markRead: 1 })).status).toBe(400)
    expect(marked).toEqual([])
    expect((await post('send', { chat: ANA, text: 'x' })).body.markedRead).toBe(true)
    expect(marked).toHaveLength(1)
    w.h.connection.markFails = true
    expect(await post('send', { chat: ANA, text: 'x' })).toMatchObject({ status: 200, body: { markedRead: false } })
    expect(await post('read', { chat: ANA })).toEqual({ status: 502, body: { error: 'markUnconfirmed' } })
    w.h.connection.sendFails = true
    w.h.connection.markFails = false
    expect((await post('send', { chat: ANA, text: 'x' })).status).toBe(502)
    expect(marked).toHaveLength(1)
  })

  it('says when it is not connected, and stops after 60 chats in 10 minutes', async () => {
    const { w, post } = await marker()
    for (let n = 0; n < 60; n++) expect((await post('read', { chat: ANA })).status).toBe(200)
    expect(await post('read', { chat: ANA })).toEqual({ status: 429, body: { error: 'tooManyMarks' } })
    const other = await marker()
    other.w.h.connection.emit({ state: 'connecting' })
    expect(await other.post('read', { chat: ANA })).toEqual({ status: 409, body: { error: 'notRunning' } })
    expect(w.h.connection.markedRead).toHaveLength(60)
  })
})
