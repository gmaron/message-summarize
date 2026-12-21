/**
 * The subset of the `ws` package that Baileys' WebSocketClient uses, on top of React Native's WebSocket. Baileys passes
 * an Origin header; React Native's iOS WebSocket accepts headers in its third argument.
 */
import { Buffer } from '@craftzdog/react-native-buffer'
import { EventEmitter } from 'events'

interface WsOptions {
  origin?: string
  headers?: Record<string, string>
}

type NativeSocket = {
  readyState: number
  binaryType: string
  send(data: unknown): void
  close(): void
  onopen: (() => void) | null
  onclose: ((e: { code: number; reason: string }) => void) | null
  onerror: ((e: { message?: string }) => void) | null
  onmessage: ((e: { data: unknown }) => void) | null
}

type NativeSocketCtor = new (
  url: string,
  protocols?: string[],
  options?: { headers: Record<string, string> },
) => NativeSocket

export default class WebSocket extends EventEmitter {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3

  private readonly socket: NativeSocket

  constructor(url: string, options: WsOptions = {}) {
    super()
    const Native = (globalThis as unknown as { WebSocket: NativeSocketCtor }).WebSocket
    const headers = { ...(options.headers ?? {}), ...(options.origin ? { Origin: options.origin } : {}) }
    this.socket = new Native(url, undefined, { headers })
    this.socket.binaryType = 'arraybuffer'
    this.socket.onopen = () => this.emit('open')
    this.socket.onclose = (e) => this.emit('close', e.code, Buffer.from(e.reason ?? ''))
    this.socket.onerror = (e) => this.emit('error', new Error(e.message ?? 'websocket error'))
    this.socket.onmessage = (e) => {
      const data = typeof e.data === 'string' ? Buffer.from(e.data) : Buffer.from(e.data as ArrayBuffer)
      this.emit('message', data, typeof e.data !== 'string')
    }
  }

  get readyState(): number {
    return this.socket.readyState
  }

  send(data: Uint8Array | string, cb?: (err?: Error) => void): void {
    try {
      this.socket.send(typeof data === 'string' ? data : new Uint8Array(data).buffer)
      cb?.()
    } catch (e) {
      cb?.(e as Error)
    }
  }

  close(): void {
    this.socket.close()
  }
}
