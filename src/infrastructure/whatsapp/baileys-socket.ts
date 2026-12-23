import './console-guard.js'
import type { Readable } from 'node:stream'
import makeWASocket, {
  type AuthenticationState,
  type BaileysEventMap,
  Browsers,
  DEF_MEDIA_HOST,
  downloadContentFromMessage,
  fetchLatestWaWebVersion,
  type WAVersion,
} from 'baileys'
import { loadSecureAuthState } from './auth-state.js'
import type { AudioReuploadRequest, ReadReceiptKey, SocketFactory, WhatsAppSocket } from './connection.js'
import { isMessageableJid, normalizeJid, selfChatJid } from './jid.js'
import { type AudioDescriptor, isSafeDirectPath, mediaKindOfMimetype } from './media.js'
import { makeOfflineBatchPuller, OFFLINE_BATCH_SIZE } from './offline-batches.js'
import type {
  WaChat,
  WaContact,
  WaGroup,
  WaHistorySet,
  WaHistoryStatus,
  WaMessagesUpsert,
  WaMessageUpdate,
} from './wa-types.js'

/**
 * The ONE place that creates a Baileys socket, and so the place where its configuration is fixed (RNF-17, RNF-04).
 *
 * - `markOnlineOnConnect: false`: the client is not shown as online, so the phone keeps getting notifications.
 * - `syncFullHistory: false`: only what WhatsApp sends on linking (the recent history), as the previous tool did. The ONE
 *   exception is the opt-in `fullHistoryOnLink` of an account (approved by the owner as an exception to RNF-17, see
 *   docs/requirements.md): the socket is then made with `syncFullHistory: true`, which only changes how much history the
 *   phone sends when the device is linked. The browser stays a desktop one, which WhatsApp requires to send it.
 * - The logger is silent. Baileys logs message content, keys and session data at several levels; none of it may reach
 *   a log (RNF-04), so it all goes nowhere.
 *
 * The adapter never changes presence, and `WhatsAppSocket` does not even have that. Read receipts go out only through
 * `markReadInChat`, for a chat the owner asked to mark or to answer (opt-in, RF-86). The only other things it can send are a text to the account's own chat, through `sendTextToSelf`, a text the owner asked to send to
 * one chat, through `sendTextToChat` (opt-in, RF-85), and a request to the account's own phone to upload an old audio
 * again, through `requestAudioReupload`.
 */
export const BAILEYS_SOCKET_OPTIONS = {
  markOnlineOnConnect: false,
  syncFullHistory: false,
} as const

/** How long to wait for WhatsApp Web's current version before connecting with the one built into Baileys. */
export const WA_VERSION_TIMEOUT_MS = 10_000

/**
 * The version of WhatsApp Web the socket announces. WhatsApp closes the connection (code 405) of a client older than
 * its minimum, and the version built into Baileys falls behind within weeks, so each connection asks for the current
 * one. When that answer does not come (no network, a page that changed), Baileys' own version is used, as before.
 */
export async function currentWaWebVersion(): Promise<WAVersion | undefined> {
  const { version, isLatest } = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(WA_VERSION_TIMEOUT_MS) })
  return isLatest ? version : undefined
}

/** Browser name shown in "linked devices" on the phone. */
const BROWSER = Browsers.macOS('message-summarize')

type BaileysLogger = NonNullable<Parameters<typeof makeWASocket>[0]['logger']>

const silentLogger: BaileysLogger = {
  level: 'silent',
  child: () => silentLogger,
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

type BaileysSocket = ReturnType<typeof makeWASocket>

/**
 * How the digest and the answers of Ask are sent (RF-51, RNF-17). The destination is the phone-number JID of the
 * authenticated user, computed here; it is never a parameter and never the LID. Plain text only: it sets no presence
 * and sends no read receipt. The read-only guard test allows `sendMessage` here and in `sendTextToChat`, nowhere else.
 */
async function sendTextToSelf(socket: BaileysSocket, text: string): Promise<void> {
  const jid = selfChatJid(socket.user)
  if (jid === null) throw new Error('no authenticated phone-number user')
  await socket.sendMessage(jid, { text, linkPreview: null })
}

/**
 * The ONLY function in the adapter that sends to somebody else (RF-85): one plain text to one person or group. Approved by
 * the owner as an exception to RNF-17, behind `connector.sendMessages`; `chat-sender.ts` is its single caller. It sets no
 * presence, sends no read receipt and fetches no link preview.
 */
async function sendTextToChat(socket: BaileysSocket, jid: string, text: string): Promise<void> {
  if (!isMessageableJid(jid)) throw new Error('not a chat a message can go to')
  await socket.sendMessage(jid, { text, linkPreview: null })
}

/**
 * The ONLY function in the adapter that sends read receipts (RF-86), approved by the owner as an exception to RNF-17, behind
 * `connector.markRead`; `read-marker.ts` is its single caller. Baileys looks at the privacy of the account first: with read
 * receipts turned off there, only the owner's own devices are told. It sets no presence.
 */
async function markReadInChat(socket: BaileysSocket, messages: readonly ReadReceiptKey[]): Promise<void> {
  if (!messages.every((m) => isMessageableJid(m.chat) && (m.sender === null || isMessageableJid(m.sender)))) {
    throw new Error('not a chat that can be marked as read')
  }
  await socket.readMessages(
    messages.map((m) => ({
      remoteJid: m.chat,
      id: m.id,
      fromMe: false,
      ...(m.sender === null ? {} : { participant: m.sender }),
    })),
  )
}

/**
 * Opens the audio of a received message as a stream of its decrypted bytes (RF-15). It is a download from WhatsApp's
 * media servers: nothing is sent to anyone. No download context is given on purpose: with one, Baileys answers a media
 * that has expired by asking the SENDER to upload it again, which is a message out (RNF-17). Without it an expired media
 * is just an error; the audio is then asked of the owner's own phone (`requestAudioReupload`).
 */
async function openAudio(descriptor: AudioDescriptor): Promise<Readable> {
  // Baileys builds the address from the `url` and `directPath` of the message, which the SENDER writes: left alone, a
  // sender could make this program fetch any host or LAN address (and learn that we did). So the host is fixed here to
  // WhatsApp's own media host (`DEF_MEDIA_HOST`, "mmg.whatsapp.net", in baileys/lib/Utils/messages-media.js), the `url`
  // is never given (only `directPath` and the key), and the path must be a plain path. The fetcher checks the same
  // before it gets here; this is the second lock.
  if (!isSafeDirectPath(descriptor.directPath)) throw new Error('invalid-media-path')
  // The same download for an image that is read (opt-in): only the media type of the key derivation changes.
  const type = mediaKindOfMimetype(descriptor.mimetype) === 'image' ? 'image' : 'audio'
  return downloadContentFromMessage({ mediaKey: descriptor.mediaKey, directPath: descriptor.directPath }, type, {
    host: DEF_MEDIA_HOST,
  })
}

/** How long the phone has to answer a request to upload a media again. */
export const REUPLOAD_ANSWER_TIMEOUT_MS = 45_000

/**
 * Asks the OWNER'S OWN PHONE to upload an audio again, because WhatsApp's servers no longer have it (RF-15). It is Baileys'
 * standard media retry (`updateMediaMessage`): a receipt addressed to the account's own JID, which the phone answers with
 * the new place of the file. It is a normal feature of a linked device and it sends nothing to a third party: the
 * conversation is not touched and nobody else is told. This is the ONLY function of the adapter that names it, and the
 * read-only guard test allows it nowhere else. It never sets presence and sends no read receipt.
 *
 * Answers with the new `directPath` (checked like any other). Rejects with the Boom of Baileys when the phone says it does
 * not have the file (status 404) or with `Error('timeout')` when it does not answer in `timeoutMs`.
 */
async function requestAudioReupload(
  socket: BaileysSocket,
  request: AudioReuploadRequest,
  timeoutMs: number,
): Promise<string> {
  const message = {
    key: {
      remoteJid: request.key.remoteJid,
      id: request.key.id,
      fromMe: request.key.fromMe,
      ...(request.key.participant === null ? {} : { participant: request.key.participant }),
    },
    message:
      mediaKindOfMimetype(request.descriptor.mimetype) === 'image'
        ? {
            imageMessage: {
              mediaKey: request.descriptor.mediaKey,
              directPath: request.descriptor.directPath,
              mimetype: request.descriptor.mimetype,
            },
          }
        : {
            audioMessage: {
              mediaKey: request.descriptor.mediaKey,
              directPath: request.descriptor.directPath,
              mimetype: request.descriptor.mimetype,
            },
          },
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), timeoutMs)
  })
  const updating = socket.updateMediaMessage(message)
  updating.catch(() => undefined) // when the timeout wins, nobody awaits it
  try {
    const updated = await Promise.race([updating, timedOut])
    const path = updated.message?.audioMessage?.directPath
    if (!isSafeDirectPath(path)) throw new Error('invalid-media-path')
    return path
  } finally {
    clearTimeout(timer)
  }
}

/** The LID Baileys has STORED for a phone-number JID, from the auth state on disk. Never asks WhatsApp. */
async function storedLid(state: AuthenticationState, pn: string): Promise<string | null> {
  const user = normalizeJid(pn).split('@')[0] ?? ''
  if (user === '') return null
  const stored = await state.keys.get('lid-mapping', [user])
  const lidUser = stored[user]
  return typeof lidUser === 'string' && lidUser !== '' ? `${lidUser}@lid` : null
}

/**
 * The ONLY use of `sendNode` in the adapter (RNF-17): asks WhatsApp for the next batch of the offline queue, the same
 * request Baileys sends once after the preview. It carries no message, receipt or presence, and goes to the server.
 */
async function requestOfflineBatch(socket: BaileysSocket): Promise<void> {
  await socket.sendNode({
    tag: 'ib',
    attrs: {},
    content: [{ tag: 'offline_batch', attrs: { count: String(OFFLINE_BATCH_SIZE) } }],
  })
}

/**
 * Baileys asks for one batch of the offline queue and never for the next, so with more than one batch pending nothing
 * else arrives, live messages included (see offline-batches.ts). This keeps asking until the end mark.
 */
function pullWholeOfflineQueue(socket: BaileysSocket): void {
  const puller = makeOfflineBatchPuller({ request: () => requestOfflineBatch(socket) })
  socket.ws.on('CB:ib,,offline_preview', () => puller.onPreview())
  socket.ws.on('CB:ib,,offline', () => puller.stop())
  socket.ws.on('close', () => puller.stop())
  socket.ws.on('frame', (frame: { attrs?: Record<string, unknown> }) => {
    if (frame?.attrs?.offline !== undefined) puller.onOfflineStanza()
  })
}

export const baileysSocketFactory: SocketFactory = async ({ authDir, fullHistory }) => {
  const { state, saveCreds, settle } = await loadSecureAuthState(authDir)
  const version = await currentWaWebVersion()
  const socket = makeWASocket({
    auth: state,
    logger: silentLogger,
    browser: BROWSER,
    ...(version !== undefined ? { version } : {}),
    ...BAILEYS_SOCKET_OPTIONS,
    // Only the opt-in of the account (`fullHistoryOnLink`) turns this on.
    ...(fullHistory === true ? { syncFullHistory: true } : {}),
  })
  pullWholeOfflineQueue(socket)
  // A real wrapper, not a cast: the full Baileys socket (with its send methods) never leaves this function.
  const narrow: WhatsAppSocket = {
    ev: {
      on: (event, listener) => socket.ev.on(event as never, listener as never),
      off: (event, listener) => socket.ev.off(event as never, listener as never),
    },
    get user() {
      return socket.user
    },
    end: (error) => socket.end(error),
    sendTextToSelf: (text) => sendTextToSelf(socket, text),
    sendTextToChat: (jid, text) => sendTextToChat(socket, jid, text),
    markReadInChat: (messages) => markReadInChat(socket, messages),
    groupMetadata: (jid) => socket.groupMetadata(jid),
    openAudio,
    requestAudioReupload: (request) => requestAudioReupload(socket, request, REUPLOAD_ANSWER_TIMEOUT_MS),
    signalRepository: {
      lidMapping: {
        // LOCAL lookup (RNF-01, RNF-17): `_getPNsForLIDsImpl` (baileys/lib/Signal/lid-mapping.js) reads its memory cache and
        // the stored keys and never calls `pnToLIDFunc`, the only path of that file that queries WhatsApp.
        getPNForLID: (lid) => socket.signalRepository.lidMapping.getPNForLID(lid),
        // The other way is NOT `getLIDForPN`: that one falls back to a USync query to WhatsApp's servers when the number is
        // not stored. This reads the stored mapping only (key `<number user>` of the `lid-mapping` store).
        storedLidForPN: (pn) => storedLid(state, pn),
      },
    },
  }
  return { socket: narrow, saveCreds, settle, me: () => state.creds.me }
}

/**
 * Compile-time check that the payloads of Baileys are assignable to the structural types the translation reads. If a
 * Baileys upgrade changes a shape, this stops compiling instead of failing at run time.
 */
type Assignable<From, To> = [From] extends [To] ? true : never
export const payloadShapes: [
  Assignable<BaileysEventMap['messages.upsert'], WaMessagesUpsert>,
  Assignable<BaileysEventMap['messaging-history.set'], WaHistorySet>,
  Assignable<BaileysEventMap['messaging-history.status'], WaHistoryStatus>,
  Assignable<BaileysEventMap['messages.update'], readonly WaMessageUpdate[]>,
  Assignable<BaileysEventMap['chats.upsert'], readonly WaChat[]>,
  Assignable<BaileysEventMap['chats.update'], readonly WaChat[]>,
  Assignable<BaileysEventMap['contacts.upsert'], readonly WaContact[]>,
  Assignable<BaileysEventMap['contacts.update'], readonly WaContact[]>,
  Assignable<BaileysEventMap['lid-mapping.update'], { lid: string; pn: string }>,
  Assignable<BaileysEventMap['groups.upsert'], readonly WaGroup[]>,
  Assignable<BaileysEventMap['groups.update'], readonly WaGroup[]>,
] = [true, true, true, true, true, true, true, true, true, true, true]
