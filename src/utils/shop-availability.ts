/**
 * Daily shop open/closed status. A shop owner must explicitly confirm their shop is open (or
 * closed, with an optional reason) each day before customers can order from it — if nothing's
 * been said yet today, the shop shows as "not yet confirmed" rather than silently defaulting to
 * open or closed.
 *
 * "Today" is the shop's own business day in India: it normally ends at midnight, but a shop open
 * 07:00–02:00 is still on the same day at 01:30. Outside its opening hours a shop takes no orders
 * even when the owner confirmed today.
 */

import { createHttpError } from './httpError'

type ShopTodayStatus = 'OPEN' | 'CLOSED' | 'PENDING_CONFIRMATION'

interface ShopTodayStatusSource {
  isOpenToday: boolean | null
  todayStatusUpdatedAt: Date | null
  openingTime: string | null
  closingTime: string | null
}

const SHOP_LOCAL_TIME_ZONE = 'Asia/Kolkata'

/** "HH:MM" to minutes since midnight; null when missing or malformed. */
function parseTimeToMinutes(value: string | null | undefined): number | null {
  const match = value?.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/)
  return match ? Number(match[1]) * 60 + Number(match[2]) : null
}

function shopLocalMinutes(date: Date): number {
  const [hour, minute] = date
    .toLocaleTimeString('en-GB', { timeZone: SHOP_LOCAL_TIME_ZONE, hour: '2-digit', minute: '2-digit' })
    .split(':')
  return Number(hour) * 60 + Number(minute)
}

/** Whether the clock is inside the shop's opening hours; null when it has none set. */
function isShopOpenNow(
  shop: Pick<ShopTodayStatusSource, 'openingTime' | 'closingTime'>,
  now: Date = new Date(),
): boolean | null {
  const opening = parseTimeToMinutes(shop.openingTime)
  const closing = parseTimeToMinutes(shop.closingTime)

  if (opening == null || closing == null) {
    return null
  }

  // Same time twice means round the clock.
  if (opening === closing) {
    return true
  }

  const current = shopLocalMinutes(now)
  return closing < opening
    ? current >= opening || current <= closing
    : current >= opening && current <= closing
}

/** The shop's business day, YYYY-MM-DD. Past-midnight hours belong to the day before. */
function toShopBusinessDayKey(shop: ShopTodayStatusSource, date: Date): string {
  const opening = parseTimeToMinutes(shop.openingTime)
  const closing = parseTimeToMinutes(shop.closingTime)
  const minutesPastMidnight = opening != null && closing != null && closing < opening ? closing + 1 : 0
  // en-CA formats as YYYY-MM-DD, which makes a stable comparable day key.
  return new Date(date.getTime() - minutesPastMidnight * 60_000).toLocaleDateString('en-CA', {
    timeZone: SHOP_LOCAL_TIME_ZONE,
  })
}

function formatClock(value: string): string {
  const minutes = parseTimeToMinutes(value) ?? 0
  const hour = Math.floor(minutes / 60)
  return `${hour % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${hour < 12 ? 'am' : 'pm'}`
}

function getShopTodayStatus(shop: ShopTodayStatusSource, now: Date = new Date()): ShopTodayStatus {
  if (shop.todayStatusUpdatedAt == null) {
    return 'PENDING_CONFIRMATION'
  }

  // The original UTC boundary rolled over at 05:30 IST, so a dairy/bakery owner who opened at
  // 05:00 was silently back to PENDING_CONFIRMATION half an hour later, mid-morning-rush.
  const isSameLocalDay =
    toShopBusinessDayKey(shop, shop.todayStatusUpdatedAt) === toShopBusinessDayKey(shop, now)

  if (!isSameLocalDay) {
    return 'PENDING_CONFIRMATION'
  }

  return shop.isOpenToday ? 'OPEN' : 'CLOSED'
}

interface ShopOpenTodayAssertionSource extends ShopTodayStatusSource {
  name: string
  todayStatusReason: string | null
}

/**
 * Blocks an action (checkout, or — since the cart/validate-vs-checkout mismatch fix — cart
 * validation too) unless the shop owner has explicitly confirmed their shop is open TODAY.
 * A shop that's never said anything today, or said so on a previous day, reads as
 * "PENDING_CONFIRMATION" — customers must not be able to place/validate orders against a shop
 * that hasn't actually committed to fulfilling today.
 *
 * Lives here (not in `orders.service.ts`, where it originated) so both `orders.service.ts`
 * (`createOrder`) and `public-storefront.service.ts` (`validatePublicCart`) can share one
 * implementation without a circular import between those two service modules.
 */
function assertShopIsOpenToday(shop: ShopOpenTodayAssertionSource): void {
  const todayStatus = getShopTodayStatus(shop)

  if (todayStatus !== 'CLOSED' && isShopOpenNow(shop) === false) {
    const reason = `opens at ${formatClock(shop.openingTime ?? '')}`
    throw createHttpError(403, `${shop.name} is closed right now — it ${reason}.`, {
      code: 'SHOP_NOT_OPEN_TODAY',
      data: { todayStatus: 'CLOSED', reason, closedForNow: true },
    })
  }

  if (todayStatus === 'OPEN') {
    return
  }

  const message =
    todayStatus === 'PENDING_CONFIRMATION'
      ? "This shop hasn't confirmed today's availability yet — check back soon."
      : `This shop is closed today${shop.todayStatusReason ? ` (${shop.todayStatusReason})` : ''}`

  throw createHttpError(403, message, {
    code: 'SHOP_NOT_OPEN_TODAY',
    data: { todayStatus, reason: shop.todayStatusReason ?? null },
  })
}

function assertShopOffersDelivery(shop: { deliveryEnabled: boolean; name: string }): void {
  if (!shop.deliveryEnabled) {
    throw createHttpError(409, `${shop.name} is pickup only. Remove its items to continue with delivery checkout.`, {
      code: 'SHOP_DELIVERY_UNAVAILABLE',
    })
  }
}

export { assertShopIsOpenToday, assertShopOffersDelivery, getShopTodayStatus, isShopOpenNow }
export type { ShopOpenTodayAssertionSource, ShopTodayStatus, ShopTodayStatusSource }
