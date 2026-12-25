import { createHttpError } from '../utils/httpError'
import { haversineDistanceKm } from '../utils/geo'
import { listInventoryNotices, type InventoryNotice } from './inventory-client.service'

/**
 * NearCart's own notices (rain, curfew, festival) and the pause on new orders they may bring. An
 * admin writes them in the Partner app; NearCart-Inventory keeps them. Here they are only read,
 * and never at the cost of an order: when they can't be read, the last known ones count.
 */

const FRESH_MS = 30_000
/** Older than this is worth waiting for; younger ones are renewed in the background. */
const USABLE_MS = 5 * 60_000

interface Point {
  latitude: number | null | undefined
  longitude: number | null | undefined
}

let known: InventoryNotice[] = []
let readAt = 0
let reading: Promise<void> | null = null

async function runningNotices(): Promise<InventoryNotice[]> {
  const age = Date.now() - readAt
  if (age > FRESH_MS) {
    reading ??= listInventoryNotices()
      .then((items) => { known = items })
      .catch((error: unknown) => console.warn('[notices] Not read, using the last known ones', error instanceof Error ? error.message : error))
      .finally(() => { readAt = Date.now(); reading = null })
    if (age > USABLE_MS) await reading
  }
  return known.filter((notice) => new Date(notice.endsAt).getTime() > Date.now())
}

/** For tests: read again at the next look. */
function forgetNotices(): void {
  known = []
  readAt = 0
}

function covers(notice: InventoryNotice, { latitude, longitude }: Point): boolean {
  if (notice.radiusKm == null || notice.latitude == null || notice.longitude == null) return true
  if (latitude == null || longitude == null) return false
  return haversineDistanceKm(notice.latitude, notice.longitude, latitude, longitude) <= notice.radiusKm
}

/** What a customer at this place sees. */
async function noticesAt(point: Point) {
  return (await runningNotices())
    .filter((notice) => covers(notice, point))
    .map(({ id, title, message, pausesOrders, endsAt }) => ({ id, title, message, pausesOrders, endsAt }))
}

/** No order while the shop or the door is inside a paused area. */
async function assertOrdersNotPaused(places: Point[]): Promise<void> {
  const pause = (await runningNotices()).find((notice) => notice.pausesOrders && places.some((place) => covers(notice, place)))
  if (!pause) return
  const until = new Date(pause.endsAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', hour: 'numeric', minute: '2-digit' })
  throw createHttpError(409, `${pause.title}: no new orders here until ${until}. ${pause.message}`, { code: 'ORDERS_PAUSED', until: pause.endsAt })
}

export { assertOrdersNotPaused, forgetNotices, noticesAt }
