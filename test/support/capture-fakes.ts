import type {
  CaptureRepository,
  ConversationHint,
  DownloadDescriptor,
  EditOutcome,
  InsertResult,
  UnreadEffect,
} from '../../src/application/ports/capture-repository.js'
import type { DownloadQueue, PendingDownload, RetryOutcome } from '../../src/application/ports/download-queue.js'
import type {
  AudioQueueStats,
  AudioQueueStatsSource,
  ClaimOrder,
  PendingAudio,
  QueuedMediaKind,
  TimeRange,
  TranscriptionClaims,
  TranscriptionStore,
} from '../../src/application/ports/transcription-store.js'
import {
  type Conversation,
  MESSAGE_KINDS,
  type Message,
  type MessageExtras,
  type Participant,
  type PollVote,
  type Reaction,
  type UnreadState,
} from '../../src/domain/model.js'
import { unmaskedName } from '../../src/domain/names.js'
import { InMemorySource } from './application-fakes.js'

/**
 * In-memory CaptureRepository. `source` is the DigestSource over the same data, so a test reads back through the real
 * read port. It follows the contract of the port (test/contract/capture-repository.contract.ts), so a use case test
 * cannot pass because this fake is more lenient than the SQLite adapter.
 */
export class InMemoryCaptureRepository
  implements CaptureRepository, TranscriptionStore, TranscriptionClaims, DownloadQueue, AudioQueueStatsSource
{
  /** Where the data lives, and the read port over it. */
  readonly source = new InMemorySource()
  private readonly editedAt = new Map<string, number>()
  private readonly stamps = new Map<string, number>()

  constructor(private readonly now: () => number = Date.now) {}

  private get messages(): readonly Message[] {
    return this.source.allMessages()
  }

  private key = (conversationId: string, id: string): string => JSON.stringify([conversationId, id])

  private setAt(index: number, message: Message): void {
    const list = [...this.messages]
    list[index] = message
    this.source.replaceMessages(list)
  }

  private indexOf(conversationId: string, id: string): number {
    return this.messages.findIndex((m) => m.conversationId === conversationId && m.id === id)
  }

  private ensureConversation(id: string, hint: ConversationHint = {}): void {
    if (this.source.conversations.has(id)) return
    const isGroup = hint.isGroup === true
    this.source.addConversation({ id, isGroup, name: null, participantId: isGroup ? null : id, address: id })
  }

  async findConversation(id: string): Promise<Conversation | null> {
    return this.source.conversations.get(id) ?? null
  }

  async findParticipant(id: string): Promise<Participant | null> {
    return this.source.people.get(id) ?? null
  }

  async countOtherConversationsWithOwnText(conversationId: string, text: string): Promise<number> {
    const ids = new Set(
      this.messages
        .filter((m) => m.fromMe && m.text === text && m.conversationId !== conversationId)
        .map((m) => m.conversationId),
    )
    return ids.size
  }

  async upsertConversation(conversation: Conversation): Promise<void> {
    const known = this.source.conversations.get(conversation.id)
    this.source.addConversation({ ...conversation, name: unmaskedName(conversation.name) ?? known?.name ?? null })
  }

  async upsertParticipant(participant: Participant): Promise<void> {
    const known = this.source.people.get(participant.id)
    this.source.addParticipant({
      id: participant.id,
      savedName: unmaskedName(participant.savedName) ?? known?.savedName ?? null,
      publicName: unmaskedName(participant.publicName) ?? known?.publicName ?? null,
    })
  }

  /** Returns true when the row is new. `editedAt` is set for a message stored by an edit. */
  private upsertRow(message: Message, hint: ConversationHint, editedAt: number | null): boolean {
    if (!(MESSAGE_KINDS as readonly string[]).includes(message.kind)) {
      throw new Error(`Unknown message kind: ${String(message.kind)}`)
    }
    this.ensureConversation(message.conversationId, hint)
    const index = this.indexOf(message.conversationId, message.id)
    const key = this.key(message.conversationId, message.id)
    const clean = { ...message, senderName: unmaskedName(message.senderName) }
    const old = this.messages[index]
    if (old !== undefined) {
      const edited = this.editedAt.has(key)
      // A provisional message stored by an edit loses entirely to an original from a different author.
      if (edited && (old.senderId !== clean.senderId || old.fromMe !== clean.fromMe)) {
        this.setAt(index, { ...clean, transcript: clean.transcript ?? old.transcript, read: old.read || clean.read })
        this.editedAt.delete(key)
        return false
      }
      this.setAt(index, {
        ...old,
        senderName: clean.senderName ?? old.senderName,
        timestamp: edited ? Math.min(old.timestamp, clean.timestamp) : old.timestamp,
        text: edited ? old.text : (clean.text ?? old.text),
        transcript: clean.transcript ?? old.transcript,
        read: old.read || clean.read,
      })
      return false
    }
    this.source.addMessages(clean)
    if (editedAt !== null) this.editedAt.set(key, editedAt)
    return true
  }

  /** What was stored next to each message (by conversation and id), reactions and poll votes. */
  readonly extras = new Map<string, MessageExtras>()
  readonly reactions: Reaction[] = []
  readonly pollVotes: PollVote[] = []

  async recordReaction(reaction: Reaction, hint: ConversationHint = {}): Promise<void> {
    this.ensureConversation(reaction.conversationId, hint)
    const same = (r: Reaction): boolean =>
      r.conversationId === reaction.conversationId &&
      r.targetId === reaction.targetId &&
      r.fromMe === reaction.fromMe &&
      r.senderId === reaction.senderId
    const index = this.reactions.findIndex(same)
    const old = this.reactions[index]
    if (old !== undefined && old.timestamp > reaction.timestamp) return
    if (index >= 0) this.reactions.splice(index, 1)
    if (reaction.emoji !== '') this.reactions.push(reaction)
  }

  async recordPollVote(vote: PollVote, hint: ConversationHint = {}): Promise<void> {
    this.ensureConversation(vote.conversationId, hint)
    this.pollVotes.push(vote)
  }

  async insertMessage(
    message: Message,
    hint: ConversationHint = {},
    effectIfNew: UnreadEffect = 'none',
    extras?: MessageExtras,
  ): Promise<InsertResult> {
    const isNew = this.upsertRow(message, hint, null)
    if (extras !== undefined) {
      const key = this.key(message.conversationId, message.id)
      this.extras.set(key, { ...this.extras.get(key), ...extras })
      const quoted = extras.quoted
      if (quoted != null) {
        const index = this.indexOf(message.conversationId, message.id)
        const stored = this.messages[index]
        if (stored !== undefined) {
          this.setAt(index, {
            ...stored,
            reply: { kind: quoted.kind, text: quoted.text, fromStatus: quoted.fromStatus },
          })
        }
      }
    }
    if (isNew) await this.applyEffect(message.conversationId, effectIfNew, hint)
    const stored = this.messages[this.indexOf(message.conversationId, message.id)]
    return {
      isNew,
      hasTranscript: stored?.transcript != null,
      mediaHandled: this.media.has(this.key(message.conversationId, message.id)),
    }
  }

  private async applyEffect(conversationId: string, effect: UnreadEffect, hint: ConversationHint): Promise<void> {
    if (effect === 'increment') {
      const current = this.source.unread.get(conversationId)
      const count = current?.kind === 'count' ? current.count : 0
      this.writeUnread(conversationId, { kind: 'count', count: count + 1 }, this.now(), hint, false)
    } else if (effect === 'markRead') {
      await this.markAllIncomingRead(conversationId)
      this.writeUnread(conversationId, { kind: 'count', count: 0 }, this.now(), hint, false)
    }
  }

  async recordEdit(message: Message, editedAt: number, hint: ConversationHint = {}): Promise<EditOutcome> {
    const index = this.indexOf(message.conversationId, message.id)
    const old = this.messages[index]
    if (old === undefined) {
      this.upsertRow(message, hint, editedAt)
      return 'inserted'
    }
    // Only the author edits a message.
    if (old.senderId !== message.senderId || old.fromMe !== message.fromMe) return 'ignored'
    const key = this.key(message.conversationId, message.id)
    const applied = this.editedAt.get(key)
    if (applied !== undefined && applied >= editedAt) return 'ignored'
    this.setAt(index, { ...old, text: message.text ?? old.text })
    this.editedAt.set(key, editedAt)
    return 'applied'
  }

  async setTranscript(conversationId: string, messageId: string, transcript: string): Promise<boolean> {
    const index = this.indexOf(conversationId, messageId)
    const old = this.messages[index]
    if (old === undefined) return false
    this.setAt(index, { ...old, transcript })
    const media = this.media.get(this.key(conversationId, messageId))
    if (media !== undefined) {
      this.media.set(this.key(conversationId, messageId), { ...media, status: 'done', descriptor: null })
    }
    return true
  }

  /** Per audio: its file and where it is in the transcription queue, like the columns of the SQLite adapter. */
  readonly media = new Map<
    string,
    {
      ref: string | null
      status: 'download_pending' | 'pending' | 'done' | 'failed'
      error: string | null
      /** The download descriptor, only while the status is 'download_pending'. */
      descriptor: DownloadDescriptor | null
      attempts: number
      /** When a download that failed for a moment is due again (epoch ms). Absent: due now. */
      nextAttemptAt?: number
      /** True while the phone was asked to upload the media again and the audio waits for that. */
      needsReupload?: boolean
      reuploadAttempts?: number
      /** True while a transcription worker has the audio. */
      claimed?: boolean
    }
  >()

  async queueDownload(conversationId: string, messageId: string, descriptor: DownloadDescriptor): Promise<boolean> {
    const old = this.messages[this.indexOf(conversationId, messageId)]
    const key = this.key(conversationId, messageId)
    if (
      old === undefined ||
      (old.kind !== 'audio' && old.kind !== 'image') ||
      old.transcript !== null ||
      this.media.has(key)
    )
      return false
    this.media.set(key, { ref: null, status: 'download_pending', error: null, descriptor, attempts: 0 })
    return true
  }

  async setMedia(conversationId: string, messageId: string, mediaRef: string): Promise<boolean> {
    const old = this.messages[this.indexOf(conversationId, messageId)]
    if (old === undefined || (old.kind !== 'audio' && old.kind !== 'image')) return false
    this.media.set(this.key(conversationId, messageId), {
      ref: mediaRef,
      status: old.transcript === null ? 'pending' : 'done',
      error: null,
      descriptor: null,
      attempts: 0,
    })
    return true
  }

  async setMediaFailure(conversationId: string, messageId: string, reason: string): Promise<boolean> {
    const old = this.messages[this.indexOf(conversationId, messageId)]
    if (old === undefined || (old.kind !== 'audio' && old.kind !== 'image') || old.transcript !== null) return false
    const known = this.media.get(this.key(conversationId, messageId))
    this.media.set(this.key(conversationId, messageId), {
      ref: known?.ref ?? null,
      status: 'failed',
      error: reason,
      descriptor: null,
      attempts: 0,
    })
    return true
  }

  // ---- DownloadQueue: the durable download queue, over the same data ---------------------------------------------

  async nextDownload(now: number): Promise<PendingDownload | null> {
    return this.peekDownload(now, false)
  }

  private peekDownload(now: number, needsReupload: boolean): PendingDownload | null {
    let best: { message: Message; descriptor: DownloadDescriptor } | null = null
    for (const message of this.messages) {
      const media = this.media.get(this.key(message.conversationId, message.id))
      if (media?.status !== 'download_pending' || media.descriptor === null) continue
      if ((media.needsReupload === true) !== needsReupload) continue
      if (media.nextAttemptAt !== undefined && media.nextAttemptAt > now) continue
      if (best === null || message.timestamp < best.message.timestamp) best = { message, descriptor: media.descriptor }
    }
    if (best === null) return null
    return {
      conversationId: best.message.conversationId,
      messageId: best.message.id,
      timestamp: best.message.timestamp,
      descriptor: best.descriptor,
      reuploadAttempts: this.media.get(this.key(best.message.conversationId, best.message.id))?.reuploadAttempts ?? 0,
    }
  }

  async claimDownload(now: number, leaseMs: number): Promise<PendingDownload | null> {
    return this.claimWhere(false, now, leaseMs)
  }

  async claimReupload(now: number, leaseMs: number): Promise<PendingDownload | null> {
    return this.claimWhere(true, now, leaseMs)
  }

  private claimWhere(needsReupload: boolean, now: number, leaseMs: number): PendingDownload | null {
    const next = this.peekDownload(now, needsReupload)
    if (next === null) return null
    const key = this.key(next.conversationId, next.messageId)
    const media = this.media.get(key)
    if (media !== undefined) this.media.set(key, { ...media, nextAttemptAt: now + leaseMs })
    return next
  }

  async releaseDownload(conversationId: string, messageId: string): Promise<void> {
    const key = this.key(conversationId, messageId)
    const media = this.media.get(key)
    if (media?.status === 'download_pending') {
      const { nextAttemptAt: _lease, ...rest } = media
      this.media.set(key, rest)
    }
  }

  async markNeedsReupload(conversationId: string, messageId: string): Promise<boolean> {
    const key = this.key(conversationId, messageId)
    const media = this.media.get(key)
    if (media?.status !== 'download_pending' || media.descriptor?.reuploadKey === undefined) return false
    const { nextAttemptAt: _lease, ...rest } = media
    this.media.set(key, { ...rest, needsReupload: true })
    return true
  }

  async completeReupload(conversationId: string, messageId: string, directPath: string): Promise<void> {
    const key = this.key(conversationId, messageId)
    const media = this.media.get(key)
    if (media?.status !== 'download_pending' || media.descriptor === null) return
    const { nextAttemptAt: _lease, ...rest } = media
    this.media.set(key, {
      ...rest,
      descriptor: { ...media.descriptor, directPath },
      needsReupload: false,
      reuploadAttempts: (media.reuploadAttempts ?? 0) + 1,
    })
  }

  async retryReupload(
    conversationId: string,
    messageId: string,
    maxAttempts: number,
    nextAttemptAt: (attempts: number) => number,
  ): Promise<RetryOutcome> {
    const key = this.key(conversationId, messageId)
    const media = this.media.get(key)
    if (media?.status !== 'download_pending') return 'retry'
    const attempts = (media.reuploadAttempts ?? 0) + 1
    if (attempts >= maxAttempts) {
      await this.failDownload(conversationId, messageId, 'expired')
      return 'failed'
    }
    this.media.set(key, { ...media, reuploadAttempts: attempts, nextAttemptAt: nextAttemptAt(attempts) })
    return 'retry'
  }

  async countDownloads(): Promise<number> {
    return [...this.media.values()].filter((media) => media.status === 'download_pending').length
  }

  async completeDownload(conversationId: string, messageId: string, mediaRef: string): Promise<boolean> {
    const key = this.key(conversationId, messageId)
    const media = this.media.get(key)
    if (media?.status !== 'download_pending') return false
    this.media.set(key, { ref: mediaRef, status: 'pending', error: null, descriptor: null, attempts: 0 })
    return true
  }

  async failDownload(conversationId: string, messageId: string, reason: string): Promise<void> {
    const key = this.key(conversationId, messageId)
    if (this.media.get(key)?.status === 'download_pending') {
      this.media.set(key, { ref: null, status: 'failed', error: reason, descriptor: null, attempts: 0 })
    }
  }

  async retryDownload(
    conversationId: string,
    messageId: string,
    maxAttempts: number,
    nextAttemptAt: (attempts: number) => number,
  ): Promise<RetryOutcome> {
    const key = this.key(conversationId, messageId)
    const media = this.media.get(key)
    if (media?.status !== 'download_pending') return 'retry'
    const attempts = media.attempts + 1
    if (attempts >= maxAttempts) {
      await this.failDownload(conversationId, messageId, 'download-failed')
      return 'failed'
    }
    this.media.set(key, { ...media, attempts, nextAttemptAt: nextAttemptAt(attempts) })
    return 'retry'
  }

  async sweepDownloads(now: number, maxAgeMs: number | null): Promise<{ invalid: number; expired: number }> {
    let invalid = 0
    let expired = 0
    for (const message of this.messages) {
      const key = this.key(message.conversationId, message.id)
      const media = this.media.get(key)
      if (media?.status !== 'download_pending') continue
      const fail = (reason: string): void => {
        this.media.set(key, { ref: null, status: 'failed', error: reason, descriptor: null, attempts: 0 })
      }
      if (media.descriptor === null || media.descriptor.directPath === '' || media.descriptor.mediaKey.length === 0) {
        fail('invalid-media')
        invalid += 1
      } else if (maxAgeMs !== null && message.timestamp < now - maxAgeMs) {
        fail('expired')
        expired += 1
      }
    }
    return { invalid, expired }
  }

  // ---- TranscriptionStore: the queue, over the same data --------------------------------------------------------

  /** The pending audios of the range, oldest first, ties in the order they were stored. */
  private pendingIn(range?: TimeRange): { message: Message; ref: string }[] {
    const found: { message: Message; ref: string }[] = []
    for (const message of this.messages) {
      const media = this.media.get(this.key(message.conversationId, message.id))
      if (media?.status !== 'pending' || media.ref === null) continue
      if (range?.from !== undefined && message.timestamp < range.from) continue
      if (range?.until !== undefined && message.timestamp >= range.until) continue
      found.push({ message, ref: media.ref })
    }
    return found.sort((a, b) => a.message.timestamp - b.message.timestamp) // stable: ties keep insertion order
  }

  async nextPending(range?: TimeRange): Promise<PendingAudio | null> {
    const first = this.pendingIn(range)[0]
    if (first === undefined) return null
    return {
      conversationId: first.message.conversationId,
      messageId: first.message.id,
      mediaRef: first.ref,
      timestamp: first.message.timestamp,
      kind: first.message.kind === 'image' ? 'image' : 'audio',
      caption: first.message.kind === 'image' ? first.message.text : null,
    }
  }

  async countPending(range?: TimeRange): Promise<number> {
    return this.pendingIn(range).length
  }

  async claimPending(
    range?: TimeRange,
    order: ClaimOrder = 'newest',
    only?: QueuedMediaKind,
  ): Promise<PendingAudio | null> {
    const free = this.pendingIn(range).filter(
      ({ message }) =>
        this.media.get(this.key(message.conversationId, message.id))?.claimed !== true &&
        (only === undefined || (message.kind === 'image') === (only === 'image')),
    )
    // Ties keep insertion order in the oldest-first list; for newest first the whole list is reversed, like `DESC`.
    const first = order === 'oldest' ? free[0] : free[free.length - 1]
    if (first === undefined) return null
    const key = this.key(first.message.conversationId, first.message.id)
    const media = this.media.get(key)
    if (media !== undefined) this.media.set(key, { ...media, claimed: true })
    return {
      conversationId: first.message.conversationId,
      messageId: first.message.id,
      mediaRef: first.ref,
      timestamp: first.message.timestamp,
      kind: first.message.kind === 'image' ? 'image' : 'audio',
      caption: first.message.kind === 'image' ? first.message.text : null,
    }
  }

  async releaseClaim(conversationId: string, messageId: string): Promise<void> {
    const key = this.key(conversationId, messageId)
    const media = this.media.get(key)
    if (media?.status === 'pending') this.media.set(key, { ...media, claimed: false })
  }

  async releaseAllClaims(): Promise<number> {
    let released = 0
    for (const [key, media] of this.media) {
      if (media.claimed !== true) continue
      this.media.set(key, { ...media, claimed: false })
      released++
    }
    return released
  }

  async audioQueueStats(): Promise<AudioQueueStats> {
    const all = [...this.media.values()]
    const count = (status: string): number => all.filter((m) => m.status === status).length
    const running = all.filter((m) => m.status === 'pending' && m.claimed === true).length
    const reupload = all.filter((m) => m.status === 'download_pending' && m.needsReupload === true).length
    return {
      downloading: count('download_pending') - reupload,
      pending: count('pending') - running,
      running,
      done: count('done'),
      failed: count('failed'),
      reuploadRequested: reupload,
    }
  }

  async complete(conversationId: string, messageId: string, transcript: string): Promise<boolean> {
    const key = this.key(conversationId, messageId)
    const media = this.media.get(key)
    if (media?.status !== 'pending') return false
    const index = this.indexOf(conversationId, messageId)
    const old = this.messages[index]
    if (old === undefined) return false
    this.setAt(index, { ...old, transcript })
    this.media.set(key, { ...media, status: 'done', error: null, claimed: false })
    return true
  }

  async fail(conversationId: string, messageId: string, reason: string): Promise<void> {
    const key = this.key(conversationId, messageId)
    const media = this.media.get(key)
    if (media?.status === 'pending') {
      this.media.set(key, { ...media, status: 'failed', error: reason.slice(0, 500), claimed: false })
    }
  }

  async markReadThrough(conversationId: string, messageIds: readonly string[]): Promise<void> {
    for (const id of messageIds) {
      const target = this.messages[this.indexOf(conversationId, id)]
      if (target === undefined || target.fromMe) continue
      this.source.replaceMessages(
        this.messages.map((m) =>
          m.conversationId === conversationId && !m.fromMe && m.timestamp <= target.timestamp
            ? { ...m, read: true }
            : m,
        ),
      )
    }
  }

  async markAllIncomingRead(conversationId: string): Promise<void> {
    this.source.replaceMessages(
      this.messages.map((m) => (m.conversationId === conversationId && !m.fromMe ? { ...m, read: true } : m)),
    )
  }

  private writeUnread(
    conversationId: string,
    state: UnreadState,
    stamp: number,
    hint: ConversationHint,
    onlyIfOlder: boolean,
  ): void {
    this.ensureConversation(conversationId, hint)
    const current = this.stamps.get(conversationId)
    if (onlyIfOlder && current !== undefined && current >= stamp) return
    this.source.unread.set(conversationId, state)
    this.stamps.set(conversationId, stamp)
  }

  async setUnread(conversationId: string, state: UnreadState, hint: ConversationHint = {}): Promise<void> {
    this.writeUnread(conversationId, state, this.now(), hint, false)
  }

  async setUnreadFromSnapshot(
    conversationId: string,
    state: UnreadState,
    snapshotStartedAt: number,
    hint: ConversationHint = {},
  ): Promise<void> {
    this.writeUnread(conversationId, state, snapshotStartedAt, hint, true)
  }
}
