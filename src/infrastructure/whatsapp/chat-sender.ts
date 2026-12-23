import type { AccountIdentity } from '../../application/ports/account-identity.js'
import { err, ok, type Result } from '../../domain/result.js'
import type { WhatsAppSocket } from './connection.js'
import { isMessageableJid, selfChatJid } from './jid.js'

/** What sending to a chat needs of the connection: the live socket's account and the one method, or null. */
export interface AnyChatSource {
  anyChat(): Pick<WhatsAppSocket, 'user' | 'sendTextToChat'> | null
}

/**
 * - notConnected: nothing was sent.
 * - rejected: nothing was sent; the live account is not the one that was linked, or the id is not a person or a group.
 * - unconfirmed: the send failed or did not finish in time. It MAY have gone out, so nobody retries it alone.
 */
export type ChatSendFailure = 'notConnected' | 'rejected' | 'unconfirmed'

/** Under the 30 s the connector waits for the daemon, so it hears the outcome. */
export const CHAT_SEND_TIMEOUT_MS = 20_000

/**
 * RF-85: sends one text, that the owner asked for, to one chat. The caller has already checked the opt-in and that the
 * chat is one of the account; this checks the account of the socket, as the digest's delivery does (RF-51). There is no
 * queue and no retry: a message to somebody else is sent now or not at all. As in `WhatsAppSelfChatDelivery`, "sent" means
 * written to the socket.
 */
export async function sendToChat(
  connection: AnyChatSource,
  account: AccountIdentity,
  jid: string,
  text: string,
  timeoutMs = CHAT_SEND_TIMEOUT_MS,
): Promise<Result<void, ChatSendFailure>> {
  const chat = connection.anyChat()
  if (chat === null) return err('notConnected')
  const bound = account.get()
  if (bound === null || selfChatJid(chat.user) !== bound || !isMessageableJid(jid)) return err('rejected')
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      chat.sendTextToChat(jid, text),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('send timed out')), timeoutMs)
      }),
    ])
  } catch {
    return err('unconfirmed')
  } finally {
    clearTimeout(timer)
  }
  return ok(undefined)
}
