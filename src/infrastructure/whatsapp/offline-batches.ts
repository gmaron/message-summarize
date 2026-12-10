/**
 * Pulls the whole offline queue, batch after batch.
 *
 * On connecting, WhatsApp announces how many stanzas it held while the device was away (`offline_preview`) and delivers
 * them in batches the client asks for (`offline_batch`). Baileys asks for ONE batch of 100 and never for the next one, so
 * with more than 100 pending WhatsApp keeps the rest, never sends the end mark (`offline`) and holds back the live
 * messages too: the account looks connected and captures nothing. This asks for the next batch each time the previous one
 * arrived (or went quiet), until the end mark, the socket closing or a hard limit.
 *
 * No Baileys here: the adapter feeds the events in and gives the function that sends the request.
 */

/** Size of each batch, the same Baileys asks for. */
export const OFFLINE_BATCH_SIZE = 100
/** With no offline stanza for this long, the batch is taken as delivered and the next one is asked for. */
export const OFFLINE_BATCH_IDLE_MS = 3_000
/** Never more requests than this per connection, whatever the server does. */
export const OFFLINE_BATCH_MAX_REQUESTS = 200

export interface OfflineBatchTimers {
  readonly set: (fn: () => void, ms: number) => unknown
  readonly clear: (handle: unknown) => void
}

export interface OfflineBatchPullerOptions {
  /** Asks WhatsApp for the next batch. Errors are ignored: the next quiet period asks again. */
  readonly request: () => Promise<void>
  readonly batchSize?: number
  readonly idleMs?: number
  readonly maxRequests?: number
  readonly timers?: OfflineBatchTimers
}

export interface OfflineBatchPuller {
  /** The preview arrived: Baileys already asked for the first batch. */
  readonly onPreview: () => void
  /** A stanza of the offline queue arrived. */
  readonly onOfflineStanza: () => void
  /** The end mark arrived, or the socket closed: stop asking. */
  readonly stop: () => void
  /** Requests sent by this puller (not counting the first one, sent by Baileys). */
  readonly requests: () => number
}

const defaultTimers: OfflineBatchTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export function makeOfflineBatchPuller(options: OfflineBatchPullerOptions): OfflineBatchPuller {
  const batchSize = options.batchSize ?? OFFLINE_BATCH_SIZE
  const idleMs = options.idleMs ?? OFFLINE_BATCH_IDLE_MS
  const maxRequests = options.maxRequests ?? OFFLINE_BATCH_MAX_REQUESTS
  const timers = options.timers ?? defaultTimers

  let active = false
  let stopped = false
  let receivedInBatch = 0
  let sent = 0
  let idle: unknown

  const clearIdle = (): void => {
    if (idle !== undefined) timers.clear(idle)
    idle = undefined
  }
  const armIdle = (): void => {
    clearIdle()
    idle = timers.set(next, idleMs)
  }
  function next(): void {
    idle = undefined
    if (!active || stopped) return
    if (sent >= maxRequests) {
      active = false
      return
    }
    sent++
    receivedInBatch = 0
    options.request().catch(() => undefined)
    armIdle()
  }

  return {
    onPreview: () => {
      if (stopped) return
      active = true
      receivedInBatch = 0
      armIdle()
    },
    onOfflineStanza: () => {
      if (!active || stopped) return
      receivedInBatch++
      if (receivedInBatch >= batchSize) {
        clearIdle()
        next()
      } else {
        armIdle()
      }
    },
    stop: () => {
      stopped = true
      active = false
      clearIdle()
    },
    requests: () => sent,
  }
}
