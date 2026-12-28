import type { OwnMessageText } from '../../../domain/mass.js'
import type { Conversation, Message, Participant, UnreadState } from '../../../domain/model.js'
import { matchesTerms } from '../../../domain/text-search.js'
import type { Database } from './database.js'
import { MESSAGE_COLUMNS, type MessageRow, toMessage } from './source.js'

/** A conversation with what is needed to name it and to say whether something happened in it. */
export interface ReadableChat {
  readonly conversation: Conversation
  readonly participant: Participant | null
  /** Epoch ms of the newest message, or null when it has none that is shown. */
  readonly lastMessageAt: number | null
  readonly unread: UnreadState
}

/** Where a message is in the order everything is read in: by time and, for the same time, as it was stored. */
export interface MessagePosition {
  readonly timestamp: number
  readonly seq: number
}

/** A chat, and the position its reading starts from. */
export interface ChatStart extends MessagePosition {
  readonly chat: string
}

export interface SequencedMessage {
  readonly seq: number
  readonly message: Message
}

export interface SearchHit extends SequencedMessage {
  /** The messages of the same chat around it, oldest first. */
  readonly before: readonly Message[]
  readonly after: readonly Message[]
}

/** A message somebody else wrote: its id and author, and the chat and author as the platform wrote them (null: not kept). */
export interface IncomingMessage {
  readonly id: string
  readonly senderId: string | null
  readonly keyChat: string | null
  readonly keySender: string | null
}

export interface ReadRange {
  /** The ONLY conversations that are read. An empty list reads nothing. */
  readonly chats: readonly string[]
  readonly since: number
  readonly until: number
}

export const MAX_SEARCH_CONTEXT = 5

interface ChatRow {
  id: string
  is_group: number
  name: string | null
  participant_id: string | null
  address: string
  unread_kind: string
  unread_count: number | null
  saved_name: string | null
  public_name: string | null
  last_at: number | null
}

type SequencedRow = MessageRow & { seq: number }

const sequenced = (row: SequencedRow): SequencedMessage => ({ seq: Number(row.seq), message: toMessage(row) })

const IN_RANGE = `conversation_id IN (SELECT value FROM json_each(?)) AND timestamp >= ? AND timestamp < ? AND kind <> 'other'`

/**
 * The messages of an account as they were written, for the connector (RF-84). Read only, and used by `main/` only (like
 * `SqliteConversationDirectory`, there is no port). It knows nothing of privacy: the caller says which chats are read.
 *
 * Every method is synchronous (it does not implement a port), so a caller can use it on a connection it closes right after.
 * It never logs: everything it returns is private.
 */
export class SqliteMessageReader {
  constructor(private readonly db: Database) {}

  /** Every conversation of the account, the one with the newest message first. */
  chats(): readonly ReadableChat[] {
    const rows = this.db
      .prepare(
        `SELECT c.id, c.is_group, c.name, c.participant_id, c.address, c.unread_kind, c.unread_count,
                p.saved_name, p.public_name,
                (SELECT m.timestamp FROM messages m WHERE m.conversation_id = c.id AND m.kind <> 'other'
                 ORDER BY m.timestamp DESC LIMIT 1) AS last_at
         FROM conversations c LEFT JOIN participants p ON p.id = c.participant_id
         ORDER BY last_at IS NULL, last_at DESC, c.id`,
      )
      .all() as unknown as ChatRow[]
    return rows.map((row) => ({
      conversation: {
        id: row.id,
        isGroup: row.is_group !== 0,
        name: row.name,
        participantId: row.participant_id,
        address: row.address,
      },
      participant:
        row.participant_id === null
          ? null
          : { id: row.participant_id, savedName: row.saved_name, publicName: row.public_name },
      lastMessageAt: row.last_at === null ? null : Number(row.last_at),
      unread:
        row.unread_kind === 'markedUnread'
          ? { kind: 'markedUnread' }
          : row.unread_kind === 'count' && row.unread_count !== null
            ? { kind: 'count', count: row.unread_count }
            : { kind: 'unknown' },
    }))
  }

  /** How many messages each chat has in the range. A chat with none is not in the map. */
  counts(range: ReadRange): ReadonlyMap<string, number> {
    const rows = this.db
      .prepare(`SELECT conversation_id AS id, COUNT(*) AS n FROM messages WHERE ${IN_RANGE} GROUP BY conversation_id`)
      .all(JSON.stringify(range.chats), range.since, range.until) as unknown as { id: string; n: number }[]
    return new Map(rows.map((row) => [row.id, Number(row.n)]))
  }

  /**
   * Up to `limit` messages of the range in the order they are read: from the oldest on, or from the newest back.
   * `after` continues past the last one of the previous page, in that same order. With `starts`, only the chats it has are
   * read, each one from its own position on.
   */
  messages(
    range: ReadRange,
    options: {
      readonly newestFirst: boolean
      readonly limit: number
      readonly after?: MessagePosition
      readonly starts?: readonly ChatStart[]
    },
  ): readonly SequencedMessage[] {
    const [direction, past] = options.newestFirst ? ['DESC', '<'] : ['ASC', '>']
    const { after, starts } = options
    const rows = this.db
      .prepare(
        `${
          starts === undefined
            ? ''
            : `WITH starts AS (SELECT value ->> 'chat' AS start_chat, value ->> 'timestamp' AS start_at,
                 value ->> 'seq' AS start_seq FROM json_each(?))`
        }
         SELECT seq, ${MESSAGE_COLUMNS} FROM messages
         ${starts === undefined ? '' : 'JOIN starts ON conversation_id = start_chat AND (timestamp, seq) >= (start_at, start_seq)'}
         WHERE ${IN_RANGE} ${after === undefined ? '' : `AND (timestamp, seq) ${past} (?, ?)`}
         ORDER BY timestamp ${direction}, seq ${direction} LIMIT ?`,
      )
      .all(
        ...(starts === undefined ? [] : [JSON.stringify(starts)]),
        JSON.stringify(range.chats),
        range.since,
        range.until,
        ...(after === undefined ? [] : [after.timestamp, after.seq]),
        options.limit,
      ) as unknown as SequencedRow[]
    return rows.map(sequenced)
  }

  /**
   * The messages of the range whose text or transcript has every term, the newest first. The text is compared in
   * JavaScript (SQLite folds only ASCII), one row at a time, and the reading stops at `limit`.
   */
  search(
    range: ReadRange,
    terms: readonly string[],
    options: { readonly limit: number; readonly context: number; readonly after?: MessagePosition },
  ): readonly SearchHit[] {
    const { after } = options
    const statement = this.db.prepare(
      `SELECT seq, ${MESSAGE_COLUMNS} FROM messages
       WHERE ${IN_RANGE} AND (text IS NOT NULL OR transcript IS NOT NULL)
         ${after === undefined ? '' : 'AND (timestamp, seq) < (?, ?)'}
       ORDER BY timestamp DESC, seq DESC`,
    )
    const args = [
      JSON.stringify(range.chats),
      range.since,
      range.until,
      ...(after === undefined ? [] : [after.timestamp, after.seq]),
    ]
    const found: SequencedMessage[] = []
    for (const row of statement.iterate(...args) as unknown as IterableIterator<SequencedRow>) {
      if (found.length >= options.limit) break
      if (matchesTerms(terms, [row.text, row.transcript])) found.push(sequenced(row))
    }
    const context = Math.min(MAX_SEARCH_CONTEXT, Math.max(0, options.context))
    return found.map((hit) => ({
      ...hit,
      before: context === 0 ? [] : this.around(hit, context, 'before'),
      after: context === 0 ? [] : this.around(hit, context, 'after'),
    }))
  }

  /** The owner's latest messages of a chat, the newest first. */
  lastOwn(conversationId: string, limit: number): readonly Message[] {
    const rows = this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE conversation_id = ? AND from_me = 1 AND kind <> 'other'
         ORDER BY timestamp DESC, seq DESC LIMIT ?`,
      )
      .all(conversationId, limit) as unknown as MessageRow[]
    return rows.map(toMessage)
  }

  /**
   * Where the unread part of a chat starts, by the rule of the digest (RF-31): of its latest incoming messages, as many as
   * the unread count, the oldest one that is not read. A chat marked as unread by hand has no count: its latest incoming
   * message. Null: nothing unread.
   */
  unreadStart(conversationId: string, unread: UnreadState): MessagePosition | null {
    const marked = unread.kind === 'markedUnread'
    const count = marked ? 1 : unread.kind === 'count' ? Math.max(0, unread.count) : 0
    const rows = this.db
      .prepare(
        `SELECT timestamp, seq, read FROM messages WHERE conversation_id = ? AND from_me = 0
         ORDER BY timestamp DESC, seq DESC LIMIT ?`,
      )
      .all(conversationId, count) as unknown as { timestamp: number; seq: number; read: number }[]
    const first = rows.findLast((row) => marked || row.read === 0)
    return first === undefined ? null : { timestamp: Number(first.timestamp), seq: Number(first.seq) }
  }

  /** The latest messages of a chat that other people wrote, the newest first, with what a read receipt needs (RF-86). */
  lastIncoming(conversationId: string, limit: number): readonly IncomingMessage[] {
    const rows = this.db
      .prepare(
        `SELECT id, sender_id, key_chat, key_sender FROM messages
         WHERE conversation_id = ? AND from_me = 0 AND kind <> 'other'
         ORDER BY timestamp DESC, seq DESC LIMIT ?`,
      )
      .all(conversationId, limit) as unknown as {
      id: string
      sender_id: string | null
      key_chat: string | null
      key_sender: string | null
    }[]
    return rows.map((row) => ({
      id: row.id,
      senderId: row.sender_id,
      keyChat: row.key_chat,
      keySender: row.key_sender,
    }))
  }

  /** Every text the owner wrote, to tell the mass messages. */
  ownTexts(): readonly OwnMessageText[] {
    const rows = this.db.prepare('SELECT conversation_id, text FROM messages WHERE from_me = 1').all() as unknown as {
      conversation_id: string
      text: string | null
    }[]
    return rows.map((row) => ({ conversationId: row.conversation_id, text: row.text }))
  }

  people(ids: readonly string[]): ReadonlyMap<string, Participant> {
    const rows = this.db
      .prepare('SELECT id, saved_name, public_name FROM participants WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify([...new Set(ids)])) as unknown as {
      id: string
      saved_name: string | null
      public_name: string | null
    }[]
    return new Map(rows.map((row) => [row.id, { id: row.id, savedName: row.saved_name, publicName: row.public_name }]))
  }

  private around(hit: SequencedMessage, limit: number, side: 'before' | 'after'): readonly Message[] {
    const [direction, past] = side === 'before' ? ['DESC', '<'] : ['ASC', '>']
    const rows = this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS} FROM messages
         WHERE conversation_id = ? AND (timestamp, seq) ${past} (?, ?) AND kind <> 'other'
         ORDER BY timestamp ${direction}, seq ${direction} LIMIT ?`,
      )
      .all(hit.message.conversationId, hit.message.timestamp, hit.seq, limit) as unknown as MessageRow[]
    const messages = rows.map(toMessage)
    return side === 'before' ? messages.reverse() : messages
  }
}
