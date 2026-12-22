/**
 * Day 6 of the spike: did every message of the offline queue arrive? The test phone sends numbered messages ("1",
 * "2", ... "300") while the iPad app is closed; on opening, this says which numbers never arrived.
 */
const NUMBERED = /^\s*#?(\d{1,5})\b/

export function messageNumber(text: string | null | undefined): number | undefined {
  const match = text ? NUMBERED.exec(text) : null
  return match ? Number(match[1]) : undefined
}

export interface QueueCheck {
  readonly received: number
  readonly highest: number
  readonly missing: readonly number[]
}

export function checkQueue(seen: Iterable<number>): QueueCheck {
  const set = new Set(seen)
  const highest = set.size === 0 ? 0 : Math.max(...set)
  const missing: number[] = []
  for (let n = 1; n <= highest; n++) if (!set.has(n)) missing.push(n)
  return { received: set.size, highest, missing }
}
