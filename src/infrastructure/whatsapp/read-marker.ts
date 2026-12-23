import type { AccountIdentity } from '../../application/ports/account-identity.js'
import { err, ok, type Result } from '../../domain/result.js'
import type { WhatsAppSocket } from './connection.js'
import { isGroupJid, isLid, isMessageableJid, normalizeJid, selfChatJid } from './jid.js'

/** An incoming message to mark as read, as it is stored. */
export interface ReadTarget {
  readonly id: string
  /** Who wrote it, as the program names them. */
  readonly senderId: string | null
  /** The chat and the author as the platform wrote them, null for a message stored before they were kept. */
  readonly keyChat: string | null
  readonly keySender: string | null
}

/** What marking a chat as read needs of the connection. */
export interface ReadMarkSource {
  readMarker(): Pick<WhatsAppSocket, 'user' | 'markReadInChat'> | null
  aliasesOf?(id: string): Promise<string[]>
}

/**
 * - notConnected, rejected: nothing was sent (see `ChatSendFailure`).
 * - unconfirmed: it failed or did not finish in time. Trying again does no harm.
 */
export type ReadMarkFailure = 'notConnected' | 'rejected' | 'unconfirmed'

/** With the 20 s of a message sent before it, still under the 30 s the connector waits for the daemon. */
export const READ_MARK_TIMEOUT_MS = 7_000

/**
 * RF-86: tells WhatsApp that the owner read these messages of one chat, as opening it on the phone does. The caller has
 * checked the opt-in and the chat; this checks the account of the socket, as sending does (RF-85).
 *
 * A receipt has to name the chat and the author the way WhatsApp wrote them in the message (a number or a LID). For a
 * message stored before that was kept, the LID is used when it is known, and the number otherwise.
 */
export async function markRead(
  connection: ReadMarkSource,
  account: AccountIdentity,
  chatId: string,
  targets: readonly ReadTarget[],
  timeoutMs = READ_MARK_TIMEOUT_MS,
): Promise<Result<void, ReadMarkFailure>> {
  const marker = connection.readMarker()
  if (marker === null) return err('notConnected')
  const bound = account.get()
  if (bound === null || selfChatJid(marker.user) !== bound || !isMessageableJid(chatId)) return err('rejected')

  const known = new Map<string, Promise<string>>()
  const addressOf = (id: string): Promise<string> => {
    const found =
      known.get(id) ??
      Promise.resolve(connection.aliasesOf?.(id) ?? []).then(
        (aliases) => aliases.find(isLid) ?? id,
        () => id,
      )
    known.set(id, found)
    return found
  }
  const isGroup = isGroupJid(chatId)
  let timer: ReturnType<typeof setTimeout> | undefined
  const work = async (): Promise<void> => {
    const keys = []
    for (const target of targets) {
      const sender = target.keySender ?? target.senderId
      // In a group the receipt goes with the author: without one there is nothing to say.
      if (isGroup && sender === null) continue
      keys.push({
        id: target.id,
        chat: isGroup ? chatId : normalizeJid(target.keyChat ?? (await addressOf(chatId))),
        sender: isGroup && sender !== null ? normalizeJid(target.keySender ?? (await addressOf(sender))) : null,
      })
    }
    if (keys.length > 0) await marker.markReadInChat(keys)
  }
  try {
    await Promise.race([
      work(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('read mark timed out')), timeoutMs)
      }),
    ])
  } catch {
    return err('unconfirmed')
  } finally {
    clearTimeout(timer)
  }
  return ok(undefined)
}
