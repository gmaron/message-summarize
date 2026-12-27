import type { Server } from 'node:http'

export interface DoorOptions {
  readonly publicUrl: string
  readonly clientId: string
  readonly clientSecret: string
  readonly signingKey: string
  readonly log?: boolean
  handle(method: string, params?: unknown): Promise<object>
  readonly selfRegistered?: {
    readonly approvalKey: string
    readonly sends?: boolean
    handle(method: string, params?: unknown): Promise<object>
  }
}
export function createDoor(options: DoorOptions): Server
