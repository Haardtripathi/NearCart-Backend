import { chooseSize, packAmount, readShoppingList, type ListLine } from '../utils/shoppingList'
import { searchShopsForItems } from './public-storefront.service'

const SHOPS_SHOWN = 5
const CHOICES_PER_LINE = 5
/** Each line is one search over all the shops. */
const SEARCHES_AT_ONCE = 5

type FoundShop = Awaited<ReturnType<typeof searchShopsForItems>>['shops'][number]
type FoundItem = FoundShop['items'][number]

function pickFor(line: ListLine, item: FoundItem) {
  const sizes = item.variants.length > 0
    ? item.variants.map((size) => ({ id: size.id, amount: packAmount(size.name) ?? (item.variants.length === 1 ? packAmount(item.name) : null), available: size.stock.availableQty }))
    : [{ id: item.variantId, amount: packAmount(item.name), available: item.availableQty }]
  const chosen = chooseSize(line, sizes, item.variantId)
  if (!chosen) return null
  const price = item.variants.find((size) => size.id === chosen.id)?.price ?? item.price
  return { variantId: chosen.id, quantity: chosen.quantity, exact: chosen.exact, total: price * chosen.quantity }
}

/** The nearby shops that have most of the list, each with what would go in the cart. */
async function matchShoppingList(input: { text: string; lat: number; lng: number; shopId?: string | undefined; lang?: string | undefined }) {
  const { lines, leftOut } = readShoppingList(input.text)
  const at = { latitude: input.lat, longitude: input.lng }
  const answers: Array<Awaited<ReturnType<typeof searchShopsForItems>>> = new Array(lines.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(SEARCHES_AT_ONCE, lines.length) }, async () => {
      while (next < lines.length) {
        const index = next++
        answers[index] = await searchShopsForItems(lines[index]!.name, at, { shopId: input.shopId, language: input.lang })
      }
    }),
  )

  const shops = new Map<string, { shop: FoundShop['shop']; lines: Array<{ line: number; options: Array<{ product: FoundItem; pick: NonNullable<ReturnType<typeof pickFor>> }> }> }>()
  answers.forEach((answer, line) => {
    for (const { shop, items } of answer.shops) {
      const best = Math.max(...items.map((item) => item.relevance))
      const options = items
        .flatMap((product) => {
          const pick = pickFor(lines[line]!, product)
          return pick ? [{ product, pick }] : []
        })
        // Among products that answer the words equally well, the one sold in the asked amount.
        .sort((a, b) => Number(b.product.relevance === best && b.pick.exact) - Number(a.product.relevance === best && a.pick.exact) || b.product.relevance - a.product.relevance)
        .slice(0, CHOICES_PER_LINE)
      if (options.length === 0) continue
      const entry = shops.get(shop.id) ?? { shop, lines: [] }
      entry.lines.push({ line, options })
      shops.set(shop.id, entry)
    }
  })

  const ranked = [...shops.values()]
    .map((entry) => ({ ...entry, found: entry.lines.length, total: entry.lines.reduce((sum, { options }) => sum + options[0]!.pick.total, 0) }))
    .sort((a, b) => b.found - a.found || Number(b.shop.isOpenNow) - Number(a.shop.isOpenNow) || a.total - b.total)
    .slice(0, SHOPS_SHOWN)
  return { lines: lines.map(({ text, name, count, amount }) => ({ text, name, count, amount })), leftOut, shops: ranked }
}

export { matchShoppingList }
