import prisma from '../lib/prisma'
import { effectiveServiceRadiusKm, haversineDistanceKm } from '../utils/geo'
import { buildMeta } from '../utils/response'
import { PUBLIC_DELIVERING_SHOP_WHERE } from './public-storefront.service'
import { sendPushToCustomer } from './push-notification.service'

/**
 * "Tell me when you're here": a customer with no shop in reach leaves the place, and gets one push
 * once a shop delivers there. Admins see where people wait, so they know where to look for shops.
 */

/** Three decimals is about 100 m: enough to know whether a shop reaches it, not which door it is. */
const PLACE_DECIMALS = 3
/** What an admin sees is rounder still: about a kilometre. */
const MAP_DECIMALS = 2
const MAX_AGE_DAYS = 180
const MAX_ROWS = 5_000
const MAX_AREAS = 100

interface AreaRequestInput {
  lat: number
  lng: number
  area?: string | undefined
}

const round = (degrees: number, decimals: number) => Number(degrees.toFixed(decimals))

async function getAreaRequest(userId: string) {
  const waiting = await prisma.areaRequest.findUnique({ where: { userId }, select: { latitude: true, longitude: true } })
  return { item: waiting, meta: buildMeta() }
}

/** One place per customer: the last one they asked for. */
async function saveAreaRequest(userId: string, input: AreaRequestInput) {
  const place = {
    latitude: round(input.lat, PLACE_DECIMALS),
    longitude: round(input.lng, PLACE_DECIMALS),
    area: input.area || null,
    createdAt: new Date(),
  }
  await prisma.areaRequest.upsert({ where: { userId }, update: place, create: { userId, ...place } })
  return getAreaRequest(userId)
}

async function removeAreaRequest(userId: string) {
  await prisma.areaRequest.deleteMany({ where: { userId } })
  return { item: null, meta: buildMeta() }
}

/** Returns how many customers got a push. */
async function tellWaitingAreas(now: Date = new Date()): Promise<number> {
  await prisma.areaRequest.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - MAX_AGE_DAYS * 86_400_000) } } })
  const waiting = await prisma.areaRequest.findMany({ orderBy: { createdAt: 'asc' }, take: MAX_ROWS })
  if (waiting.length === 0) return 0

  const shops = await prisma.shop.findMany({
    where: { ...PUBLIC_DELIVERING_SHOP_WHERE, latitude: { not: null }, longitude: { not: null } },
    select: { name: true, slug: true, latitude: true, longitude: true, serviceRadiusKm: true },
  })
  let sent = 0

  for (const { userId, latitude, longitude } of waiting) {
    const inReach = shops
      .map((shop) => ({ shop, km: haversineDistanceKm(latitude, longitude, shop.latitude!, shop.longitude!) }))
      .filter(({ shop, km }) => km <= effectiveServiceRadiusKm(shop))
      .sort((a, b) => a.km - b.km)
    const nearest = inReach[0]?.shop
    if (!nearest) continue

    // Deleted first, so nobody is told twice, also when two runs overlap.
    const { count } = await prisma.areaRequest.deleteMany({ where: { userId } })
    if (count === 0) continue
    await sendPushToCustomer(userId, {
      title: 'NearCart is in your area now',
      body: inReach.length === 1 ? `${nearest.name} delivers to you.` : `${nearest.name} and ${inReach.length - 1} more deliver to you.`,
      data: { eventType: 'AREA_OPEN', shopSlug: nearest.slug, shopName: nearest.name },
    })
    sent += 1
  }

  return sent
}

/** For NearCart admins, through NearCart-Inventory: how many wait where, never who. */
async function listWaitingAreas() {
  const waiting = await prisma.areaRequest.findMany({ orderBy: { createdAt: 'desc' }, take: MAX_ROWS })
  const areas = new Map<string, { area: string | null; latitude: number; longitude: number; customers: number; lastAskedAt: Date }>()
  for (const { latitude, longitude, area, createdAt } of waiting) {
    const place = { latitude: round(latitude, MAP_DECIMALS), longitude: round(longitude, MAP_DECIMALS) }
    const key = `${place.latitude},${place.longitude}`
    const seen = areas.get(key)
    if (seen) {
      seen.customers += 1
      seen.area ??= area
    } else areas.set(key, { area, ...place, customers: 1, lastAskedAt: createdAt })
  }
  return {
    customers: waiting.length,
    items: [...areas.values()].sort((a, b) => b.customers - a.customers || b.lastAskedAt.getTime() - a.lastAskedAt.getTime()).slice(0, MAX_AREAS),
  }
}

export { getAreaRequest, listWaitingAreas, removeAreaRequest, saveAreaRequest, tellWaitingAreas }
