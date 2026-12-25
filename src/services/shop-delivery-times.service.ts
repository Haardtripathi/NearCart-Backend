import { createHash } from 'node:crypto'

import { Prisma } from '@prisma/client'

import { getCachedJson, shopDirectoryCacheKey } from '../lib/cache'
import prisma from '../lib/prisma'
import { haversineDistanceKm } from '../utils/geo'
import { percentile, type DeliveryTimes, travelMinutesForDistance } from './delivery-eta.service'

/**
 * How long a shop's recent orders really took, checkout to doorstep, for `etaRange`.
 *
 * - Only DELIVERED orders count. A cancelled order and one the driver took back to the shop are
 *   both stored as CANCELLED (see `mapInventorySalesOrderStatus`), so neither is ever read.
 * - Saver orders are left out (the customer chose a slower delivery) and so are pickup orders.
 * - Under 5 minutes or over 3 hours is a test order, or a delivery nobody marked as done.
 * - Below MIN_ORDERS the shop has no usable history and the formula is used: with fewer, one slow
 *   evening would decide the whole range.
 */
const MIN_ORDERS = 8
const MAX_ORDERS_PER_SHOP = 50
const WINDOW_DAYS = 60
const MIN_PLAUSIBLE_MINUTES = 5
const MAX_PLAUSIBLE_MINUTES = 180
const CACHE_TTL_SECONDS = 600

interface DeliveredOrderRow {
  shopRecordId: string
  // Text or a Date depending on the driver; `new Date()` reads both.
  placedAt: string | Date
  deliveredAt: string | Date
  latitude: number | null
  longitude: number | null
}

interface ShopLocation {
  id: string
  latitude: number | null
  longitude: number | null
}

async function loadShopDeliveryTimes(shops: ShopLocation[]): Promise<Record<string, DeliveryTimes>> {
  const since = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000)
  // One query for the whole list. The window function caps each shop on its own, so a busy shop
  // can't crowd a quiet one out and the result never grows with the order table.
  const rows = await prisma.$queryRaw<DeliveredOrderRow[]>`
    SELECT "shopRecordId", "placedAt", "deliveredAt", "latitude", "longitude" FROM (
      SELECT "shopRecordId", "placedAt", "deliveredAt", "latitude", "longitude",
             ROW_NUMBER() OVER (PARTITION BY "shopRecordId" ORDER BY "placedAt" DESC) AS "recency"
      FROM "Order"
      WHERE "shopRecordId" IN (${Prisma.join(shops.map((shop) => shop.id))})
        AND "status" = 'DELIVERED'
        AND "deliveredAt" IS NOT NULL
        AND "deliverySpeed" = 'STANDARD'
        AND "deliverFrom" IS NULL
        AND "paymentMethod" <> 'PAY_ON_PICKUP'
        AND "placedAt" >= ${since}
    )
    WHERE "recency" <= ${MAX_ORDERS_PER_SHOP}
  `

  const result: Record<string, DeliveryTimes> = {}
  for (const shop of shops) {
    const minutes: number[] = []
    const travel: number[] = []

    for (const row of rows) {
      if (row.shopRecordId !== shop.id) continue
      const taken = (new Date(row.deliveredAt).getTime() - new Date(row.placedAt).getTime()) / 60_000
      if (!(taken >= MIN_PLAUSIBLE_MINUTES && taken <= MAX_PLAUSIBLE_MINUTES)) continue
      minutes.push(taken)
      if (shop.latitude != null && shop.longitude != null && row.latitude != null && row.longitude != null) {
        travel.push(
          travelMinutesForDistance(haversineDistanceKm(shop.latitude, shop.longitude, row.latitude, row.longitude)),
        )
      }
    }

    if (minutes.length < MIN_ORDERS) continue
    // Only these three totals leave this function — never an order's own time or place.
    result[shop.id] = {
      fastMinutes: percentile(minutes, 0.2),
      slowMinutes: percentile(minutes, 0.8),
      typicalTravelMinutes: travel.length > 0 ? percentile(travel, 0.5) : null,
    }
  }

  return result
}

/** Delivery times by shop id, one query for all of them. Shops without enough orders are absent. */
async function getShopDeliveryTimes(shops: ShopLocation[]): Promise<Record<string, DeliveryTimes>> {
  if (shops.length === 0) return {}
  const ids = shops.map((shop) => shop.id).sort()
  const key = createHash('sha1').update(ids.join()).digest('hex')

  return getCachedJson(shopDirectoryCacheKey('shop-delivery-times', key), CACHE_TTL_SECONDS, () =>
    loadShopDeliveryTimes(shops),
  )
}

export { getShopDeliveryTimes, MIN_ORDERS }
