const DAY_MS = 86_400_000
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/

/** How far the wall clock of the time zone is from UTC at an instant, in ms. */
function offsetAt(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(instant)
  const n = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0)
  const wall = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'))
  return wall - Math.floor(instant / 1000) * 1000
}

/**
 * The instant of a local date ("2026-12-23") or date and time ("2026-12-23T09:30") in a time zone, in epoch ms, or null
 * when it is not one. A date alone is its first instant or, as the `end` of a range, the first instant of the next day
 * (so the whole day is inside).
 */
export function localInstant(text: string, timeZone: string, edge: 'start' | 'end' = 'start'): number | null {
  const match = LOCAL.exec(text.trim())
  if (match === null) return null
  const [year, month, day, hour, minute] = match.slice(1).map((part) => (part === undefined ? 0 : Number(part))) as [
    number,
    number,
    number,
    number,
    number,
  ]
  const midnight = Date.UTC(year, month - 1, day)
  const date = new Date(midnight)
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || hour > 23 || minute > 59) return null
  const wall =
    match[4] === undefined ? midnight + (edge === 'end' ? DAY_MS : 0) : midnight + hour * 3_600_000 + minute * 60_000
  // The offset in force at that wall time, not at the first guess: they differ around a change of the clocks.
  const guess = wall - offsetAt(wall, timeZone)
  return wall - offsetAt(guess, timeZone)
}
