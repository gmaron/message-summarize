import { describe, expect, it, vi } from 'vitest'
import { type AnyChatSource, sendToChat } from '../../../src/infrastructure/whatsapp/chat-sender.js'
import { InMemoryAccountIdentity } from '../../support/application-fakes.js'

const ME = '9913174261432@s.whatsapp.net'
const OTHER_ACCOUNT = '9916244224364@s.whatsapp.net'
const ANA = '9911963367943@s.whatsapp.net'

function source(send: () => Promise<void> = async () => undefined, user = '9913174261432:4@s.whatsapp.net') {
  const sendTextToChat = vi.fn(send)
  const connection: AnyChatSource = { anyChat: () => ({ user: { id: user }, sendTextToChat }) }
  return { connection, sendTextToChat }
}

describe('sendToChat (RF-85)', () => {
  it('sends the text as it is, once', async () => {
    const { connection, sendTextToChat } = source()
    expect((await sendToChat(connection, new InMemoryAccountIdentity(ME), ANA, 'hola\n')).ok).toBe(true)
    expect(sendTextToChat.mock.calls).toEqual([[ANA, 'hola\n']])
  })

  it('sends nothing when it is not connected', async () => {
    const result = await sendToChat({ anyChat: () => null }, new InMemoryAccountIdentity(ME), ANA, 'hola')
    expect(result).toEqual({ ok: false, error: 'notConnected' })
  })

  it.each([
    ['another account is linked', OTHER_ACCOUNT, ANA],
    ['no account is bound', null, ANA],
    ['the id is a broadcast', ME, 'status@broadcast'],
  ])('sends nothing when %s', async (_name, bound, to) => {
    const { connection, sendTextToChat } = source()
    const result = await sendToChat(connection, new InMemoryAccountIdentity(bound), to, 'hola')
    expect(result).toEqual({ ok: false, error: 'rejected' })
    expect(sendTextToChat).not.toHaveBeenCalled()
  })

  it('a send that fails or hangs is unconfirmed, and is not tried again', async () => {
    for (const send of [() => Promise.reject(new Error('x')), () => new Promise<void>(() => undefined)]) {
      const { connection, sendTextToChat } = source(send)
      const result = await sendToChat(connection, new InMemoryAccountIdentity(ME), ANA, 'hola', 10)
      expect(result).toEqual({ ok: false, error: 'unconfirmed' })
      expect(sendTextToChat).toHaveBeenCalledTimes(1)
    }
  })
})
