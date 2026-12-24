import type { SearchMiss, Shop } from '@prisma/client'

import prisma from '../lib/prisma'
import { effectiveServiceRadiusKm, haversineDistanceKm } from '../utils/geo'
import { buildMeta } from '../utils/response'
import { PUBLIC_SHOP_WHERE } from './public-storefront.service'

/**
 * What customers look for and no shop near them has. Shops see the words and how many customers
 * typed them, never who, so they know what to put on the shelf.
 */

const KEEP_DAYS = 30
const MAX_PER_CUSTOMER = 100
/** "sham", a pause, then "shampoo": one search, so the shorter word goes. */
const STILL_TYPING_MS = 10 * 60_000
/** Two decimals is about a kilometre: enough for "near this shop", too rough for an address. */
const AREA_DECIMALS = 2
const MAX_ROWS = 5_000
const MAX_TERMS = 40
const MAX_WAITING = 40

interface SearchMissInput {
  q: string
  lat: number
  lng: number
}

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000)
const roughly = (degrees: number) => Number(degrees.toFixed(AREA_DECIMALS))

function normalizeTerm(q: string): string {
  return q.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim()
}

async function recordSearchMiss(userId: string, input: SearchMissInput) {
  const term = normalizeTerm(input.q)
  const where = { latitude: roughly(input.lat), longitude: roughly(input.lng) }
  const now = new Date()

  await prisma.searchMiss.deleteMany({ where: { userId, createdAt: { lt: daysAgo(KEEP_DAYS) } } })
  const own = await prisma.searchMiss.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } })
  const typedOnTheWay = own.filter(
    (miss) => miss.term !== term && term.startsWith(miss.term) && now.getTime() - miss.createdAt.getTime() < STILL_TYPING_MS,
  )
  const tooMany = own.slice(0, Math.max(0, own.length - MAX_PER_CUSTOMER + 1))
  const remove = [...typedOnTheWay, ...tooMany].map((miss) => miss.id)
  if (remove.length > 0) await prisma.searchMiss.deleteMany({ where: { id: { in: remove } } })

  await prisma.searchMiss.upsert({
    where: { userId_term: { userId, term } },
    update: { ...where, createdAt: now },
    create: { userId, term, ...where },
  })
  return { item: { term }, meta: buildMeta() }
}

function isNear(miss: SearchMiss, shop: Shop): boolean {
  return (
    shop.latitude != null &&
    shop.longitude != null &&
    haversineDistanceKm(miss.latitude, miss.longitude, shop.latitude, shop.longitude) <= effectiveServiceRadiusKm(shop)
  )
}

/** For the shop's own app, through NearCart-Inventory: one organization, all its branches or some. */
async function listShopDemand(scope: { organizationId: string; branchIds?: string[] | undefined }) {
  const shops = await prisma.shop.findMany({
    where: {
      ...PUBLIC_SHOP_WHERE,
      inventoryOrganizationId: scope.organizationId,
      ...(scope.branchIds ? { OR: [{ inventoryBranchId: { in: scope.branchIds } }, { inventoryBranchId: null }] } : {}),
    },
  })
  if (shops.length === 0) return { days: KEEP_DAYS, searches: [], waiting: [] }

  const [misses, alerts] = await Promise.all([
    prisma.searchMiss.findMany({ where: { createdAt: { gte: daysAgo(KEEP_DAYS) } }, orderBy: { createdAt: 'desc' }, take: MAX_ROWS }),
    prisma.stockAlert.findMany({ where: { shopId: { in: shops.map((shop) => shop.id) } }, select: { productId: true, variantId: true } }),
  ])

  // One row per customer and word, so rows are customers. Newest first, so the first is the last search.
  const searches = new Map<string, { term: string; customers: number; lastSearchedAt: Date }>()
  for (const miss of misses) {
    if (!shops.some((shop) => isNear(miss, shop))) continue
    const seen = searches.get(miss.term)
    if (seen) seen.customers += 1
    else searches.set(miss.term, { term: miss.term, customers: 1, lastSearchedAt: miss.createdAt })
  }

  const waiting = new Map<string, { productId: string; variantId: string; customers: number }>()
  for (const { productId, variantId } of alerts) {
    const seen = waiting.get(variantId)
    if (seen) seen.customers += 1
    else waiting.set(variantId, { productId, variantId, customers: 1 })
  }

  return {
    days: KEEP_DAYS,
    searches: [...searches.values()]
      .sort((a, b) => b.customers - a.customers || b.lastSearchedAt.getTime() - a.lastSearchedAt.getTime())
      .slice(0, MAX_TERMS),
    waiting: [...waiting.values()].sort((a, b) => b.customers - a.customers).slice(0, MAX_WAITING),
  }
}

export { listShopDemand, recordSearchMiss }
