import { describe, expect, it } from 'vitest'
import { matchesTerms, searchTerms } from '../../../src/domain/text-search.js'

describe('text search (RF-84)', () => {
  it('ignores case and accents on both sides', () => {
    expect(matchesTerms(searchTerms('REUNION'), ['La reunión es mañana'])).toBe(true)
    expect(matchesTerms(searchTerms('reunión'), ['REUNION'])).toBe(true)
  })

  it('needs every word, in the text or in the transcript', () => {
    expect(matchesTerms(searchTerms('turno  jueves'), ['El turno', 'es el jueves'])).toBe(true)
    expect(matchesTerms(searchTerms('turno viernes'), ['El turno', null])).toBe(false)
  })

  it('a blank query matches nothing', () => {
    expect(matchesTerms(searchTerms('  '), ['anything'])).toBe(false)
  })
})
