/**
 * The public-catalog rate limiter must only cover /public (and the /shops listing) — found by the
 * local cross-app E2E run 2026-12-10: `public.routes.ts` mounted it path-less on /api, so every
 * request reaching that router (orders, location, and NearCart-Inventory's order-event webhooks,
 * which all come from ONE server IP) shared a single 120-per-15-min bucket, and customer
 * status updates started being answered 429.
 */
import { describe, expect, it } from 'vitest'
import request from 'supertest'

import app from '../../src/app'
import env from '../../src/config/env'

const INTERNAL_TOKEN = process.env.INVENTORY_INTERNAL_TOKEN ?? env.inventoryInternalToken

describe('rate-limit scope', () => {
  it('never throttles the Inventory order-event webhook, even past the public budget', async () => {
    const statuses: number[] = []
    for (let index = 0; index < 130; index += 1) {
      const response = await request(app)
        .post('/api/internal/order-events')
        .set('x-internal-service-token', INTERNAL_TOKEN)
        .send({ externalOrderId: `missing-${index}`, status: 'CONFIRMED', eventType: 'CONFIRMED' })
      statuses.push(response.status)
    }

    expect(statuses).not.toContain(429)
  })

  // Many customers on one mobile network share an IP, and one typed search sends several requests.
  it('lets a busy network browse, but still has a limit', async () => {
    const statuses: number[] = []
    let limit: string | undefined
    for (let index = 0; index < 130; index += 1) {
      const response = await request(app).get('/api/public/categories')
      statuses.push(response.status)
      limit = response.headers['ratelimit-limit']
    }

    expect(statuses).not.toContain(429)
    expect(limit).toBe('900')
  })

  it('throttles address lookups sooner, because each one costs Google Maps quota', async () => {
    let throttledAt = 0
    for (let index = 1; index <= 125 && !throttledAt; index += 1) {
      // No search text: refused before anything is sent to Google.
      const response = await request(app).get('/api/location/autocomplete')
      if (response.status === 429) throttledAt = index
    }

    expect(throttledAt).toBe(121)
  })
})
