import { describe, expect, it } from 'vitest'
import {
  makeOfflineBatchPuller,
  type OfflineBatchTimers,
} from '../../../src/infrastructure/whatsapp/offline-batches.js'

/** Timers driven by hand: `fire()` runs the pending one, as if its time had come. */
function manualTimers(): OfflineBatchTimers & { fire: () => void; pending: () => boolean } {
  let current: (() => void) | undefined
  return {
    set: (fn) => {
      current = fn
      return fn
    },
    clear: (handle) => {
      if (current === handle) current = undefined
    },
    fire: () => {
      const fn = current
      current = undefined
      fn?.()
    },
    pending: () => current !== undefined,
  }
}

function setup(maxRequests = 200) {
  const timers = manualTimers()
  let requested = 0
  const puller = makeOfflineBatchPuller({
    request: async () => {
      requested++
    },
    batchSize: 3,
    idleMs: 1000,
    maxRequests,
    timers,
  })
  return { puller, timers, requested: () => requested }
}

describe('offline batches: the whole offline queue is pulled (RNF-17)', () => {
  it('asks for nothing before the preview', () => {
    const { puller, timers, requested } = setup()
    puller.onOfflineStanza()
    timers.fire()
    expect(requested()).toBe(0)
  })

  it('asks for the next batch as soon as a full batch arrived', () => {
    const { puller, requested } = setup()
    puller.onPreview()
    puller.onOfflineStanza()
    puller.onOfflineStanza()
    expect(requested()).toBe(0)
    puller.onOfflineStanza()
    expect(requested()).toBe(1)
  })

  it('asks again when the queue goes quiet before a full batch', () => {
    const { puller, timers, requested } = setup()
    puller.onPreview()
    puller.onOfflineStanza()
    timers.fire()
    expect(requested()).toBe(1)
    timers.fire()
    expect(requested()).toBe(2)
  })

  it('stops at the end mark (or when the socket closes)', () => {
    const { puller, timers, requested } = setup()
    puller.onPreview()
    puller.onOfflineStanza()
    puller.stop()
    expect(timers.pending()).toBe(false)
    timers.fire()
    puller.onOfflineStanza()
    puller.onOfflineStanza()
    puller.onOfflineStanza()
    expect(requested()).toBe(0)
  })

  it('never sends more requests than the limit', () => {
    const { puller, timers, requested } = setup(2)
    puller.onPreview()
    for (let i = 0; i < 10; i++) timers.fire()
    expect(requested()).toBe(2)
    expect(puller.requests()).toBe(2)
  })

  it('a failed request is not fatal: the next quiet period asks again', async () => {
    const timers = manualTimers()
    let calls = 0
    const puller = makeOfflineBatchPuller({
      request: async () => {
        calls++
        throw new Error('socket closed')
      },
      timers,
    })
    puller.onPreview()
    timers.fire()
    await Promise.resolve()
    timers.fire()
    expect(calls).toBe(2)
  })
})
