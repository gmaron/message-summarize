/**
 * Day 3 of the spike: one sync-on-open session with a TEST number. Connects, lets WhatsApp drain its offline queue,
 * counts what arrived and stays connected until the user ends it or the app goes to the background.
 *
 * It sends nothing (RF-51, RNF-17): no messages, no presence, no read receipts. The socket options are the daemon's
 * (`BAILEYS_SOCKET_OPTIONS` and the browser name in src/infrastructure/whatsapp/baileys-socket.ts), copied here because
 * that file also loads the daemon's Node-only session storage. The one request it makes is the daemon's: asking for the
 * next batch of the offline queue, with the puller from the core.
 */
import makeWASocket, { Browsers, DisconnectReason, fetchLatestWaWebVersion, makeCacheableSignalKeyStore } from 'baileys'
import { makeOfflineBatchPuller, OFFLINE_BATCH_SIZE } from '../../../src/infrastructure/whatsapp/offline-batches.js'
import { messageNumber } from './queue-check'
import { deleteSession, loadSession } from './session-store'

type Socket = ReturnType<typeof makeWASocket>
type Logger = NonNullable<Parameters<typeof makeWASocket>[0]['logger']>

const silentLogger: Logger = {
  level: 'silent',
  child: () => silentLogger,
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

export type Phase = 'idle' | 'connecting' | 'qr' | 'draining' | 'synced' | 'closed' | 'logged-out'

export interface SessionStatus {
  readonly phase: Phase
  readonly qr?: string
  /** Distinct messages that arrived in this session, by chat. */
  readonly messages: number
  readonly chats: number
  /** Numbers found at the start of message texts (see queue-check.ts). */
  readonly numbers: readonly number[]
  readonly startedAt?: number
  readonly syncedAt?: number
  readonly detail?: string
}

export interface WhatsAppSession {
  readonly stop: () => void
}

function pullWholeOfflineQueue(socket: Socket): void {
  const puller = makeOfflineBatchPuller({
    request: () =>
      socket.sendNode({
        tag: 'ib',
        attrs: {},
        content: [{ tag: 'offline_batch', attrs: { count: String(OFFLINE_BATCH_SIZE) } }],
      }),
  })
  socket.ws.on('CB:ib,,offline_preview', () => puller.onPreview())
  socket.ws.on('CB:ib,,offline', () => puller.stop())
  socket.ws.on('close', () => puller.stop())
  socket.ws.on('frame', (frame: { attrs?: Record<string, unknown> }) => {
    if (frame?.attrs?.offline !== undefined) puller.onOfflineStanza()
  })
}

export function startSession(onStatus: (status: SessionStatus) => void): WhatsAppSession {
  const ids = new Set<string>()
  const chats = new Set<string>()
  const numbers = new Set<number>()
  let status: SessionStatus = { phase: 'connecting', messages: 0, chats: 0, numbers: [], startedAt: Date.now() }
  let socket: Socket | undefined
  let stopped = false

  const update = (patch: Partial<SessionStatus>) => {
    status = { ...status, ...patch, messages: ids.size, chats: chats.size, numbers: [...numbers] }
    onStatus(status)
  }

  const connect = async () => {
    const { state, save } = await loadSession()
    const version = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10_000) })
      .then((r) => (r.isLatest ? r.version : undefined))
      .catch(() => undefined)
    if (stopped) return
    const sock = makeWASocket({
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, silentLogger) },
      logger: silentLogger,
      browser: Browsers.macOS('message-summarize'),
      ...(version ? { version } : {}),
      markOnlineOnConnect: false,
      syncFullHistory: false,
    })
    socket = sock
    pullWholeOfflineQueue(sock)

    sock.ev.on('creds.update', () => void save())
    sock.ev.on('messages.upsert', ({ messages }) => {
      for (const m of messages) {
        const id = m.key.id
        const jid = m.key.remoteJid
        if (!id || !jid || m.key.fromMe || ids.has(id)) continue
        ids.add(id)
        chats.add(jid)
        const n = messageNumber(m.message?.conversation ?? m.message?.extendedTextMessage?.text)
        if (n !== undefined) numbers.add(n)
      }
      update({})
    })
    sock.ev.on('connection.update', (u) => {
      if (u.qr) update({ phase: 'qr', qr: u.qr })
      if (u.connection === 'open') update({ phase: 'draining', qr: undefined })
      if (u.receivedPendingNotifications) update({ phase: 'synced', syncedAt: Date.now() })
      if (u.connection === 'close') {
        const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode
        if (code === DisconnectReason.loggedOut) {
          deleteSession()
          update({ phase: 'logged-out', detail: `code ${code}` })
        } else if (!stopped && code === DisconnectReason.restartRequired) {
          // After scanning the QR WhatsApp asks for a new connection with the fresh credentials.
          void connect()
        } else {
          update({ phase: 'closed', detail: code === undefined ? undefined : `code ${code}` })
        }
      }
    })
  }

  connect().catch((e: Error) => update({ phase: 'closed', detail: e.message }))
  return {
    stop: () => {
      stopped = true
      socket?.end(undefined)
    },
  }
}

export function forgetSession(): void {
  deleteSession()
}
