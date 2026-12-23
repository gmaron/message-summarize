import { describe, expect, it } from 'vitest'
import { localInstant } from '../../../src/domain/local-time.js'

const BA = 'America/Argentina/Buenos_Aires'

describe('localInstant (RF-84)', () => {
  it('reads a local date and a local date and time', () => {
    expect(localInstant('2026-12-23', BA)).toBe(Date.parse('2026-12-23T03:00:00Z'))
    expect(localInstant('2026-12-23T09:30', BA)).toBe(Date.parse('2026-12-23T12:30:00Z'))
    expect(localInstant('2026-12-23 09:30', BA, 'end')).toBe(Date.parse('2026-12-23T12:30:00Z'))
  })

  it('a date alone as the end takes the whole day in', () => {
    expect(localInstant('2026-12-31', BA, 'end')).toBe(Date.parse('2027-01-01T03:00:00Z'))
  })

  it('uses the offset in force on that day, also when the clocks change', () => {
    expect(localInstant('2026-03-29', 'Europe/Madrid')).toBe(Date.parse('2026-03-28T23:00:00Z'))
    expect(localInstant('2026-03-29', 'Europe/Madrid', 'end')).toBe(Date.parse('2026-03-29T22:00:00Z'))
  })

  it('refuses what is not a date', () => {
    for (const bad of ['', 'today', '2026-02-30', '2026-13-01', '2026-12-23T25:00', '2026-12-23T10:60', '1766448000']) {
      expect(localInstant(bad, BA)).toBeNull()
    }
  })
})
