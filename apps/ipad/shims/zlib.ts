/** The zlib calls Baileys makes for history sync (`inflate`, `createInflate`), on pako. */
import { Buffer } from '@craftzdog/react-native-buffer'
import { Inflate, inflate as pakoInflate } from 'pako'
import { Transform } from 'readable-stream'

export function inflate(data: Uint8Array, cb: (err: Error | null, out?: Buffer) => void): void {
  try {
    cb(null, Buffer.from(pakoInflate(data)))
  } catch (e) {
    cb(e as Error)
  }
}

export function inflateSync(data: Uint8Array): Buffer {
  return Buffer.from(pakoInflate(data))
}

export function createInflate(): Transform {
  const inflater = new Inflate()
  const chunks: Uint8Array[] = []
  inflater.onData = (chunk: Uint8Array) => chunks.push(chunk)
  const stream: Transform = new Transform({
    transform(chunk: Uint8Array, _enc: string, done: (err?: Error | null) => void) {
      inflater.push(chunk, false)
      for (const c of chunks.splice(0)) stream.push(Buffer.from(c))
      done(inflater.err ? new Error(inflater.msg) : null)
    },
    flush(done: (err?: Error | null) => void) {
      inflater.push(new Uint8Array(0), true)
      for (const c of chunks.splice(0)) stream.push(Buffer.from(c))
      done(inflater.err ? new Error(inflater.msg) : null)
    },
  })
  return stream
}
