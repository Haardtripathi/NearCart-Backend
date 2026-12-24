// The shop card behind the customer map: place, rating and an honest delivery time on the list,
// the detail page and product search; and shop search staying inside the nearby filter.
import { randomUUID } from 'node:crypto'

import request from 'supertest'
import { beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/services/inventory-client.service', async () => {
  const { createInventoryClientMock } = await import('../helpers/inventory-mock-factory')
  return createInventoryClientMock()
})

import app from '../../src/app'
import { bumpShopDirectoryGeneration } from '../../src/lib/cache'
import prisma from '../../src/lib/prisma'
import { listInventoryCatalog, searchInventoryShops } from '../../src/services/inventory-client.service'
import { MIN_ORDERS } from '../../src/services/shop-delivery-times.service'
import { createApprovedShop, registerVerifiedCustomer, type CustomerFixture, type ShopFixture } from '../helpers/fixtures'

// Far from every other spec's shops. 0.009 degrees of latitude is about 1 km.
const HOME = { latitude: 15.3647, longitude: 75.124 }
const AT = { lat: HOME.latitude, lng: HOME.longitude }
const KM = 0.009

let customer: CustomerFixture
let near: ShopFixture
let nextDoor: ShopFixture
let farWide: ShopFixture
let tooFar: ShopFixture

async function shopAt(km: number, data: Record<string, unknown>, serviceRadiusKm = 10) {
  const shop = await createApprovedShop({ ...HOME, latitude: HOME.latitude + km * KM, serviceRadiusKm })
  await prisma.shop.update({ where: { id: shop.shopId }, data })
  return shop
}

async function order(
  shop: ShopFixture,
  minutes: number | null,
  data: { status?: 'DELIVERED' | 'CANCELLED'; daysAgo?: number; deliverySpeed?: 'SAVER' } = {},
) {
  const { daysAgo = 1, ...rest } = data
  const placedAt = new Date(Date.now() - daysAgo * 86_400_000)
  return prisma.order.create({
    data: {
      orderNumber: `T-${randomUUID()}`,
      customerUserId: customer.userId,
      shopId: shop.shopSlug,
      shopRecordId: shop.shopId,
      shopName: 'Shop',
      status: 'DELIVERED',
      paymentMethod: 'COD',
      customerName: 'Secret Customer',
      customerPhone: '9876543210',
      deliveryAddressLine1: '7 Private Lane',
      city: 'Hubballi',
      pincode: '580001',
      ...HOME,
      subtotal: 100,
      totalAmount: 100,
      placedAt,
      deliveredAt: minutes == null ? null : new Date(placedAt.getTime() + minutes * 60_000),
      ...rest,
    },
  })
}

type Card = Record<string, unknown> & { id: string; name: string }

async function listShops(query: Record<string, unknown> = AT): Promise<{ items: Card[]; meta: Record<string, unknown> }> {
  bumpShopDirectoryGeneration()
  const response = await request(app).get('/api/public/shops').query({ limit: 100, ...query })
  expect(response.status).toBe(200)
  return response.body
}
const names = async (query: Record<string, unknown>) => (await listShops(query)).items.map((shop) => shop.name)
const card = async (shop: ShopFixture) => (await listShops()).items.find((item) => item.id === shop.shopId)!

beforeAll(async () => {
  customer = await registerVerifiedCustomer()
  near = await shopAt(1, { name: 'Ganesh Dairy', category: 'Dairy', area: 'Vidyanagar', estimatedDeliveryMinutes: 20 })
  nextDoor = await shopAt(2, { name: 'City Medical', category: 'Pharmacy', area: 'Vidyanagar' })
  // Outside the 10 km default, but it delivers 30 km: this turns the nearby filter into an OR.
  farWide = await shopAt(20, { name: 'Highway Dairy', category: 'Dairy', area: 'Dharwad' }, 30)
  tooFar = await shopAt(15, { name: 'Distant Dairy', category: 'Dairy', area: 'Vidyanagar' })
}, 60_000)

describe('shop list for the map', () => {
  it('gives place, distance, fee, rating and time, and nothing private', async () => {
    const shop = await card(near)
    expect(shop).toMatchObject({
      latitude: near.latitude,
      longitude: near.longitude,
      distanceKm: 1,
      deliveryFee: 28,
      averageRating: null,
      reviewCount: 0,
      // 20 min to prepare + 3.3 min on the road = 23, up to 30.
      liveEstimatedDeliveryMinutes: 23,
      etaRange: { minMinutes: 20, maxMinutes: 30 },
    })
    for (const key of ['phone', 'email', 'ownerProfileId', 'inventoryOrganizationId', 'inventoryBranchId']) {
      expect(shop).not.toHaveProperty(key)
    }

    // The same card on the older route, and the same facts on the shop's page.
    const legacy = await request(app).get('/api/shops').query(AT)
    expect(legacy.body.items.find((item: Card) => item.id === near.shopId)).toEqual(shop)
    const detail = await request(app).get(`/api/public/shops/${near.shopSlug}`).query(AT)
    expect(detail.body.item).toMatchObject({
      latitude: near.latitude,
      distanceKm: 1,
      averageRating: null,
      reviewCount: 0,
      etaRange: { minMinutes: 20, maxMinutes: 30 },
    })
    expect(detail.body.item).not.toHaveProperty('inventoryOrganizationId')
  })

  it('claims no delivery time when it cannot know one', async () => {
    const { items } = await listShops({ search: 'Ganesh Dairy' })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ latitude: near.latitude, etaRange: null })
    expect(items[0]).not.toHaveProperty('distanceKm')

    await prisma.shop.update({ where: { id: nextDoor.shopId }, data: { deliveryEnabled: false } })
    expect((await card(nextDoor)).etaRange).toBeNull()
    await prisma.shop.update({ where: { id: nextDoor.shopId }, data: { deliveryEnabled: true } })
  })

  it('shows a new review straight away', async () => {
    const reviewed = await order(nextDoor, 30)
    const response = await request(app)
      .post(`/api/orders/${reviewed.id}/review`)
      .set('Authorization', `Bearer ${customer.accessToken}`)
      .send({ rating: 4 })
    expect(response.status).toBe(201)
    expect(await card(nextDoor)).toMatchObject({ averageRating: 4, reviewCount: 1 })
  })
})

describe('real delivery times', () => {
  it('are used once there are enough, ignoring every order that says nothing', async () => {
    // One short of enough. None of the others may count towards it.
    for (let index = 0; index < MIN_ORDERS - 1; index += 1) await order(near, 44)
    await order(near, 44, { status: 'CANCELLED' })
    await order(near, null)
    await order(near, 1)
    await order(near, 60 * 20)
    await order(near, 44, { daysAgo: 90 })
    await order(near, 44, { deliverySpeed: 'SAVER' })
    expect((await card(near)).etaRange).toEqual({ minMinutes: 20, maxMinutes: 30 })

    await order(near, 52)
    // Those customers were 1 km away as well, so there is no shift.
    expect((await card(near)).etaRange).toEqual({ minMinutes: 40, maxMinutes: 45 })
    expect((await card(nextDoor)).etaRange).toEqual({ minMinutes: 25, maxMinutes: 40 })

    const detail = await request(app).get(`/api/public/shops/${near.shopSlug}`).query(AT)
    expect(detail.body.item.etaRange).toEqual({ minMinutes: 40, maxMinutes: 45 })
    expect(JSON.stringify(detail.body)).not.toMatch(/Secret Customer|Private Lane|9876543210/)
  })
})

describe('shop search', () => {
  it('matches category and area without letting far shops back in', async () => {
    // farWide reaches 30 km; tooFar is nearer but only delivers 10 km.
    expect(await names({ ...AT, search: 'dairy' })).toEqual(['Ganesh Dairy', 'Highway Dairy'])
    expect(await names({ ...AT, search: 'vidyanagar' })).toEqual(['Ganesh Dairy', 'City Medical'])
    expect(await names({ ...AT, search: 'dairy vidyanagar' })).toEqual(['Ganesh Dairy'])
    expect(await names({ ...AT, search: 'medcial store' })).toEqual(['City Medical'])
    expect(await names({ ...AT, search: 'dairy', category: 'Pharmacy' })).toEqual([])
    expect(await names({ ...AT, search: 'nothing here' })).toEqual([])
  })

  it('counts and pages what matched', async () => {
    const page = await listShops({ ...AT, search: 'dairy', limit: 1, page: 2 })
    expect(page.items.map((shop) => shop.id)).toEqual([farWide.shopId])
    expect(page.meta).toMatchObject({ matched: 2, total: 1, hasMore: false })
  })

  it('works without a location too', async () => {
    const found = await names({ search: 'dairy vidyanagar' })
    expect(found.sort()).toEqual(['Distant Dairy', 'Ganesh Dairy'])
    expect(tooFar.shopId).toBeTruthy()
  })
})

describe('product search for the map', () => {
  const product = (id: string, name: string, price: number, category: string) => ({
    id, slug: id, name, description: null, imageUrl: null, price, mrp: price, stockStatus: 'IN_STOCK' as const,
    availableQty: 9, isAvailable: true, category: { id: category, slug: category, name: category },
    brand: null, unitLabel: null, hasVariants: false, variantCount: 1, primaryVariantId: `${id}-v`,
  })

  it('says which shop sells it, where that is, how far and how long', async () => {
    const orgOf = async (shop: ShopFixture) =>
      (await prisma.shop.findUniqueOrThrow({ where: { id: shop.shopId } })).inventoryOrganizationId
    const nearOrg = await orgOf(near)
    const nextDoorOrg = await orgOf(nextDoor)
    vi.mocked(listInventoryCatalog).mockImplementation(async (input) => {
      const all =
        input.organizationId === nearOrg
          ? [
              product('kool', 'Amul Kool Café', 25, 'Milk'),
              product('choc', 'Amul Milk Chocolate', 45, 'Chocolates'),
              product('toned', 'Amul Taaza Toned Milk', 29, 'Milk'),
              product('other', 'Mother Dairy Milk', 30, 'Milk'),
            ]
          : input.organizationId === nextDoorOrg
            ? [product('gold', 'Amul Gold Milk', 34, 'Milk')]
            : []
      const items = all.filter((item) => `${item.name} ${item.category?.name}`.toLowerCase().includes((input.search ?? '').toLowerCase()))
      return {
        items: items.slice(0, input.limit),
        pagination: { page: 1, limit: input.limit ?? 20, totalItems: items.length, totalPages: 1 },
        filters: { categories: [], brands: [] },
        shopInventory: {
          organization: { id: input.organizationId, name: '', slug: '', currencyCode: 'INR' },
          branch: { id: input.branchId, name: '', code: null },
        },
      }
    })

    const response = await request(app).get('/api/public/search').query({ ...AT, q: 'Amul milk', limit: 60 })
    expect(response.status).toBe(200)
    // Milk before a milk drink before chocolate; another brand's milk is not "Amul milk".
    expect(response.body.items.map((item: Card) => item.name)).toEqual([
      'Amul Taaza Toned Milk',
      'Amul Gold Milk',
      'Amul Kool Café',
      'Amul Milk Chocolate',
    ])
    expect(response.body.items[0]).toMatchObject({ price: 29, shop: await card(near) })
    expect(response.body.items[1].shop).toMatchObject({
      id: nextDoor.shopId,
      latitude: nextDoor.latitude,
      distanceKm: 2,
      deliveryFee: 36,
      etaRange: { minMinutes: 25, maxMinutes: 40 },
    })
    expect(response.body.meta.perShopTotals).toMatchObject({ [near.shopId]: 3, [nextDoor.shopId]: 1 })
  })

  it('asks Inventory once for all shops, ranks across them and passes on the corrected words', async () => {
    const branchOf = async (shop: ShopFixture) =>
      (await prisma.shop.findUniqueOrThrow({ where: { id: shop.shopId } })).inventoryBranchId!
    const [nearBranch, nextDoorBranch, farBranch] = await Promise.all([near, nextDoor, farWide].map(branchOf))
    vi.mocked(listInventoryCatalog).mockClear()
    vi.mocked(searchInventoryShops).mockClear()
    vi.mocked(searchInventoryShops).mockImplementationOnce(async (input) => {
      const found = (branchId: string, totalItems: number, items: Array<ReturnType<typeof product> & { relevance: number }>) => ({
        organizationId: input.shops.find((shop) => shop.branchId === branchId)!.organizationId, branchId, totalItems, items,
      })
      return {
        correctedSearch: 'doodh',
        shops: [
          found(nearBranch, 12, [{ ...product('toned', 'Amul Taaza', 29, 'Milk'), relevance: 100 }, { ...product('choc', 'Milk Chocolate', 45, 'Chocolates'), relevance: 40 }]),
          found(nextDoorBranch, 1, [{ ...product('gold', 'Amul Gold', 34, 'Milk'), relevance: 100 }]),
        ],
      }
    })

    const response = await request(app).get('/api/public/search').query({ ...AT, q: 'dhoodh', limit: 60 })
    expect(response.status).toBe(200)
    expect(response.body.items.map((item: Card) => item.name)).toEqual(['Amul Taaza', 'Amul Gold', 'Milk Chocolate'])
    expect(response.body.items[0].relevance).toBeUndefined()
    expect(response.body.meta).toMatchObject({
      correctedQuery: 'doodh',
      perShopTotals: { [near.shopId]: 12, [nextDoor.shopId]: 1 },
      // The shop Inventory left out is not open for business.
      shopsSearched: 3, shopsSucceeded: 2, shopsFailed: 1,
    })
    expect(searchInventoryShops).toHaveBeenCalledTimes(1)
    expect(vi.mocked(searchInventoryShops).mock.calls[0]![0].shops.map((shop) => shop.branchId).sort()).toEqual([nearBranch, nextDoorBranch, farBranch].sort())
    expect(listInventoryCatalog).not.toHaveBeenCalled()
  })

  it('says so when Inventory is down, instead of asking every shop on its own', async () => {
    vi.mocked(listInventoryCatalog).mockClear()
    vi.mocked(searchInventoryShops).mockRejectedValueOnce(Object.assign(new Error('Inventory is down'), { status: 502 }))
    expect((await request(app).get('/api/public/search').query({ ...AT, q: 'milk' })).status).toBe(502)
    expect(listInventoryCatalog).not.toHaveBeenCalled()
  })
})
