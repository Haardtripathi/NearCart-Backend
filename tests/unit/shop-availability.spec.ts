/** Real opening hours: a lunch break, Sundays off, Diwali week, and "too busy for 30 minutes". */
import { describe, expect, it } from 'vitest'

import { getShopClosedInfo, getShopHoursText, getShopTodayStatus, isShopOpenNow } from '../../src/utils/shop-availability'

const ist = (time: string) => new Date(`${time}:00+05:30`)

// Friday 25 December 2026.
const base = {
  isOpenToday: true as boolean | null,
  todayStatusUpdatedAt: ist('2026-12-25T07:00') as Date | null,
  todayStatusReason: null as string | null,
  openingTime: '07:00' as string | null,
  closingTime: '22:00' as string | null,
  breakStart: null as string | null,
  breakEnd: null as string | null,
  weeklyOffDays: null as string | null,
  holidays: null as unknown,
  pausedUntil: null as Date | null,
}
const note = (shop: Partial<typeof base>, at: string) => getShopClosedInfo({ ...base, ...shop }, ist(at))?.note ?? null
const status = (shop: Partial<typeof base>, at: string) => getShopTodayStatus({ ...base, ...shop }, ist(at))

describe('lunch break', () => {
  const shop = { breakStart: '13:00', breakEnd: '16:00' }

  it('stops orders only between the two times', () => {
    expect(note(shop, '2026-12-25T12:59')).toBeNull()
    expect(note(shop, '2026-12-25T13:00')).toBe('Break till 4:00 PM')
    expect(note(shop, '2026-12-25T15:59')).toBe('Break till 4:00 PM')
    expect(note(shop, '2026-12-25T16:00')).toBeNull()
    expect(isShopOpenNow({ ...base, ...shop }, ist('2026-12-25T14:00'))).toBe(false)
  })

  it('says when it opens tomorrow once the day is over', () => {
    expect(note(shop, '2026-12-25T22:30')).toBe('Opens at 7:00 AM')
  })

  it('works for a shop without opening hours', () => {
    expect(note({ ...shop, openingTime: null, closingTime: null }, '2026-12-25T14:00')).toBe('Break till 4:00 PM')
  })
})

describe('weekly day off', () => {
  const shop = { weeklyOffDays: '0' }

  it('is closed on that day without asking the owner', () => {
    expect(status(shop, '2026-12-27T09:00')).toBe('CLOSED')
    expect(note(shop, '2026-12-27T09:00')).toBe('Closed today')
    expect(getShopClosedInfo({ ...base, ...shop }, ist('2026-12-27T09:00'))?.sentence).toBe('is closed today (closed on Sundays).')
    expect(status(shop, '2026-12-28T09:00')).toBe('PENDING_CONFIRMATION')
  })

  it('lets the owner open anyway', () => {
    expect(status({ ...shop, todayStatusUpdatedAt: ist('2026-12-27T08:00') }, '2026-12-27T09:00')).toBe('OPEN')
  })

  it('does not promise tomorrow morning on the evening before', () => {
    expect(note({ ...shop, todayStatusUpdatedAt: ist('2026-12-26T07:00') }, '2026-12-26T22:30')).toBe('Closed, opens Mon 28 Dec')
  })
})

describe('holidays', () => {
  const diwali = { holidays: [{ from: '2026-12-25', to: '2026-12-26', reason: 'Family wedding' }], weeklyOffDays: '0', todayStatusUpdatedAt: null, isOpenToday: null }

  it('names the first open day, also past the Sunday that follows', () => {
    const info = getShopClosedInfo({ ...base, ...diwali }, ist('2026-12-25T09:00'))
    expect(info?.note).toBe('Closed, opens Mon 28 Dec')
    expect(info?.sentence).toBe('is closed (Family wedding). It opens again on Mon 28 Dec.')
  })

  it('ends by itself', () => {
    expect(status(diwali, '2026-12-28T08:00')).toBe('PENDING_CONFIRMATION')
  })

  it('counts the night of a shop open past midnight to the day before', () => {
    const late = { ...diwali, weeklyOffDays: null, openingTime: '07:00', closingTime: '02:00', isOpenToday: true, todayStatusUpdatedAt: ist('2026-12-24T07:00') }
    expect(status(late, '2026-12-25T01:30')).toBe('OPEN')
    expect(status(late, '2026-12-25T07:30')).toBe('CLOSED')
  })
})

describe('too busy for a while', () => {
  const shop = { pausedUntil: ist('2026-12-25T18:30') }

  it('stops orders and starts again by itself', () => {
    expect(note(shop, '2026-12-25T18:00')).toBe('Busy, back at 6:30 PM')
    expect(note(shop, '2026-12-25T18:30')).toBeNull()
  })

  it('never promises a time after closing or inside the break', () => {
    const late = { pausedUntil: ist('2026-12-25T22:20') }
    expect(note(late, '2026-12-25T21:50')).toBe('Opens at 7:00 AM')
    expect(getShopClosedInfo({ ...base, ...late }, ist('2026-12-25T21:50'))?.kind).toBe('PAUSED')
    expect(note({ ...late, weeklyOffDays: '6' }, '2026-12-25T21:50')).toBe('Closed, opens Sun 27 Dec')
    const lunch = { pausedUntil: ist('2026-12-25T13:10'), breakStart: '13:00', breakEnd: '16:00' }
    expect(note(lunch, '2026-12-25T12:40')).toBe('Busy, back at 4:00 PM')
  })
})

describe('hours in words', () => {
  it('puts everything in one line', () => {
    expect(getShopHoursText({ ...base, breakStart: '13:00', breakEnd: '16:00', weeklyOffDays: '0,3' })).toBe(
      '7:00 AM – 10:00 PM, break 1:00 PM – 4:00 PM, closed on Sundays and Wednesdays',
    )
    expect(getShopHoursText({ ...base, openingTime: null, closingTime: null })).toBeNull()
  })
})
