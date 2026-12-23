import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { FORBIDDEN_SOCKET_METHODS } from '../../support/whatsapp-fakes.js'

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'src', 'infrastructure', 'whatsapp')

/** Names of Baileys methods that send, change presence or send receipts (RNF-17, AGENTS.md). */
const SENDERS = [
  ...FORBIDDEN_SOCKET_METHODS,
  'sendRawMessage',
  'sendMessageAck',
  'sendPassiveIq',
  'rejectCall',
  'updateBlockStatus',
  'groupCreate',
  'groupLeave',
  'newsletterCreate',
  'updateProfilePicture',
  'removeProfilePicture',
  'fetchMessageHistory',
  'logout',
  'resyncAppState',
  'requestPairingCode',
  'sendRetryRequest',
  'groupAcceptInvite',
  'newsletterFollow',
  'updateMediaMessage',
  'readMessages',
  'sendReceipt',
  'sendReceipts',
  'sendPresenceUpdate',
  'presenceSubscribe',
  'chatModify',
  'sendNode',
]

/**
 * Code without comments, so documentation can name what the module does not do. Strings are NOT stripped: a call such
 * as socket['sendMessage']() must be caught.
 */
const code = (source: string): string =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\s\/\/.*$/gm, '')

/**
 * The exact allow-list (RF-51, RF-85): `sendMessage` may appear in TWO places of baileys-socket.ts, the bodies of the
 * functions `sendTextToSelf` (the own chat) and `sendTextToChat` (a chat the owner asked to write to, opt-in).
 */
const SEND_FILE = 'baileys-socket.ts'
const SEND_FUNCTION = /async function sendTextToSelf\([^)]*\)[^{]*\{\n([\s\S]*?)\n\}\n/

/**
 * The ONE other allowance (RF-15): `updateMediaMessage`, Baileys' media retry, may appear in the body of the function
 * `requestAudioReupload` of baileys-socket.ts. It asks the account's OWN phone to upload an old audio again (a receipt to
 * the own JID): nothing goes to a third party. It is cut out of the code like the sender.
 */
const REUPLOAD_FUNCTION = /async function requestAudioReupload\([\s\S]*?\n\): Promise<string> \{\n([\s\S]*?)\n\}\n/

/**
 * The third allowance (RNF-17, exception 3): `sendNode` may appear in the body of the function `requestOfflineBatch` of
 * baileys-socket.ts, to ask WhatsApp's server for the next batch of the offline queue. It carries no message, receipt
 * or presence. It is cut out of the code like the others.
 */
const OFFLINE_BATCH_FUNCTION = /async function requestOfflineBatch\([^)]*\)[^{]*\{\n([\s\S]*?)\n\}\n/

const CHAT_SEND_FUNCTION = /async function sendTextToChat\([^)]*\)[^{]*\{\n([\s\S]*?)\n\}\n/

/** The read receipts of a chat (RF-86, opt-in): `readMessages` may appear in the body of `markReadInChat` only. */
const MARK_READ_FUNCTION = /async function markReadInChat\([^)]*\)[^{]*\{\n([\s\S]*?)\n\}\n/

function splitAllowedSender(source: string): { rest: string; body: string | null } {
  const match = SEND_FUNCTION.exec(code(source))
  const rest = code(source)
    .replace(REUPLOAD_FUNCTION, '')
    .replace(OFFLINE_BATCH_FUNCTION, '')
    .replace(CHAT_SEND_FUNCTION, '')
    .replace(MARK_READ_FUNCTION, '')
  if (match === null) return { rest, body: null }
  return { rest: rest.replace(SEND_FUNCTION, ''), body: match[1] ?? '' }
}

function reuploadBody(source: string): string | null {
  return REUPLOAD_FUNCTION.exec(code(source))?.[1] ?? null
}

/**
 * Names that make the client ask WhatsApp's servers something (RNF-01, RNF-17): a lookup that "falls back to a USync
 * query" when it does not know the answer. The adapter reads its mappings locally only.
 */
const QUERIERS = ['getLIDForPN', 'getLIDsForPNs', 'executeUSyncQuery', 'onWhatsApp', 'pnFromLIDUSync', 'fetchStatus']

/** Where the name of the only send method may appear: its declaration, its wrapper and its single caller. */
const SEND_METHOD_FILES = ['baileys-socket.ts', 'connection.ts', 'self-chat-delivery.ts']

describe('the adapter is read only (RNF-17)', () => {
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts'))

  it('has source files to check', () => {
    expect(files.length).toBeGreaterThan(5)
  })

  for (const file of files) {
    it(`${file} never names a method that sends, sets presence or sends receipts (outside the allowed senders)`, () => {
      const { rest } = splitAllowedSender(readFileSync(join(dir, file), 'utf-8'))
      const found = SENDERS.filter((name) => new RegExp(`\\b${name}\\b`).test(rest))
      expect(found).toEqual([])
    })
  }

  for (const file of files) {
    it(`${file} never names a lookup that falls back to a query to WhatsApp`, () => {
      const found = QUERIERS.filter((name) =>
        new RegExp(`\\b${name}\\b`).test(code(readFileSync(join(dir, file), 'utf-8'))),
      )
      expect(found).toEqual([])
    })
  }

  it('sendMessage appears exactly twice in the adapter: inside sendTextToSelf and sendTextToChat, in baileys-socket.ts', () => {
    const occurrences = files.flatMap((file) => {
      const count = (code(readFileSync(join(dir, file), 'utf-8')).match(/\bsendMessage\b/g) ?? []).length
      return count === 0 ? [] : [`${file}:${count}`]
    })
    expect(occurrences).toEqual([`${SEND_FILE}:2`])
    const { body } = splitAllowedSender(readFileSync(join(dir, SEND_FILE), 'utf-8'))
    expect(body).not.toBeNull()
    expect((body ?? '').match(/\bsendMessage\b/g)).toHaveLength(1)
  })

  it('the sender to a chat checks the id, sends plain text and nothing else, and has one caller (RF-85)', () => {
    const body = CHAT_SEND_FUNCTION.exec(code(readFileSync(join(dir, SEND_FILE), 'utf-8')))?.[1] ?? ''
    expect(body).toMatch(/^\s*if \(!isMessageableJid\(jid\)\) throw/)
    expect(body.match(/\bsendMessage\b/g)).toHaveLength(1)
    expect(body).toMatch(/socket\.sendMessage\(jid, \{ text, linkPreview: null \}\)/)
    expect(body).not.toMatch(/\b(sendPresenceUpdate|readMessages|relayMessage|sendReceipt|sendNode)\b/)
    const naming = files.filter((file) => /\bsendTextToChat\b/.test(code(readFileSync(join(dir, file), 'utf-8'))))
    expect(naming.sort()).toEqual(['baileys-socket.ts', 'chat-sender.ts', 'connection.ts'])
  })

  it('readMessages appears once, inside markReadInChat, which checks the ids and has one caller (RF-86)', () => {
    const occurrences = files.flatMap((file) => {
      const count = (code(readFileSync(join(dir, file), 'utf-8')).match(/\breadMessages\b/g) ?? []).length
      return count === 0 ? [] : [`${file}:${count}`]
    })
    expect(occurrences).toEqual([`${SEND_FILE}:1`])
    const body = MARK_READ_FUNCTION.exec(code(readFileSync(join(dir, SEND_FILE), 'utf-8')))?.[1] ?? ''
    expect(body).toMatch(/^\s*if \(!messages\.every\(.*isMessageableJid/)
    expect(body).toMatch(/socket\.readMessages\(/)
    expect(body).not.toMatch(/\b(sendMessage|sendPresenceUpdate|relayMessage|sendReceipts?|sendNode|chatModify)\b/)
    const naming = files.filter((file) => /\bmarkReadInChat\b/.test(code(readFileSync(join(dir, file), 'utf-8'))))
    expect(naming.sort()).toEqual(['baileys-socket.ts', 'connection.ts', 'read-marker.ts'])
  })

  it('the sender sends to the jid it computes from the authenticated user, as plain text, and nothing else', () => {
    const { body } = splitAllowedSender(readFileSync(join(dir, SEND_FILE), 'utf-8'))
    expect(body).toContain('const jid = selfChatJid(socket.user)')
    expect(body).toMatch(/socket\.sendMessage\(jid, \{ text, linkPreview: null \}\)/)
    expect(body).not.toMatch(/\b(sendPresenceUpdate|readMessages|relayMessage|sendReceipt)\b/)
    // The function takes the socket and the text: no recipient parameter.
    expect(code(readFileSync(join(dir, SEND_FILE), 'utf-8'))).toMatch(
      /async function sendTextToSelf\(socket: BaileysSocket, text: string\): Promise<void>/,
    )
  })

  it('updateMediaMessage appears exactly once in the adapter: inside requestAudioReupload, in baileys-socket.ts', () => {
    const occurrences = files.flatMap((file) => {
      const count = (code(readFileSync(join(dir, file), 'utf-8')).match(/\bupdateMediaMessage\b/g) ?? []).length
      return count === 0 ? [] : [`${file}:${count}`]
    })
    expect(occurrences).toEqual([`${SEND_FILE}:1`])
    const body = reuploadBody(readFileSync(join(dir, SEND_FILE), 'utf-8'))
    expect(body).not.toBeNull()
    expect((body ?? '').match(/\bupdateMediaMessage\b/g)).toHaveLength(1)
  })

  it('the re-upload request touches nothing else that sends: no sendMessage, presence, receipts or relay', () => {
    const body = reuploadBody(readFileSync(join(dir, SEND_FILE), 'utf-8')) ?? ''
    expect(body).toMatch(/socket\.updateMediaMessage\(message\)/)
    expect(body).not.toMatch(/\b(sendMessage|sendPresenceUpdate|readMessages|relayMessage|sendReceipt|sendNode)\b/)
    // The key comes from the request (the message of the owner's own account), and the only thing asked is an audio.
    expect(body).toMatch(/audioMessage/)
  })

  it('sendNode appears exactly once in the adapter: inside requestOfflineBatch, asking only for an offline batch (RNF-17)', () => {
    const occurrences = files.flatMap((file) => {
      const count = (code(readFileSync(join(dir, file), 'utf-8')).match(/\bsendNode\b/g) ?? []).length
      return count === 0 ? [] : [`${file}:${count}`]
    })
    expect(occurrences).toEqual([`${SEND_FILE}:1`])
    const body = OFFLINE_BATCH_FUNCTION.exec(code(readFileSync(join(dir, SEND_FILE), 'utf-8')))?.[1] ?? ''
    expect(body).toMatch(/socket\.sendNode\(\{/)
    expect(body).toMatch(/tag: 'offline_batch'/)
    expect(body).not.toMatch(/\b(sendMessage|sendPresenceUpdate|readMessages|relayMessage|sendReceipt|to:)\b/)
  })

  it('sendTextToSelf is named only where it is declared, wrapped and called', () => {
    const naming = files.filter((file) => /\bsendTextToSelf\b/.test(code(readFileSync(join(dir, file), 'utf-8'))))
    expect(naming.sort()).toEqual([...SEND_METHOD_FILES].sort())
  })

  it('no file of src/ outside src/infrastructure/whatsapp/ imports baileys', () => {
    const src = join(dir, '..', '..')
    const walk = (folder: string): string[] =>
      readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? walk(join(folder, entry.name))
          : entry.name.endsWith('.ts')
            ? [join(folder, entry.name)]
            : [],
      )
    const all = walk(src)
    expect(all.length).toBeGreaterThan(20)
    const offenders = all.filter(
      (file) =>
        !file.startsWith(`${dir}${sep}`) && /['"]baileys(\/[^'"]*)?['"]/.test(code(readFileSync(file, 'utf-8'))),
    )
    expect(offenders).toEqual([])
  })

  it('only baileys-socket.ts and auth-state.ts import Baileys at run time', () => {
    const importing = files.filter(
      (f) =>
        /from 'baileys'/.test(readFileSync(join(dir, f), 'utf-8')) &&
        !/import type/.test(
          readFileSync(join(dir, f), 'utf-8')
            .split('\n')
            .find((l) => l.includes("from 'baileys'")) ?? '',
        ),
    )
    expect(importing.sort()).toEqual(['auth-state.ts', 'baileys-socket.ts'])
  })
})
