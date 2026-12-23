import type { Prisma } from '@prisma/client'

/**
 * Text search over the shop directory: every word the customer typed must be found in the shop's
 * name, category, area or city, so "dairy shivranjani" or "medical store near me" work.
 */

interface SearchableShop {
  name: string
  category: string
  area: string | null
  city: string
}

// Words people type around the thing they want. When they are all that was typed, they are searched
// for like any other word ("store" finds "Medical Store"); see filterShopsBySearch for "near me".
const FILLER_WORDS = new Set(['shop', 'store', 'near', 'nearby', 'nearest', 'me', 'my', 'in', 'the', 'and', 'of', 'for'])

function normalise(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()
}

/** "groceries" -> "grocer", "sweets" -> "sweet": a stem both the singular and the plural contain. */
function stem(word: string): string {
  if (word.length > 5 && word.endsWith('ies')) return word.slice(0, -3)
  return word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word
}

function parseShopSearch(text: string): string[] {
  const words = normalise(text).split(' ').filter(Boolean).map(stem)
  const meaningful = words.filter((word) => !FILLER_WORDS.has(word))
  if (meaningful.length > 0) return meaningful
  // Only punctuation: search for exactly that, which finds nothing, rather than listing every shop.
  return words.length > 0 ? words : [text.trim()]
}

/** SQL version, for when there is no location to narrow the directory with first. */
function buildShopSearchWhere(words: string[]): Prisma.ShopWhereInput {
  // Plain `contains`: `mode: 'insensitive'` throws on SQLite, whose LIKE ignores ASCII case anyway.
  return {
    AND: words.map((word) => ({
      OR: [
        { name: { contains: word } },
        { category: { contains: word } },
        { area: { contains: word } },
        { city: { contains: word } },
      ],
    })),
  }
}

/** Edit distance that also counts two swapped neighbours ("mlik") as one slip. */
function typingSlips(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  )
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1)
      }
    }
  }
  return rows[a.length][b.length]
}

function isCloseTo(word: string, shopWord: string): boolean {
  if (word.length < 4 || word[0] !== shopWord[0]) return false
  const allowed = word.length >= 8 ? 2 : 1
  // The second comparison covers a word still being typed: "shivrnja" for "shivranjani".
  return (
    typingSlips(word, shopWord) <= allowed ||
    (shopWord.length > word.length && typingSlips(word, shopWord.slice(0, word.length)) <= allowed)
  )
}

/**
 * The shops matching every word, in the order given. Shops matching only with a typing slip are
 * returned just when nothing matches as typed, so "milk" never drags in "Silk House". "Shops near
 * me" names nothing to look for, so it lists every shop given (they are the nearby ones).
 */
function filterShopsBySearch<T extends SearchableShop>(shops: T[], words: string[]): T[] {
  const indexed = shops.map((shop) => {
    const text = normalise([shop.name, shop.category, shop.area, shop.city].filter(Boolean).join(' '))
    // Without spaces too, so "dmart" finds "D-Mart".
    return { shop, text, compactName: normalise(shop.name).replaceAll(' ', ''), shopWords: text.split(' ') }
  })
  const exact = indexed.filter(({ text, compactName }) =>
    words.every((word) => text.includes(word) || compactName.includes(word)),
  )
  if (exact.length > 0) return exact.map(({ shop }) => shop)

  const close = indexed.filter(({ text, shopWords }) =>
    words.every((word) => text.includes(word) || shopWords.some((shopWord) => isCloseTo(word, shopWord))),
  )
  if (close.length === 0 && words.every((word) => FILLER_WORDS.has(word))) return shops
  return close.map(({ shop }) => shop)
}

export { buildShopSearchWhere, filterShopsBySearch, parseShopSearch }
