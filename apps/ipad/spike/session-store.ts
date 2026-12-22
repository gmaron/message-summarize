/**
 * Keeps the WhatsApp session of the spike in one JSON file in the app's documents folder, which iOS encrypts while
 * the iPad is locked. It is the session of a test number: the product version keeps the keys in the Keychain.
 */
import {
  type AuthenticationCreds,
  type AuthenticationState,
  BufferJSON,
  initAuthCreds,
  proto,
  type SignalDataTypeMap,
} from 'baileys'
import { File, Paths } from 'expo-file-system'

type KeyStore = { [T in keyof SignalDataTypeMap]?: Record<string, SignalDataTypeMap[T]> }

interface Stored {
  creds: AuthenticationCreds
  keys: KeyStore
}

const file = () => new File(Paths.document, 'wa-session.json')

export interface SessionStore {
  readonly state: AuthenticationState
  /** Writes the session now. Baileys calls it on every credential update; key changes also land here. */
  readonly save: () => Promise<void>
}

export async function loadSession(): Promise<SessionStore> {
  const f = file()
  const stored: Stored = f.exists
    ? (JSON.parse(await f.text(), BufferJSON.reviver) as Stored)
    : { creds: initAuthCreds(), keys: {} }

  let writing = Promise.resolve()
  const save = (): Promise<void> => {
    writing = writing.then(() => {
      const target = file()
      if (!target.exists) target.create()
      target.write(JSON.stringify(stored, BufferJSON.replacer))
    })
    return writing
  }

  const state: AuthenticationState = {
    creds: stored.creds,
    keys: {
      get: async (type, ids) => {
        const bucket = (stored.keys[type] ?? {}) as Record<string, unknown>
        const out: Record<string, unknown> = {}
        for (const id of ids) {
          let value = bucket[id]
          if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value)
          out[id] = value
        }
        return out as never
      },
      set: async (data) => {
        for (const type of Object.keys(data) as (keyof SignalDataTypeMap)[]) {
          const bucket = (stored.keys[type] ?? {}) as Record<string, unknown>
          for (const [id, value] of Object.entries(data[type] ?? {})) {
            if (value === null || value === undefined) delete bucket[id]
            else bucket[id] = value
          }
          ;(stored.keys as Record<string, unknown>)[type] = bucket
        }
        await save()
      },
    },
  }
  return { state, save }
}

export function deleteSession(): void {
  const f = file()
  if (f.exists) f.delete()
}
