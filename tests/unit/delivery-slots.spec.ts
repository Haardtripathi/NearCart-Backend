/** "Order for later": which hours a customer can choose, from the shop's own hours. */
import { describe, expect, it } from 'vitest'

import { assertDeliverySlot, deliveryWindowText, getDeliverySlots, shopAnswersAt } from '../../src/utils/shop-availability'

const ist = (time: string) => new Date(`${time}:00+05:30`)
// Friday 25 December 2026, opened by the owner that morning.
const base = {
  name: 'Kirana',
  isOpenToday: true as boolean | null,
  todayStatusUpdatedAt: ist('2026-12-25T07:00') as Date | null,
  openingTime: '08:00' as string | null,
  closingTime: '21:00' as string | null,
  breakStart: null as string | null,
  breakEnd: null as string | null,
  weeklyOffDays: null as string | null,
  holidays: null as unknown,
  pausedUntil: null as Date | null,
}
type ShopParts = Partial<typeof base>
const starts = (shop: ShopParts, at: string) => getDeliverySlots({ ...base, ...shop }, ist(at)).map(({ from }) =>
  from.toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(', ', ' '))
const answers = (shop: ShopParts, at: string) => shopAnswersAt({ ...base, ...shop }, ist(at))?.toISOString()

describe('the hours on offer', () => {
  it('leaves the shop an hour, and ends when it closes', () => {
    const list = starts({}, '2026-12-25T17:10')
    expect(list.slice(0, 4)).toEqual(['25 19:00', '25 20:00', '26 09:00', '26 10:00'])
    expect(list.at(-1)).toBe('26 20:00')
  })

  it('starts tomorrow for a shop that is closed for the night', () => {
    expect(starts({}, '2026-12-25T21:30')[0]).toBe('26 09:00')
    expect(answers({}, '2026-12-25T21:30')).toBe(ist('2026-12-26T08:00').toISOString())
  })

  it('starts today before the shop has opened', () => {
    const early = { todayStatusUpdatedAt: ist('2026-12-24T07:00') }
    expect(starts(early, '2026-12-25T06:00')[0]).toBe('25 09:00')
    expect(answers(early, '2026-12-25T06:00')).toBe(ist('2026-12-25T08:00').toISOString())
  })

  it('waits for tomorrow when nobody opened the shop today', () => {
    expect(starts({ todayStatusUpdatedAt: ist('2026-12-24T07:00') }, '2026-12-25T11:00')[0]).toBe('26 09:00')
  })

  it('skips the day off and the holidays', () => {
    expect(starts({ weeklyOffDays: '6', holidays: [{ from: '2026-12-27', to: '2026-12-28' }] }, '2026-12-25T21:30').map((slot) => slot.slice(0, 2)))
      .toEqual([...Array(12).fill('29'), ...Array(12).fill('30')])
  })

  it('leaves out the break and what follows a short pause', () => {
    expect(starts({ breakStart: '13:00', breakEnd: '16:00' }, '2026-12-25T10:00').filter((slot) => slot.startsWith('25')))
      .toEqual(['25 11:00', '25 12:00', '25 16:00', '25 17:00', '25 18:00', '25 19:00', '25 20:00'])
    expect(starts({ pausedUntil: ist('2026-12-25T12:30') }, '2026-12-25T12:00')[0]).toBe('25 14:00')
    // Paused until after closing: the shop looks again when it opens tomorrow.
    expect(answers({ pausedUntil: ist('2026-12-25T21:20') }, '2026-12-25T20:50')).toBe(ist('2026-12-26T08:00').toISOString())
    expect(answers({ breakStart: '13:00', breakEnd: '16:00' }, '2026-12-25T14:00')).toBe(ist('2026-12-25T16:00').toISOString())
  })

  it('has sensible hours for shops without hours or open day and night', () => {
    const none = starts({ openingTime: null, closingTime: null, isOpenToday: false }, '2026-12-25T10:00')
    expect([none[0], none[10], none[11]]).toEqual(['26 10:00', '26 20:00', '27 10:00'])
    expect(starts({ openingTime: '00:00', closingTime: '00:00' }, '2026-12-25T10:00').at(-1)).toBe('26 22:00')
    expect(starts({ openingTime: '00:00', closingTime: '23:59' }, '2026-12-25T23:50').slice(0, 1)).toEqual(['26 07:00'])
    expect(starts({ closingTime: '02:00' }, '2026-12-25T10:00').at(-1)).toBe('26 23:00')
  })

  it('is empty for a shop that never opens', () => {
    expect(starts({ weeklyOffDays: '0,1,2,3,4,5,6', isOpenToday: false }, '2026-12-25T10:00')).toEqual([])
  })
})

describe('the chosen hour', () => {
  it('survives a slow checkout, but not a long one', () => {
    const at = (time: string) => () => assertDeliverySlot(base, ist('2026-12-25T18:00').toISOString(), ist(time))
    expect(at('2026-12-25T17:14')().until).toEqual(ist('2026-12-25T19:00'))
    expect(at('2026-12-25T17:16')).toThrow("Kirana can't deliver at that time any more")
  })

  it('is written short', () => {
    const text = (from: string, until: string) => deliveryWindowText({ from: ist(from), until: ist(until) }, ist('2026-12-25T10:00'))
    expect(text('2026-12-25T18:00', '2026-12-25T19:00')).toBe('today, 6–7 PM')
    expect(text('2026-12-26T11:00', '2026-12-26T12:00')).toBe('tomorrow, 11 AM–12 PM')
    expect(text('2026-12-28T08:00', '2026-12-28T09:00')).toBe('Mon 28 Dec, 8–9 AM')
  })
})
