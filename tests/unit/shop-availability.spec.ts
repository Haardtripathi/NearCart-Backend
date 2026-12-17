import { describe, expect, it } from 'vitest'

import { getShopTodayStatus, isShopOpenNow } from '../../src/utils/shop-availability'

/** An instant given as India wall-clock time. */
const ist = (value: string) => new Date(`${value}:00+05:30`)
const shop = (openingTime: string | null, closingTime: string | null, confirmedAt: string, isOpenToday = true) => ({
  openingTime,
  closingTime,
  isOpenToday,
  todayStatusUpdatedAt: ist(confirmedAt),
})

describe('shop opening hours', () => {
  it('follows the clock in India, including hours past midnight', () => {
    const day = { openingTime: '07:00', closingTime: '23:00' }
    expect(isShopOpenNow(day, ist('2026-12-17T06:59'))).toBe(false)
    expect(isShopOpenNow(day, ist('2026-12-17T07:00'))).toBe(true)
    expect(isShopOpenNow(day, ist('2026-12-17T23:00'))).toBe(true)
    expect(isShopOpenNow(day, ist('2026-12-17T23:01'))).toBe(false)

    const late = { openingTime: '07:00', closingTime: '02:00' }
    expect(isShopOpenNow(late, ist('2026-12-18T00:00'))).toBe(true)
    expect(isShopOpenNow(late, ist('2026-12-18T02:01'))).toBe(false)

    expect(isShopOpenNow({ openingTime: '00:00', closingTime: '00:00' }, ist('2026-12-18T15:00'))).toBe(true)
    expect(isShopOpenNow({ openingTime: null, closingTime: '02:00' })).toBeNull()
  })

  it('asks again each day for a shop that closes before midnight', () => {
    const day = shop('07:00', '23:00', '2026-12-17T08:00')
    expect(getShopTodayStatus(day, ist('2026-12-17T23:59'))).toBe('OPEN')
    expect(getShopTodayStatus(day, ist('2026-12-18T00:00'))).toBe('PENDING_CONFIRMATION')
    expect(getShopTodayStatus(shop(null, null, '2026-12-17T05:00'), ist('2026-12-17T05:31'))).toBe('OPEN')
  })

  it("keeps yesterday's answer until a late shop closes", () => {
    const late = shop('07:00', '02:00', '2026-12-17T08:00')
    expect(getShopTodayStatus(late, ist('2026-12-18T01:59'))).toBe('OPEN')
    expect(getShopTodayStatus(late, ist('2026-12-18T02:01'))).toBe('PENDING_CONFIRMATION')
    expect(getShopTodayStatus(shop('07:00', '02:00', '2026-12-17T20:00', false), ist('2026-12-18T01:00'))).toBe('CLOSED')
    // Confirmed at half past midnight for the night before: the new morning still has to be confirmed.
    expect(getShopTodayStatus(shop('07:00', '02:00', '2026-12-18T00:30'), ist('2026-12-18T07:00'))).toBe('PENDING_CONFIRMATION')
  })
})
