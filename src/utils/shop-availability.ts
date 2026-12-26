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

/** When a paused shop takes orders again today; null when it closes before that. */
function pauseEndsAt(shop: ShopHoursSource): Date | null {
  const end = shop.pausedUntil as Date
  if (isWithinHours(shop, end) === false) return null
  const breakEnd = currentBreakEnd(shop, end)
  if (breakEnd == null) return end
  const minutes = (breakEnd - shopLocalMinutes(end) + 24 * 60) % (24 * 60)
  const afterBreak = new Date(end.getTime() + minutes * 60_000)
  return isWithinHours(shop, afterBreak) === false ? null : afterBreak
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
  const paused = status === 'OPEN' && isPaused(shop, now)
  const pauseEnd = paused ? pauseEndsAt(shop) : null
  if (pauseEnd) {
    const back = clockText(shopLocalMinutes(pauseEnd))
    return { kind: 'PAUSED', note: `Busy, back at ${back}`, sentence: `is very busy right now. It takes orders again at ${back}.`, reason: null }
  }

  const breakEnd = currentBreakEnd(shop, now)
  if (status === 'OPEN' && !paused && breakEnd != null && isWithinHours(shop, now) !== false) {
    const back = clockText(breakEnd)
    return { kind: 'BREAK', note: `Break till ${back}`, sentence: `is on a break. It opens again at ${back}.`, reason: null }
  }

  // A pause that lasts past closing time is the end of the shop's day. It stays a pause for the
  // shop itself, whose app offers to take orders again.
  if (paused || isWithinHours(shop, now) === false) {
    const opening = parseTimeToMinutes(shop.openingTime) ?? 0
    // After closing time, "opens at 7:00 AM" would be wrong when tomorrow is a day off.
    const isTomorrow = shopLocalMinutes(now) > opening
    const closure = isTomorrow ? plannedClosure(shop, nextDay(today)) : null
    const back = closure ? dayText(closure.opensOn) : clockText(opening)
    const when = closure ? `on ${back}` : `at ${back}`
    return {
      kind: paused ? 'PAUSED' : 'HOURS',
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

interface DeliverySlot {
  from: Date
  until: Date
}

/** A shop needs this long between seeing an order and the driver coming for it. */
const PREPARE_MINUTES = 60
/** Someone who took their time at checkout still gets the hour they chose. */
const CHECKOUT_GRACE_MINUTES = 15
const SLOT_DAYS = 2
const ROUND_THE_CLOCK_MINUTES = 22 * 60
const SLOT_SEARCH_DAYS = 14

type SlotSource = ShopTodayStatusSource

const dayAt = (dayKey: string, minutes: number) => new Date(Date.parse(`${dayKey}T00:00:00+05:30`) + minutes * 60_000)

/** The hours a day's deliveries can fall in, in minutes. What runs past midnight is left out. */
function deliveryHours(shop: SlotSource): { open: number; close: number } {
  const open = parseTimeToMinutes(shop.openingTime)
  const close = parseTimeToMinutes(shop.closingTime)
  if (open == null || close == null) return { open: 9 * 60, close: 21 * 60 }
  const end = close <= open ? 24 * 60 : close
  // Open round the clock, however the shop typed it (12 AM to 12 AM, 12 AM to 11:59 PM): nobody
  // plans a delivery for 3 AM.
  if (open === close || end - open >= ROUND_THE_CLOCK_MINUTES) return { open: 6 * 60, close: 23 * 60 }
  return { open, close: end }
}

/** The days from today on which the shop plans to open. */
function openDays(shop: SlotSource, now: Date): string[] {
  const days: string[] = []
  let day = toShopBusinessDayKey(shop, now)
  for (let i = 0; i < SLOT_SEARCH_DAYS; i += 1, day = nextDay(day)) {
    const closed = i === 0 ? getShopTodayStatus(shop, now) === 'CLOSED' : plannedClosure(shop, day) !== null
    if (!closed) days.push(day)
  }
  return days
}

/** When somebody at the shop next looks at orders: now, after the break, or at the next opening. */
function shopAnswersAt(shop: SlotSource, now: Date = new Date()): Date | null {
  if (getShopTodayStatus(shop, now) === 'OPEN') {
    if (isShopOpenNow(shop, now) !== false) return now
    const paused = isPaused(shop, now)
    const pauseEnd = paused ? pauseEndsAt(shop) : null
    if (pauseEnd) return pauseEnd
    const breakEnd = currentBreakEnd(shop, now)
    if (!paused && breakEnd != null && isWithinHours(shop, now) !== false) {
      const end = dayAt(toShopBusinessDayKey(shop, now), breakEnd)
      return end > now ? end : new Date(end.getTime() + DAY_MS)
    }
  }
  const { open } = deliveryHours(shop)
  return openDays(shop, now).map((day) => dayAt(day, open)).find((opening) => opening > now) ?? null
}

/** The hours a customer can choose for later: what is left of today and the next open day. */
function getDeliverySlots(shop: SlotSource, now: Date = new Date(), prepareMinutes = PREPARE_MINUTES): DeliverySlot[] {
  const answersAt = shopAnswersAt(shop, now)
  if (!answersAt) return []
  const earliest = answersAt.getTime() + prepareMinutes * 60_000
  const { open, close } = deliveryHours(shop)
  const breakStart = parseTimeToMinutes(shop.breakStart)
  const breakEnd = parseTimeToMinutes(shop.breakEnd)
  const inBreak = (start: number) =>
    breakStart != null && breakEnd != null && breakStart < breakEnd && start < breakEnd && start + 60 > breakStart

  const slots: DeliverySlot[] = []
  let days = 0
  for (const day of openDays(shop, now)) {
    const before = slots.length
    for (let start = Math.ceil((open + PREPARE_MINUTES) / 60) * 60; start + 60 <= close; start += 60) {
      const from = dayAt(day, start)
      if (!inBreak(start) && from.getTime() >= earliest) slots.push({ from, until: dayAt(day, start + 60) })
    }
    if (slots.length > before) days += 1
    if (days === SLOT_DAYS) break
  }
  return slots
}

/** The slot the customer chose, if the shop can still do it. */
function assertDeliverySlot(shop: SlotSource & { name: string }, deliverFrom: string, now: Date = new Date()): DeliverySlot {
  const wanted = Date.parse(deliverFrom)
  const slot = getDeliverySlots(shop, now, PREPARE_MINUTES - CHECKOUT_GRACE_MINUTES).find(({ from }) => from.getTime() === wanted)
  if (slot) return slot
  throw createHttpError(409, `${shop.name} can't deliver at that time any more. Please choose another time.`, {
    code: 'DELIVERY_TIME_GONE',
    data: { deliverySlots: getDeliverySlots(shop, now) },
  })
}

/** "today, 6–7 PM", "tomorrow, 11 AM–12 PM", "Mon 28 Dec, 8–9 AM". */
function deliveryWindowText({ from, until }: DeliverySlot, now: Date = new Date()): string {
  const dayKey = (date: Date) => date.toLocaleDateString('en-CA', { timeZone: SHOP_LOCAL_TIME_ZONE })
  const day = dayKey(from)
  const today = dayKey(now)
  const name = day === today ? 'today' : day === nextDay(today) ? 'tomorrow' : dayText(day).replace(',', '')
  const hour = (date: Date) => clockText(shopLocalMinutes(date)).replace(':00', '').split(' ') as [string, string]
  const [start, startHalf] = hour(from)
  const [end, endHalf] = hour(until)
  return `${name}, ${start}${startHalf === endHalf ? '' : ` ${startHalf}`}–${end} ${endHalf}`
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
  assertDeliverySlot,
  deliveryWindowText,
  getDeliverySlots,
  shopAnswersAt,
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
export type { DeliverySlot, ShopHoliday, ShopOpenTodayAssertionSource, ShopTodayStatus, ShopTodayStatusSource }
