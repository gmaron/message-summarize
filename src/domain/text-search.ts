/** The combining marks left by decomposing accented letters. */
const MARKS = /\p{Mn}/gu

/** Text as it is compared in a search: without case or accents ("Reunión" and "REUNION" are the same). */
export const foldText = (text: string): string => text.normalize('NFD').replace(MARKS, '').toLowerCase()

/** The words of a query, folded. Every one of them has to be in a text for it to match. */
export const searchTerms = (query: string): readonly string[] => [
  ...new Set(
    foldText(query)
      .split(/\s+/)
      .filter((term) => term !== ''),
  ),
]

/** Whether every term is somewhere in the texts together. No terms match nothing. */
export function matchesTerms(terms: readonly string[], texts: readonly (string | null)[]): boolean {
  if (terms.length === 0) return false
  const haystack = foldText(texts.filter((text) => text !== null).join('\n'))
  return terms.every((term) => haystack.includes(term))
}
