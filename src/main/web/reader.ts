import { lastUsefulOwn, pickUnanswered } from '../../domain/ask-selection.js'
import { isExcluded } from '../../domain/exclusion.js'
import { localInstant } from '../../domain/local-time.js'
import { findMassTexts } from '../../domain/mass.js'
import type { Message, UnreadState } from '../../domain/model.js'
import { contactLabel, labelName, resolveConversationName, senderLabel } from '../../domain/names.js'
import { foldText, searchTerms } from '../../domain/text-search.js'
import { getCatalog, type WebErrorCode } from '../../infrastructure/i18n/index.js'
import { OLLAMA_PROVIDER } from '../../infrastructure/llm/ollama-summarizer.js'
import {
  type Database,
  type DigestRun,
  type IncomingMessage,
  type MessagePosition,
  type ReadableChat,
  SqliteAccountIdentity,
  SqliteDigestRuns,
  SqliteMessageReader,
} from '../../infrastructure/persistence/sqlite/index.js'
import { HttpError, type Route } from '../../interfaces/http/router.js'
import { type AppConfig, DEFAULT_CONNECTOR, loadEffectiveConfig } from '../config/config.js'
import { accountLayoutOf } from '../installation/paths.js'
import { askRefusal, parseAskRequest } from './ask.js'
import type { AskService } from './ask-service.js'
import { databaseAccess } from './database.js'
import { type AccountRoutesSource, knownAccount } from './routes.js'

export interface ReaderRoutesSource extends AccountRoutesSource {
  readonly asks: AskService
}

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
/** The most chats a request can name. */
const MAX_CHATS = 20
const CHAT_STATES = ['all', 'unread', 'unanswered'] as const
type ChatState = (typeof CHAT_STATES)[number]
/** How many of the owner's own messages are looked at to find the last one that answers something. */
const OWN_LOOKBACK = 50
/** How many messages of a chat are looked at to count the unanswered ones. */
const MAX_PENDING_LOOK = 1_000

/** A chat the connector may read, already named. */
interface OpenChat extends ReadableChat {
  readonly id: string
  /** As the digest names it: what the privacy patterns and the search by name look at. */
  readonly resolved: string
  readonly label: string
  readonly localOnly: boolean
}

/** The longest message that can be sent to a chat, in characters. */
const MAX_SEND_CHARS = 4_000
/**
 * How many messages an account can send to chats in a window (RF-85). A person answering does not reach it; an assistant
 * that a message fooled, or that repeats itself, does. Many messages in a row is also what gets a number banned.
 */
export const SEND_LIMIT = 10
export const SEND_WINDOW_MS = 600_000
/** How many chats an account can mark as read in the same window (RF-86). */
export const MARK_READ_LIMIT = 60
/** The most messages of a chat that are marked one by one: reading a message already means having read the ones before. */
const MAX_MARKED = 100

/** A chat of the account, and whether the connector may read it. A closed one never leaves this file. */
interface NamedChat extends OpenChat {
  readonly open: boolean
}

const hasUnread = (unread: UnreadState): boolean =>
  unread.kind === 'markedUnread' || (unread.kind === 'count' && unread.count > 0)

/**
 * What the connector for an assistant reads (RF-84): the chats, their messages as they were written, a search over them,
 * the digests and the requests of the "Ask" tab. The assistant is NOT on this machine, so these routes decide what leaves:
 *
 * - an excluded chat (RF-14) and the owner's own chat are never read, named or counted;
 * - a "local only" chat (RF-43) is treated the same, unless the installation sets `connector.includeLocalOnly`; then it
 *   goes out marked `localOnly`, so the assistant knows it is sensitive;
 * - a message can be sent only to one of those same chats or to the own one, and only with `connector.sendMessages` (RF-85);
 * - a chat can be marked as read only if it is one of those same chats, and only with `connector.markRead` (RF-86);
 * - everything reads through `openChats`, so there is one place to get this right;
 * - the privacy lists are read from the files on every request: a mark applies to the next one.
 *
 * Behind the token like the rest of the web, and nothing of what it answers goes in an event or a log.
 *
 * The same reading is there twice. `restricted-reader` is for an assistant that registered itself (RF-87): whatever the
 * installation turned on in `connector`, there it is off, except sending, and the route that marks does not exist. Neither do
 * the digests, whose text may name a chat that was closed after they were written. It is another
 * path, and not a parameter, so a daemon that does not know it answers 404 instead of giving more than it should.
 */
export function readerRoutes(source: ReaderRoutesSource): Route[] {
  const sends = new Map<string, number[]>()
  return [
    ...routesOf(source, false, sends),
    ...routesOf(source, true, sends)
      .filter((route) => !FULL_ONLY_ROUTES.has(route.path))
      .map((route) => ({ ...route, path: route.path.replace('/reader/', '/restricted-reader/') })),
  ]
}

const SEND_ROUTE = '/api/accounts/:id/reader/send'
const READ_ROUTE = '/api/accounts/:id/reader/read'
const DIGESTS_ROUTE = '/api/accounts/:id/reader/digests'
const DIGEST_ROUTE = '/api/accounts/:id/reader/digests/:runId'
/** The routes a restricted reader does not have. */
const FULL_ONLY_ROUTES: ReadonlySet<string> = new Set([READ_ROUTE, DIGESTS_ROUTE, DIGEST_ROUTE])
/** How many questions a restricted reader can ask in the window: they use the model and the history of the owner. */
export const RESTRICTED_ASK_LIMIT = 10

/**
 * `restricted`: the options of `connector` count as turned off, except `sendMessages`. `sends`: when the latest messages to
 * chats were tried, by account, whoever asked (RF-85). Only in memory: a restart starts it again.
 */
function routesOf(source: ReaderRoutesSource, restricted: boolean, sends: Map<string, number[]>): Route[] {
  const { host, ctx, asks } = source
  const withDatabase = databaseAccess(source)
  /**
   * The requests started from here, and whether each one could read the "local only" chats: the others may have, with a
   * local provider. By account and when it was created, so one made again under the same id starts with none.
   */
  const started = new Map<string, Map<number, boolean>>()
  /** Like `sends`, for the chats marked as read on request. */
  const marks = new Map<string, number[]>()
  /** The same for the questions of a restricted reader. */
  const questions = new Map<string, number[]>()
  /** The privacy lists each question of a restricted reader was made with. */
  const askedWith = new Map<string, string>()
  const privacyOf = (config: AppConfig): string =>
    JSON.stringify([config.digest.excludePatterns, config.localOnlyPatterns].map((list) => [...new Set(list)].sort()))
  const accountKey = (id: string): string =>
    `${id} ${source.installation.accounts().find((row) => row.id === id)?.createdAt ?? ''}`

  /** Counts one more action of the account in the window, before it is done, so requests at the same time count too. */
  function countAction(log: Map<string, number[]>, id: string, limit: number, code: WebErrorCode): void {
    const now = Date.now()
    const recent = (log.get(accountKey(id)) ?? []).filter((at) => now - at < SEND_WINDOW_MS)
    if (recent.length >= limit) throw new HttpError(429, code)
    log.set(accountKey(id), [...recent, now])
  }

  /**
   * What to mark so that a chat ends up read: the messages that count as unread, and at least the newest one. The count can
   * be 0 here while the phone still shows the chat as unread, after an answer sent from this program.
   */
  function toMark(db: Database, chat: OpenChat): readonly IncomingMessage[] {
    const unread = chat.unread.kind === 'count' ? chat.unread.count : 0
    return new SqliteMessageReader(db).lastIncoming(chat.id, Math.min(MAX_MARKED, Math.max(1, unread)))
  }

  async function configOf(id: string): Promise<AppConfig> {
    const loaded = await loadEffectiveConfig(ctx.layout.configFile, accountLayoutOf(ctx.layout, id).configFile)
    if (!loaded.ok) throw new HttpError(422, 'invalidConfig')
    const { sendMessages } = loaded.value.connector
    const config = restricted ? { ...loaded.value, connector: { ...DEFAULT_CONNECTOR, sendMessages } } : loaded.value
    // The running unit can know marks the file does not have yet (an id of the person learned since, not written).
    const live = host.runtimeOf(id)?.config
    if (live === undefined) return config
    return {
      ...config,
      localOnlyPatterns: [...config.localOnlyPatterns, ...live.localOnlyPatterns],
      digest: {
        ...config.digest,
        excludePatterns: [...config.digest.excludePatterns, ...live.digest.excludePatterns],
      },
    }
  }

  /** Every chat of the account, closed ones included: only to know whether a name is shared (`recipientOf`). */
  function allChats(db: Database, id: string, config: AppConfig): readonly NamedChat[] {
    const labels = { unnamedGroup: getCatalog(config.language).unnamedGroup }
    const own = new Set(host.runtimeOf(id)?.ownIds.get() ?? [])
    const bound = new SqliteAccountIdentity(db).get()
    if (bound !== null) own.add(bound)
    return new SqliteMessageReader(db).chats().map((chat) => {
      const { conversation, participant } = chat
      const resolved = resolveConversationName(conversation, participant, labels).name
      const closed = own.has(conversation.id) || isExcluded(config.digest.excludePatterns, conversation.id, resolved)
      const localOnly = isExcluded(config.localOnlyPatterns, conversation.id, resolved)
      const open = !closed && (!localOnly || config.connector.includeLocalOnly)
      const label = contactLabel(conversation, participant, labels)
      return { ...chat, id: conversation.id, resolved, label, localOnly, open }
    })
  }

  const openChats = (db: Database, id: string, config: AppConfig): readonly OpenChat[] =>
    allChats(db, id, config).filter((chat) => chat.open)

  /** The chats of a request: the ones it names by id, or all. One that is not open is a 404, whatever the reason. */
  function chosen(open: readonly OpenChat[], ids: readonly string[]): readonly OpenChat[] {
    const wanted = new Set(ids.filter((chat) => chat !== ''))
    if (wanted.size === 0) return open
    if (wanted.size > MAX_CHATS) throw new HttpError(400, 'invalidRequest')
    const found = open.filter((chat) => wanted.has(chat.id))
    if (found.length !== wanted.size) throw new HttpError(404, 'notFound')
    return found
  }

  const chatView = (chat: OpenChat) => ({
    id: chat.id,
    name: chat.label,
    isGroup: chat.conversation.isGroup,
    localOnly: chat.localOnly,
  })

  /** Writes messages for the answer, with the name of who wrote each one. */
  function messageViews(db: Database, messages: readonly Message[]) {
    const ids = messages.flatMap((m) => (m.senderId === null ? [] : [m.senderId]))
    const people = new SqliteMessageReader(db).people(ids)
    return messages.map((m) => {
      const person = m.senderId === null ? null : (people.get(m.senderId) ?? null)
      return {
        id: m.id,
        chat: m.conversationId,
        at: m.timestamp,
        fromMe: m.fromMe,
        // The name is chosen by its owner: cleaned, so it cannot fake a line or the number of someone else.
        sender: m.fromMe ? null : labelName(senderLabel(m, person, { ownerLabel: '' })) || (m.senderAddress ?? '?'),
        kind: m.kind,
        text: m.text,
        transcript: m.transcript,
        ...(m.reply === undefined ? {} : { reply: m.reply }),
      }
    })
  }

  return [
    {
      method: 'GET',
      path: '/api/accounts/:id/reader/chats',
      handler: async ({ params, query }) => {
        const id = knownAccount(source, params)
        const limit = intParam(query, 'limit', 50, 1, 200)
        const offset = intParam(query, 'offset', 0, 0)
        const state = (query.get('state') ?? 'all') as ChatState
        if (!CHAT_STATES.includes(state)) throw new HttpError(400, 'invalidRequest')
        const config = await configOf(id)
        const range = rangeParam(query, config.timezone)
        const terms = searchTerms((query.get('q') ?? '').slice(0, 200))
        const found = await withDatabase(id, (db) => {
          const open = openChats(db, id, config)
          const reader = new SqliteMessageReader(db)
          const counts = reader.counts({ chats: open.map((chat) => chat.id), ...range })
          const mass = findMassTexts(reader.ownTexts())
          /** The same rule as "unanswered" in Ask, over the messages of the range. */
          const pendingOf = (chat: OpenChat): number => {
            const own = reader.lastOwn(chat.id, OWN_LOOKBACK)
            const lastOwn = lastUsefulOwn(own, mass)
            const from = lastOwn === undefined ? 0 : Math.min(range.since, lastOwn)
            const messages = reader
              .messages(
                { chats: [chat.id], since: from, until: range.until },
                { newestFirst: true, limit: MAX_PENDING_LOOK },
              )
              .map((row) => row.message)
              .reverse()
            return pickUnanswered(chat.conversation.isGroup, messages, own, mass, range.since).messages.length
          }
          const matching = open.filter((chat) => {
            if (range.bounded && !counts.has(chat.id)) return false
            if (state === 'unread' && !hasUnread(chat.unread)) return false
            const name = foldText(`${chat.resolved} ${chat.conversation.address} ${chat.id}`)
            return terms.every((term) => name.includes(term))
          })
          const items = []
          let total = 0
          for (const chat of matching) {
            // Only what is shown is counted, unless the count is what decides whether it is shown.
            const inPage: boolean = total >= offset && items.length < limit
            const unanswered: number = state === 'unanswered' || inPage ? pendingOf(chat) : 0
            if (state === 'unanswered' && unanswered === 0) continue
            total++
            if (!inPage) continue
            items.push({
              ...chatView(chat),
              lastMessageAt: chat.lastMessageAt,
              messages: counts.get(chat.id) ?? 0,
              unread: chat.unread,
              unanswered,
            })
          }
          return { total, items }
        })
        return { body: { total: 0, items: [], ...(await found), timezone: config.timezone } }
      },
    },
    {
      method: 'GET',
      path: '/api/accounts/:id/reader/messages',
      handler: async ({ params, query }) => {
        const id = knownAccount(source, params)
        const limit = intParam(query, 'limit', 200, 1, 1_000)
        const maxChars = intParam(query, 'maxChars', 60_000, 1_000, 120_000)
        const order = query.get('order') ?? 'oldest'
        if (order !== 'oldest' && order !== 'newest') throw new HttpError(400, 'invalidRequest')
        const state = query.get('state') ?? 'all'
        if (state !== 'all' && state !== 'unread') throw new HttpError(400, 'invalidRequest')
        const after = cursorParam(query)
        const config = await configOf(id)
        const range = rangeParam(query, config.timezone)
        const found = await withDatabase(id, (db) => {
          const chats = chosen(openChats(db, id, config), query.getAll('chat'))
          const reader = new SqliteMessageReader(db)
          const starts = chats.flatMap((chat) => {
            const start = state === 'unread' ? reader.unreadStart(chat.id, chat.unread) : null
            return start === null ? [] : [{ chat: chat.id, ...start }]
          })
          const rows = reader.messages(
            { chats: chats.map((chat) => chat.id), ...range },
            {
              newestFirst: order === 'newest',
              limit: limit + 1,
              ...(after === undefined ? {} : { after }),
              ...(state === 'unread' ? { starts } : {}),
            },
          )
          // The page ends at `limit` messages or before `maxChars` characters, but it always has at least one message.
          let chars = 0
          let size = 0
          for (const { message } of rows.slice(0, limit)) {
            chars +=
              (message.text?.length ?? 0) + (message.transcript?.length ?? 0) + (message.reply?.text?.length ?? 0)
            if (size > 0 && chars > maxChars) break
            size++
          }
          const page = rows.slice(0, size)
          const last = page.at(-1)
          // Whatever the direction of the pages, each one reads from the oldest to the newest.
          const messages = page.map((row) => row.message)
          const cursors = page.map(cursorOf)
          if (order === 'newest') {
            messages.reverse()
            cursors.reverse()
          }
          const present = new Set(messages.map((m) => m.conversationId))
          return {
            chats: chats.filter((chat) => present.has(chat.id)).map(chatView),
            messages: messageViews(db, messages).map((view, n) => ({ ...view, cursor: cursors[n] })),
            nextCursor: rows.length > size && last !== undefined ? cursorOf(last) : null,
          }
        })
        return { body: { chats: [], messages: [], nextCursor: null, ...(await found), timezone: config.timezone } }
      },
    },
    {
      method: 'GET',
      path: '/api/accounts/:id/reader/search',
      handler: async ({ params, query }) => {
        const id = knownAccount(source, params)
        const limit = intParam(query, 'limit', 20, 1, 50)
        const context = intParam(query, 'context', 2, 0, 5)
        const terms = searchTerms((query.get('q') ?? '').slice(0, 200))
        if (terms.length === 0) throw new HttpError(400, 'emptyQuestion')
        const after = cursorParam(query)
        const config = await configOf(id)
        const range = rangeParam(query, config.timezone)
        const found = await withDatabase(id, (db) => {
          const chats = chosen(openChats(db, id, config), query.getAll('chat'))
          const rows = new SqliteMessageReader(db).search({ chats: chats.map((chat) => chat.id), ...range }, terms, {
            limit: limit + 1,
            context,
            ...(after === undefined ? {} : { after }),
          })
          const page = rows.slice(0, limit)
          const last = page.at(-1)
          const present = new Set(page.map((hit) => hit.message.conversationId))
          const hits = []
          for (const hit of page) {
            const [message] = messageViews(db, [hit.message])
            hits.push({
              cursor: cursorOf(hit),
              message,
              before: messageViews(db, hit.before),
              after: messageViews(db, hit.after),
            })
          }
          return {
            chats: chats.filter((chat) => present.has(chat.id)).map(chatView),
            hits,
            nextCursor: rows.length > limit && last !== undefined ? cursorOf(last) : null,
          }
        })
        return { body: { chats: [], hits: [], nextCursor: null, ...(await found), timezone: config.timezone } }
      },
    },
    {
      method: 'GET',
      path: DIGESTS_ROUTE,
      handler: async ({ params, query }) => {
        const id = knownAccount(source, params)
        const limit = intParam(query, 'limit', 20, 1, 100)
        const offset = intParam(query, 'offset', 0, 0)
        const config = await configOf(id)
        const page = await withDatabase(id, (db) => new SqliteDigestRuns(db).list(limit, offset))
        const items = (page?.items ?? []).map((run) => digestView(run, config))
        return { body: { total: page?.total ?? 0, items, timezone: config.timezone } }
      },
    },
    {
      method: 'GET',
      path: DIGEST_ROUTE,
      handler: async ({ params }) => {
        const id = knownAccount(source, params)
        const raw = params.runId ?? ''
        if (!/^\d{1,15}$/.test(raw)) throw new HttpError(404, 'notFound')
        const config = await configOf(id)
        const found = await withDatabase(id, (db) => {
          const runs = new SqliteDigestRuns(db)
          const run = runs.get(Number(raw))
          if (run === null) return null
          return { run, digest: run.digestId === null ? null : runs.digest(run.digestId) }
        })
        if (found === null) throw new HttpError(404, 'notFound')
        const view = digestView(found.run, config)
        return {
          body: { ...view, text: view.withheld ? null : (found.digest?.text ?? null), timezone: config.timezone },
        }
      },
    },
    {
      method: 'POST',
      path: '/api/accounts/:id/reader/asks',
      handler: async ({ params, body }) => {
        const id = knownAccount(source, params)
        const config = await configOf(id)
        // Read only: whatever the request says, the answer is never sent to WhatsApp.
        const input = parseAskRequest(
          typeof body === 'object' && body !== null && !Array.isArray(body) ? { ...body, deliver: false } : body,
        )
        // Only chats named by id, and only open ones: a closed one answers like one that does not exist.
        const ids = input.chats.map((chat) => {
          if (!chat.startsWith('id:')) throw new HttpError(400, 'invalidRequest')
          return chat.slice('id:'.length)
        })
        if (ids.length > 0) {
          const known = await withDatabase(id, (db) => chosen(openChats(db, id, config), ids).length)
          if (known === null) throw new HttpError(404, 'notFound')
        }
        // Ask uses the configuration of the running unit: a mark just written in the file has to count.
        await host.reloadConfig(id)
        if (restricted) countAction(questions, id, RESTRICTED_ASK_LIMIT, 'busy')
        const result = await asks.start(id, { ...input, withoutLocalOnly: !config.connector.includeLocalOnly })
        if (!result.ok) throw askRefusal(result.reason)
        const mine = started.get(accountKey(id)) ?? new Map<number, boolean>()
        started.set(accountKey(id), mine.set(result.id, config.connector.includeLocalOnly))
        if (restricted) askedWith.set(`${accountKey(id)} ${result.id}`, privacyOf(config))
        return { status: 202, body: { id: result.id } }
      },
    },
    {
      // RF-85: one text, now, to one chat that is open to the connector. Never a number the account has no chat with.
      method: 'POST',
      path: SEND_ROUTE,
      handler: async ({ params, body }) => {
        const id = knownAccount(source, params)
        const config = await configOf(id)
        if (!config.connector.sendMessages) throw new HttpError(403, 'sendingOff')
        const { chat: wanted, text, markRead } = (body ?? {}) as { chat?: unknown; text?: unknown; markRead?: unknown }
        if (typeof wanted !== 'string' || wanted.trim() === '') throw new HttpError(400, 'invalidRequest')
        if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_SEND_CHARS) {
          throw new HttpError(400, 'invalidRequest')
        }
        if (markRead !== undefined && typeof markRead !== 'boolean') throw new HttpError(400, 'invalidRequest')
        const found = await withDatabase(id, (db): Recipient | OwnRecipient => {
          const own = new SqliteAccountIdentity(db).get()
          if (own !== null && isOwnChat(own, wanted)) return { kind: 'own', id: own }
          return recipientOf(allChats(db, id, config), wanted)
        })
        if (found === null || found.kind === 'none') throw new HttpError(404, 'notFound')
        if (found.kind === 'unsure') throw new HttpError(409, 'ambiguousChat')
        const target = found.kind === 'own' ? found.id : found.chat.id

        countAction(sends, id, SEND_LIMIT, 'tooManyMessages')
        // Looked at before sending: what arrives after the message was not there to be read.
        const read =
          found.kind === 'own' || !config.connector.markRead || markRead === false
            ? null
            : { chat: found.chat, targets: (await withDatabase(id, (db) => toMark(db, found.chat))) ?? [] }
        const sent = await host.sendToChat(id, target, text)
        if (!sent.ok) {
          if (sent.error === 'unconfirmed') throw new HttpError(502, 'sendUnconfirmed')
          throw new HttpError(409, 'notRunning')
        }
        // The message is out: whatever happens with the mark is told, and is not a failure of the sending (RF-86).
        const marked =
          read === null
            ? null
            : read.targets.length === 0 || (await host.markRead(id, read.chat.conversation, read.targets)).ok
        // The own chat is named "me", without its number: the connector never gives it otherwise.
        const own = { id: OWN_CHAT, name: OWN_CHAT, isGroup: false, localOnly: false }
        return { body: { chat: found.kind === 'own' ? own : chatView(found.chat), markedRead: marked } }
      },
    },
    {
      // RF-86: one chat, named like the one a message goes to. The own chat is not there: it is never read.
      method: 'POST',
      path: READ_ROUTE,
      handler: async ({ params, body }) => {
        const id = knownAccount(source, params)
        const config = await configOf(id)
        if (!config.connector.markRead) throw new HttpError(403, 'markReadOff')
        const { chat: wanted } = (body ?? {}) as { chat?: unknown }
        if (typeof wanted !== 'string' || wanted.trim() === '') throw new HttpError(400, 'invalidRequest')
        const found = await withDatabase(id, (db) => {
          const recipient = recipientOf(allChats(db, id, config), wanted)
          return { recipient, targets: recipient.kind === 'one' ? toMark(db, recipient.chat) : [] }
        })
        if (found === null || found.recipient.kind === 'none') throw new HttpError(404, 'notFound')
        if (found.recipient.kind === 'unsure') throw new HttpError(409, 'ambiguousChat')
        const { chat } = found.recipient
        if (found.targets.length > 0) {
          countAction(marks, id, MARK_READ_LIMIT, 'tooManyMarks')
          const marked = await host.markRead(id, chat.conversation, found.targets)
          if (!marked.ok) {
            if (marked.error === 'unconfirmed') throw new HttpError(502, 'markUnconfirmed')
            throw new HttpError(409, 'notRunning')
          }
        }
        return { body: { chat: chatView(chat) } }
      },
    },
    {
      method: 'GET',
      path: '/api/accounts/:id/reader/asks/:askId',
      handler: async ({ params }) => {
        const id = knownAccount(source, params)
        const askId = Number(params.askId)
        const withLocalOnly = started.get(accountKey(id))?.get(askId)
        const config = await configOf(id)
        const { connector, timezone } = config
        // An answer that could read "local only" chats is not given once the installation closes them.
        if (withLocalOnly === undefined || (withLocalOnly && !connector.includeLocalOnly)) {
          throw new HttpError(404, 'notFound')
        }
        // The answer may name a chat that was closed since it was asked for.
        if (restricted && askedWith.get(`${accountKey(id)} ${askId}`) !== privacyOf(config)) {
          throw new HttpError(404, 'notFound')
        }
        const ask = (await asks.list(id)).find((candidate) => candidate.id === askId)
        if (ask === undefined) throw new HttpError(404, 'notFound')
        if (ask.result === undefined || connector.includeLocalOnly) return { body: { ...ask, timezone } }
        // How many "local only" chats were left out would tell that they exist.
        const { leftOutLocalOnly: _hidden, ...result } = ask.result
        return { body: { ...ask, result, timezone } }
      },
    },
  ]
}

type Recipient =
  | { readonly kind: 'one'; readonly chat: OpenChat }
  | { readonly kind: 'none' }
  | { readonly kind: 'unsure' }

/** The own chat of the account: it can be written to, and still never read (RF-84, RF-85). */
interface OwnRecipient {
  readonly kind: 'own'
  readonly id: string
}
/** What names the own chat, besides its number and its id. */
const OWN_CHAT = 'me'

/** Whether a request means the account's own chat (`own` is its phone-number id). Its name is not enough: others can use it. */
function isOwnChat(own: string, wanted: string): boolean {
  const text = wanted.trim()
  if (text === own || text.toLowerCase() === OWN_CHAT) return true
  return /^\+?[\d\s().-]+$/.test(text) && text.replace(/\D/g, '') === own.split('@')[0]
}

const sameName = (text: string): string => foldText(text).replace(/\s+/g, ' ').trim()

/**
 * The chat a message is meant for (RF-85). An id or a number says it exactly. A name is a WHOLE name, without case or
 * accents ("Ana" must not reach "Mariana"), and only one that the owner can vouch for: other people choose their push name
 * and the subject of their groups, so somebody could call themselves "Mum" to get what was meant for her. So a name alone is
 * enough only for a saved contact, and when no other chat carries it. A group always needs its id: any member can rename it.
 *
 * `all` has the closed chats too: a name shared with one of them is `unsure`, the same answer as any other doubt, so it
 * does not tell that the closed chat exists. A name that only closed chats have is `none`.
 */
function recipientOf(all: readonly NamedChat[], wanted: string): Recipient {
  const open = all.filter((chat) => chat.open)
  const only = (chat: OpenChat | undefined): Recipient =>
    chat === undefined ? { kind: 'none' } : { kind: 'one', chat }
  const byId = open.find((chat) => chat.id === wanted.trim())
  if (byId !== undefined) return only(byId)

  // A number, alone or as the label of a contact ends ("Ana - ( +99... )"): the number decides, never the name.
  const written = /\( (\+\d+) \)$/.exec(wanted.trim())?.[1] ?? (/^\+?[\d\s().-]+$/.test(wanted) ? wanted : '')
  const digits = written.replace(/\D/g, '')
  if (digits.length >= 7) {
    const matches = open.filter((chat) => !chat.conversation.isGroup && chat.conversation.address === `+${digits}`)
    return matches.length > 1 ? { kind: 'unsure' } : only(matches[0])
  }

  const name = sameName(wanted)
  const matches = all.filter((chat) =>
    [chat.resolved, chat.participant?.savedName, chat.participant?.publicName, chat.conversation.name].some(
      (text) => text !== null && text !== undefined && sameName(text) === name,
    ),
  )
  const candidate = matches.find((chat) => chat.open)
  if (candidate === undefined) return { kind: 'none' }
  const vouched = !candidate.conversation.isGroup && sameName(candidate.participant?.savedName ?? '') === name
  return matches.length === 1 && vouched ? { kind: 'one', chat: candidate } : { kind: 'unsure' }
}

/**
 * A run without the names of its chats. The text of a digest cannot be split by chat, so one that a local provider had a
 * part in is withheld whole when "local only" chats must not go out: theirs could be in it.
 */
function digestView(run: DigestRun, config: AppConfig) {
  const withheld =
    !config.connector.includeLocalOnly &&
    config.localOnlyPatterns.length > 0 &&
    (run.providers[OLLAMA_PROVIDER] ?? 0) > 0
  return {
    id: run.id,
    startedAt: run.startedAt,
    since: run.since,
    until: run.until,
    outcome: run.outcome,
    error: run.error,
    summarized: run.summarized,
    failed: run.failed,
    hasText: run.digestId !== null,
    withheld,
  }
}

function intParam(query: URLSearchParams, name: string, fallback: number, min: number, max = 999_999_999): number {
  const value = query.get(name)
  if (value === null || value === '') return fallback
  if (!/^\d{1,9}$/.test(value)) throw new HttpError(400, 'invalidRequest')
  return Math.min(max, Math.max(min, Number(value)))
}

/** `hours` or `days` back from now, or `since` and `until` as local dates of the account (a date alone as `until` is that whole day). */
function rangeParam(query: URLSearchParams, timezone: string): { since: number; until: number; bounded: boolean } {
  const local = (name: string, edge: 'start' | 'end'): number | null => {
    const value = query.get(name)
    if (value === null || value === '') return null
    const instant = localInstant(value, timezone, edge)
    if (instant === null) throw new HttpError(400, 'invalidRequest')
    return instant
  }
  const days = query.get('days')
  if (days !== null && !/^\d{1,4}$/.test(days)) throw new HttpError(400, 'invalidRequest')
  const hours = query.get('hours')
  if (hours !== null && !/^\d{1,4}$/.test(hours)) throw new HttpError(400, 'invalidRequest')
  const back = hours !== null ? Number(hours) * HOUR_MS : days !== null ? Number(days) * DAY_MS : null
  const since = local('since', 'start') ?? (back === null ? null : Date.now() - back)
  const until = local('until', 'end')
  return { since: since ?? 0, until: until ?? Number.MAX_SAFE_INTEGER, bounded: since !== null || until !== null }
}

const cursorOf = (row: { seq: number; message: Message }): string => `${row.message.timestamp}.${row.seq}`

function cursorParam(query: URLSearchParams): MessagePosition | undefined {
  const value = query.get('cursor')
  if (value === null || value === '') return undefined
  const match = /^(\d{1,15})\.(\d{1,15})$/.exec(value)
  if (match === null) throw new HttpError(400, 'invalidRequest')
  return { timestamp: Number(match[1]), seq: Number(match[2]) }
}
