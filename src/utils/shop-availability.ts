/**
 * When a shop takes orders. A shop owner confirms "open" (or "closed") each day; if nothing's been
 * said yet today, the shop shows as "not yet confirmed" rather than silently open or closed.
 *
 * On top of that come the things an owner plans once: opening hours, a daily break, weekly days
 * off, holidays, and a short pause when the shop is too busy. This file is the only place that
 * combines them. Clients show its `note` ("Break till 4:00 PM") instead of working it out again.
 *
 * "Today" is the shop's own business day in India: it normally ends at midnight, but a shop open
 * 07:00–02:00 is still on the same day at 01:30.
 */

import { createHttpError } from './httpError'

type ShopTodayStatus = 'OPEN' | 'CLOSED' | 'PENDING_CONFIRMATION'

interface ShopHoliday {
  from: string
  to: string
  reason?: string
}

interface ShopHoursSource {
  openingTime: string | null
  closingTime: string | null
  breakStart: string | null
  breakEnd: string | null
  pausedUntil: Date | null
}

interface ShopTodayStatusSource extends ShopHoursSource {
  isOpenToday: boolean | null
  todayStatusUpdatedAt: Date | null
  weeklyOffDays: string | null
  holidays: unknown
}

/** For every query that asks one of the functions below. */
const SHOP_HOURS_SELECT = {
  isOpenToday: true,
  todayStatusUpdatedAt: true,
  todayStatusReason: true,
  openingTime: true,
  closingTime: true,
  breakStart: true,
  breakEnd: true,
  weeklyOffDays: true,
  holidays: true,
  pausedUntil: true,
} as const

const SHOP_LOCAL_TIME_ZONE = 'Asia/Kolkata'
const DAY_MS = 24 * 60 * 60_000
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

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

function clockText(minutes: number): string {
  const hour = Math.floor(minutes / 60)
  return `${hour % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`
}

/** "YYYY-MM-DD" to "Thu, 1 Jan". */
function dayText(dayKey: string): string {
  return new Date(`${dayKey}T00:00:00Z`).toLocaleDateString('en-GB', {
    timeZone: 'UTC',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  })
}

function nextDay(dayKey: string): string {
  return new Date(Date.parse(`${dayKey}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10)
}

function isPaused(shop: Pick<ShopHoursSource, 'pausedUntil'>, now: Date): boolean {
  return shop.pausedUntil != null && shop.pausedUntil > now
}

/** The break the shop is in right now, as the minute it ends; null outside it. */
function currentBreakEnd(shop: ShopHoursSource, now: Date): number | null {
  const start = parseTimeToMinutes(shop.breakStart)
  const end = parseTimeToMinutes(shop.breakEnd)
  if (start == null || end == null || start === end) return null
  const current = shopLocalMinutes(now)
  const inside = end < start ? current >= start || current < end : current >= start && current < end
  return inside ? end : null
}

function isWithinHours(shop: Pick<ShopHoursSource, 'openingTime' | 'closingTime'>, now: Date): boolean | null {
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

/** Whether the shop's clock says open (hours, break and pause); null when it has no hours set. */
function isShopOpenNow(shop: ShopHoursSource, now: Date = new Date()): boolean | null {
  if (isPaused(shop, now) || currentBreakEnd(shop, now) != null) return false
  return isWithinHours(shop, now)
}

/** The shop's business day, YYYY-MM-DD. Past-midnight hours belong to the day before. */
function toShopBusinessDayKey(shop: Pick<ShopHoursSource, 'openingTime' | 'closingTime'>, date: Date): string {
  const opening = parseTimeToMinutes(shop.openingTime)
  const closing = parseTimeToMinutes(shop.closingTime)
  const minutesPastMidnight = opening != null && closing != null && closing < opening ? closing + 1 : 0
  // en-CA formats as YYYY-MM-DD, which makes a stable comparable day key.
  return new Date(date.getTime() - minutesPastMidnight * 60_000).toLocaleDateString('en-CA', {
    timeZone: SHOP_LOCAL_TIME_ZONE,
  })
}

function parseHolidays(value: unknown): ShopHoliday[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (entry): entry is ShopHoliday =>
      typeof entry?.from === 'string' && typeof entry?.to === 'string' && entry.from <= entry.to,
  )
}

function parseWeeklyOffDays(value: string | null): number[] {
  return (value ?? '').split(',').filter(Boolean).map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
}

interface PlannedClosure {
  /** Shown in brackets after "closed": "Diwali", "closed on Sundays". */
  reason: string | null
  /** First day the shop is open again. */
  opensOn: string
}

/** Why this day was planned as closed, looking past holidays and days off that follow each other. */
function plannedClosure(shop: Pick<ShopTodayStatusSource, 'weeklyOffDays' | 'holidays'>, dayKey: string): PlannedClosure | null {
  const holidays = parseHolidays(shop.holidays)
  const offDays = parseWeeklyOffDays(shop.weeklyOffDays)
  const why = (day: string): { reason: string | null } | null => {
    const holiday = holidays.find((entry) => entry.from <= day && day <= entry.to)
    if (holiday) return { reason: holiday.reason?.trim() || null }
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay()
    return offDays.includes(weekday) ? { reason: `closed on ${WEEKDAYS[weekday]}s` } : null
  }

  const first = why(dayKey)
  if (!first) return null
  let opensOn = nextDay(dayKey)
  // A shop with all seven days off would never end; a year is far enough to say "closed".
  for (let i = 0; i < 366 && why(opensOn); i += 1) opensOn = nextDay(opensOn)
  return { reason: first.reason, opensOn }
}

function confirmedToday(shop: ShopTodayStatusSource, now: Date): boolean {
  // The original UTC boundary rolled over at 05:30 IST, so a dairy/bakery owner who opened at
  // 05:00 was silently back to PENDING_CONFIRMATION half an hour later, mid-morning-rush.
  return (
    shop.todayStatusUpdatedAt != null &&
    toShopBusinessDayKey(shop, shop.todayStatusUpdatedAt) === toShopBusinessDayKey(shop, now)
  )
}

function getShopTodayStatus(shop: ShopTodayStatusSource, now: Date = new Date()): ShopTodayStatus {
  // What the owner said today wins: a shop may open on its day off.
  if (confirmedToday(shop, now)) {
    return shop.isOpenToday ? 'OPEN' : 'CLOSED'
  }
  return plannedClosure(shop, toShopBusinessDayKey(shop, now)) ? 'CLOSED' : 'PENDING_CONFIRMATION'
}

type ShopClosedKind = 'TODAY' | 'PLANNED' | 'PAUSED' | 'BREAK' | 'HOURS'

interface ShopClosedInfo {
  kind: ShopClosedKind
  /** Short, for a card or badge: "Break till 4:00 PM". */
  note: string
  /** The rest of "<shop> …", for a message: "is on a break. It opens again at 4:00 PM." */
  sentence: string
  reason: string | null
}

/** Why customers can't order right now, in words; null while they can, or while it's unconfirmed. */
function getShopClosedInfo(
  shop: ShopTodayStatusSource & { todayStatusReason: string | null },
  now: Date = new Date(),
): ShopClosedInfo | null {
  const status = getShopTodayStatus(shop, now)
  const today = toShopBusinessDayKey(shop, now)

  if (status === 'CLOSED') {
    const planned = plannedClosure(shop, today)
    const reason = (confirmedToday(shop, now) ? shop.todayStatusReason : null) ?? planned?.reason ?? null
    const opensOn = planned?.opensOn ?? nextDay(today)
    if (planned && opensOn > nextDay(today)) {
      return {
        kind: 'PLANNED',
        note: `Closed, opens ${dayText(opensOn)}`,
        sentence: `is closed${reason ? ` (${reason})` : ''}. It opens again on ${dayText(opensOn)}.`,
        reason,
      }
    }
    return {
      kind: planned ? 'PLANNED' : 'TODAY',
      note: 'Closed today',
      sentence: `is closed today${reason ? ` (${reason})` : ''}.`,
      reason,
    }
  }

  // The first two only say something about a shop that is open for the day.
  if (status === 'OPEN' && isPaused(shop, now)) {
    const back = clockText(shopLocalMinutes(shop.pausedUntil as Date))
    return { kind: 'PAUSED', note: `Busy, back at ${back}`, sentence: `is very busy right now. It takes orders again at ${back}.`, reason: null }
  }

  const breakEnd = currentBreakEnd(shop, now)
  if (status === 'OPEN' && breakEnd != null && isWithinHours(shop, now) !== false) {
    const back = clockText(breakEnd)
    return { kind: 'BREAK', note: `Break till ${back}`, sentence: `is on a break. It opens again at ${back}.`, reason: null }
  }

  if (isWithinHours(shop, now) === false) {
    const opening = parseTimeToMinutes(shop.openingTime) ?? 0
    // After closing time, "opens at 7:00 AM" would be wrong when tomorrow is a day off.
    const isTomorrow = shopLocalMinutes(now) > opening
    const closure = isTomorrow ? plannedClosure(shop, nextDay(today)) : null
    const back = closure ? dayText(closure.opensOn) : clockText(opening)
    const when = closure ? `on ${back}` : `at ${back}`
    return {
      kind: 'HOURS',
      note: closure ? `Closed, opens ${back}` : `Opens at ${back}`,
      sentence: `is closed right now. It opens ${when}.`,
      reason: `opens ${when}`,
    }
  }

  return null
}

/** "7:00 AM – 10:00 PM, break 1:00 PM – 4:00 PM, closed on Sundays"; null when nothing is set. */
function getShopHoursText(shop: Pick<ShopTodayStatusSource, 'openingTime' | 'closingTime' | 'breakStart' | 'breakEnd' | 'weeklyOffDays'>): string | null {
  const range = (from: string | null, to: string | null) => {
    const start = parseTimeToMinutes(from)
    const end = parseTimeToMinutes(to)
    return start == null || end == null || start === end ? null : `${clockText(start)} – ${clockText(end)}`
  }
  const hours = range(shop.openingTime, shop.closingTime)
  const rest = range(shop.breakStart, shop.breakEnd)
  const offDays = parseWeeklyOffDays(shop.weeklyOffDays).map((day) => `${WEEKDAYS[day]}s`)
  return [hours, rest && `break ${rest}`, offDays.length > 0 && `closed on ${offDays.join(', ').replace(/, ([^,]*)$/, ' and $1')}`]
    .filter(Boolean)
    .join(', ') || null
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
  const closed = getShopClosedInfo(shop)

  if (closed) {
    throw createHttpError(403, `${shop.name} ${closed.sentence}`, {
      code: 'SHOP_NOT_OPEN_TODAY',
      // `closedForNow`: the message says when it opens again, so clients show it as it is instead
      // of their own "closed today, try again tomorrow".
      data: { todayStatus: 'CLOSED', reason: closed.reason, closedForNow: closed.kind !== 'TODAY' },
    })
  }

  if (getShopTodayStatus(shop) === 'OPEN') {
    return
  }

  throw createHttpError(403, "This shop hasn't confirmed today's availability yet — check back soon.", {
    code: 'SHOP_NOT_OPEN_TODAY',
    data: { todayStatus: 'PENDING_CONFIRMATION', reason: null },
  })
}

function assertShopOffersDelivery(shop: { deliveryEnabled: boolean; name: string }): void {
  if (!shop.deliveryEnabled) {
    throw createHttpError(409, `${shop.name} is pickup only. Remove its items to continue with delivery checkout.`, {
      code: 'SHOP_DELIVERY_UNAVAILABLE',
    })
  }
}

export {
  SHOP_HOURS_SELECT,
  assertShopIsOpenToday,
  assertShopOffersDelivery,
  getShopClosedInfo,
  getShopHoursText,
  getShopTodayStatus,
  isShopOpenNow,
  parseHolidays,
  parseWeeklyOffDays,
  plannedClosure,
  toShopBusinessDayKey,
}
export type { ShopHoliday, ShopOpenTodayAssertionSource, ShopTodayStatus, ShopTodayStatusSource }
