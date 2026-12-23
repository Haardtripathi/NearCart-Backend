// `includeNearby=1`: shops just outside their delivery range are listed too, marked as not
// delivering here. Runs with the real 3 km default radius, not the suite's 10 km.
import request from 'supertest'
import { beforeAll, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  process.env.DEFAULT_SERVICE_RADIUS_KM = '3'
})
vi.mock('../../src/services/inventory-client.service', async () => {
  const { createInventoryClientMock } = await import('../helpers/inventory-mock-factory')
  return createInventoryClientMock()
})

import app from '../../src/app'
import env from '../../src/config/env'
import { bumpShopDirectoryGeneration } from '../../src/lib/cache'
import prisma from '../../src/lib/prisma'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

// Far from every other spec's shops. 0.009 degrees of latitude is about 1 km.
const HOME = { latitude: 21.1702, longitude: 72.8311 }
const KM = 0.009

async function shopAt(km: number, name: string, serviceRadiusKm = 3, data: Record<string, unknown> = {}) {
  const shop = await createApprovedShop({ ...HOME, latitude: HOME.latitude + km * KM, serviceRadiusKm })
  await prisma.shop.update({ where: { id: shop.shopId }, data: { name, ...data } })
  return shop
}

async function list(query: Record<string, unknown> = {}) {
  bumpShopDirectoryGeneration()
  const response = await request(app)
    .get('/api/public/shops')
    .query({ lat: HOME.latitude, lng: HOME.longitude, ...query })
  expect(response.status).toBe(200)
  return response.body as { items: Array<Record<string, unknown>>; meta: Record<string, unknown> }
}
const names = (body: { items: Array<Record<string, unknown>> }) => body.items.map((shop) => shop.name)

let tooFar: Awaited<ReturnType<typeof shopAt>>

beforeAll(async () => {
  tooFar = await shopAt(4, 'Four Km')
  await shopAt(1, 'One Km')
  await shopAt(5, 'Five Km Wide', 8)
  await shopAt(7, 'Seven Km')
  await shopAt(7.5, 'Seven Km Wide', 9)
  await shopAt(2, 'Pickup Only', 3, { deliveryEnabled: false })
  await shopAt(4.5, 'Hidden', 3, { publicCatalogEnabled: false })
}, 60_000)

describe('shops too far to deliver', () => {
  it('are not in the default list, which has no new field', async () => {
    for (const query of [{}, { includeNearby: '0' }]) {
      const body = await list(query)
      expect(names(body)).toEqual(['One Km', 'Pickup Only', 'Five Km Wide', 'Seven Km Wide'])
      for (const shop of body.items) expect(shop).not.toHaveProperty('deliversToYou')
      expect(body.meta).not.toHaveProperty('matchedDelivering')
    }
    const legacy = await request(app).get('/api/shops').query({ lat: HOME.latitude, lng: HOME.longitude })
    expect(names(legacy.body)).not.toContain('Four Km')
  })

  it('come after the shops that deliver, without a fee or a time', async () => {
    const body = await list({ includeNearby: '1' })
    // 7 km is past the 6 km limit, unless the shop itself delivers that far.
    expect(names(body)).toEqual(['One Km', 'Five Km Wide', 'Seven Km Wide', 'Pickup Only', 'Four Km'])
    expect(body.items.map((shop) => shop.deliversToYou)).toEqual([true, true, true, false, false])
    expect(body.meta).toMatchObject({ matched: 5, matchedDelivering: 3 })
    expect(body.items[1]).toMatchObject({ distanceKm: 5, deliveryFee: 60 })
    expect(body.items[1].etaRange).not.toBeNull()
    expect(body.items[4]).toMatchObject({
      latitude: tooFar.latitude,
      distanceKm: 4,
      deliveryFee: null,
      etaRange: null,
      liveEstimatedDeliveryMinutes: null,
    })
  })

  it('page correctly across the two groups, and can be searched', async () => {
    const pages = await Promise.all([1, 2, 3].map((page) => list({ includeNearby: '1', limit: 2, page })))
    expect(pages.flatMap(names)).toEqual(['One Km', 'Five Km Wide', 'Seven Km Wide', 'Pickup Only', 'Four Km'])
    expect(pages.map((page) => page.meta.hasMore)).toEqual([true, true, false])
    expect(pages[2].meta).toMatchObject({ total: 1, matched: 5, matchedDelivering: 3 })

    const found = await list({ includeNearby: '1', search: 'four' })
    expect(names(found)).toEqual(['Four Km'])
    expect(found.meta).toMatchObject({ matched: 1, matchedDelivering: 0 })
  })

  it('need a location: without one the flag changes nothing', async () => {
    const response = await request(app).get('/api/public/shops').query({ includeNearby: '1', search: 'four km' })
    expect(names(response.body)).toEqual(['Four Km'])
    expect(response.body.items[0]).not.toHaveProperty('deliversToYou')
  })

  it('are marked on their own page too, when the location is known', async () => {
    const page = (query = {}) => request(app).get(`/api/public/shops/${tooFar.shopSlug}`).query(query)
    expect((await page({ lat: HOME.latitude, lng: HOME.longitude })).body.item.deliversToYou).toBe(false)
    expect((await page({ lat: tooFar.latitude, lng: HOME.longitude })).body.item.deliversToYou).toBe(true)
    expect((await page()).body.item).not.toHaveProperty('deliversToYou')
  })

  it('still cannot be ordered from', async () => {
    const customer = await registerVerifiedCustomer()
    const items = [{ productId: 'p1', quantity: 1 }]
    const cart = await request(app).post('/api/public/cart/validate').send({ shopId: tooFar.shopId, items, ...HOME })
    expect(cart.status).toBe(400)
    expect(cart.body.message).toMatch(/only delivers within 3km/)

    const checkout = (basket: Record<string, unknown>) => request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.accessToken}`)
      .send({
        shopId: tooFar.shopId,
        ...basket,
        paymentMethod: 'COD',
        customerName: 'Test Customer',
        customerPhone: '9999999999',
        deliveryAddressLine1: '1 Test Street',
        city: 'Surat',
        pincode: '395001',
        ...HOME,
      })
    const photo = `https://res.cloudinary.com/${env.cloudinaryCloudName}/image/upload/v1/${env.cloudinaryUploadFolder}/order-photos/${customer.userId}/a.jpg`
    // The second one: added while the address was near, then the address changed.
    for (const basket of [{ items }, { items: [], photoItems: [{ quantity: 1, photos: [photo] }] }]) {
      const refused = await checkout(basket)
      expect(refused.status).toBe(400)
      expect(refused.body.message).toMatch(/only delivers within 3km/)
    }
    expect(await prisma.order.count({ where: { shopRecordId: tooFar.shopId } })).toBe(0)
  })

  it('and pickup-only shops are left out of product search and the category counts', async () => {
    const category = 'Too Far Test Goods'
    await prisma.shop.updateMany({ where: { name: { in: ['One Km', 'Pickup Only', 'Four Km'] } }, data: { category } })
    bumpShopDirectoryGeneration()

    const categories = await request(app).get('/api/public/categories').query({ lat: HOME.latitude, lng: HOME.longitude })
    expect(categories.body.items).toContainEqual({ category, shopCount: 1 })

    const search = await request(app)
      .get('/api/public/search')
      .query({ q: 'milk', category, lat: HOME.latitude, lng: HOME.longitude })
    expect(search.status).toBe(200)
    expect(JSON.stringify(search.body)).not.toContain('Pickup Only')
    expect(search.body.meta).toMatchObject({ shopsSearched: 1 })
  })
})
