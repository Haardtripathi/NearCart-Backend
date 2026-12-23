import { describe, expect, it } from 'vitest'

import { buildEtaRange, percentile, travelMinutesForDistance } from '../../src/services/delivery-eta.service'

const history = { fastMinutes: 27, slowMinutes: 41, typicalTravelMinutes: 3.3 }

describe('delivery time range', () => {
  it('spreads the formula upwards in steps of 5 minutes', () => {
    expect(buildEtaRange({ etaMinutes: 23, distanceKm: 1 })).toEqual({ minMinutes: 20, maxMinutes: 30 })
    expect(buildEtaRange({ etaMinutes: 45, distanceKm: 1 })).toEqual({ minMinutes: 45, maxMinutes: 60 })
    expect(buildEtaRange({ etaMinutes: 15, distanceKm: 0 })).toEqual({ minMinutes: 15, maxMinutes: 20 })
  })

  it('is unknown without a distance or any history', () => {
    expect(buildEtaRange({ etaMinutes: 30, distanceKm: null })).toBeNull()
    expect(buildEtaRange({ etaMinutes: 30, distanceKm: null, history })).toEqual({ minMinutes: 25, maxMinutes: 45 })
  })

  it('uses real times instead of the formula, moved by this customer’s distance', () => {
    // 1 km is 3.3 minutes, the same as those orders: no shift.
    expect(travelMinutesForDistance(1)).toBeCloseTo(3.3)
    expect(buildEtaRange({ etaMinutes: 90, distanceKm: 1, history })).toEqual({ minMinutes: 25, maxMinutes: 45 })
    expect(buildEtaRange({ etaMinutes: 90, distanceKm: 3, history })).toEqual({ minMinutes: 30, maxMinutes: 50 })
  })

  it('never gives an empty or silly range', () => {
    const same = { fastMinutes: 25, slowMinutes: 25, typicalTravelMinutes: null }
    expect(buildEtaRange({ etaMinutes: 20, distanceKm: 1, history: same })).toEqual({ minMinutes: 25, maxMinutes: 30 })
    const quick = { fastMinutes: 5, slowMinutes: 6, typicalTravelMinutes: 10 }
    expect(buildEtaRange({ etaMinutes: 20, distanceKm: 0, history: quick })).toEqual({ minMinutes: 10, maxMinutes: 15 })
    const slow = { fastMinutes: 178, slowMinutes: 180, typicalTravelMinutes: 0 }
    expect(buildEtaRange({ etaMinutes: 20, distanceKm: 6, history: slow })).toEqual({ minMinutes: 175, maxMinutes: 180 })
  })

  it('picks percentiles by nearest rank', () => {
    expect(percentile([50, 10, 40, 20, 30], 0.2)).toBe(10)
    expect(percentile([50, 10, 40, 20, 30], 0.8)).toBe(40)
    expect(percentile([7], 0.8)).toBe(7)
  })
})
