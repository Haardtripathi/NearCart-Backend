import { createHttpError } from '../utils/httpError'
import { haversineDistanceKm } from '../utils/geo'
import { listInventoryNotices, type InventoryNotice } from './inventory-client.service'

/**
 * NearCart's own notices (rain, curfew, festival) and the pause on new orders they may bring. An
 * admin writes them in the Partner app; NearCart-Inventory keeps them. Here they are only read,
 * and never at the cost of an order: when they can't be read, the last known ones count.
 */

const FRESH_MS = 30_000
/** Nobody waits longer than this for a slow answer. */
const LONGEST_WAIT_MS = 3_000

interface Point {
  latitude: number | null | undefined
  longitude: number | null | undefined
}

let known: InventoryNotice[] = []
let readAt = 0
let reading: Promise<void> | null = null

async function runningNotices(): Promise<InventoryNotice[]> {
  if (Date.now() - readAt > FRESH_MS) {
    reading ??= listInventoryNotices()
      .then((items) => { known = items })
      .catch((error: unknown) => console.warn('[notices] Not read, using the last known ones', error instanceof Error ? error.message : error))
      .finally(() => { readAt = Date.now(); reading = null })
    // Waited for: the first customer after a pause starts must not slip through.
    await Promise.race([reading, new Promise((resolve) => setTimeout(resolve, LONGEST_WAIT_MS))])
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

/** No order while the shop or the door is inside a paused area, unless it is for a time after the pause. */
async function assertOrdersNotPaused(places: Point[], deliverFrom: Date = new Date()): Promise<void> {
  const pause = (await runningNotices()).find((notice) => notice.pausesOrders && new Date(notice.endsAt) > deliverFrom && places.some((place) => covers(notice, place)))
  if (!pause) return
  const until = new Date(pause.endsAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', hour: 'numeric', minute: '2-digit' })
  throw createHttpError(409, `${pause.title}: no new orders here until ${until}. ${pause.message}`, { code: 'ORDERS_PAUSED', until: pause.endsAt })
}

export { assertOrdersNotPaused, forgetNotices, noticesAt }
