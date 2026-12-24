/** What customers search for and don't find, as the shop's own app gets it (services/search-misses.service.ts). */
import request from 'supertest'
import { beforeEach, describe, expect, it } from 'vitest'

import app from '../../src/app'
import env from '../../src/config/env'
import prisma from '../../src/lib/prisma'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const HERE = { lat: 23.0301, lng: 72.5301 }
const FAR = { lat: 25.0301, lng: 72.5301 }

type Customer = Awaited<ReturnType<typeof registerVerifiedCustomer>>

const search = (customer: Customer, q: string, place = HERE) =>
  request(app).post('/api/customer/search-misses').set('Authorization', `Bearer ${customer.accessToken}`).send({ q, ...place })

async function createShopHere() {
  const shop = await createApprovedShop()
  await prisma.shop.update({ where: { id: shop.shopId }, data: { latitude: HERE.lat, longitude: HERE.lng } })
  return (await prisma.shop.findUniqueOrThrow({ where: { id: shop.shopId } }))
}

const demand = async (organizationId: string, branchIds?: string) =>
  (
    await request(app)
      .get('/api/internal/shops/demand')
      .query({ organizationId, branchIds })
      .set('x-internal-service-token', env.inventoryInternalToken)
  ).body.item

beforeEach(async () => {
  await prisma.searchMiss.deleteMany()
  await prisma.stockAlert.deleteMany()
})

describe('searches that found nothing', () => {
  it('reach shops nearby as a word and a number of customers, never as a person', async () => {
    const [shop, one, two] = await Promise.all([createShopHere(), registerVerifiedCustomer(), registerVerifiedCustomer()])
    expect((await search(one, '  Dog   FOOD ')).status).toBe(201)
    await search(one, 'dog food')
    await search(two, 'dog food')
    await search(two, 'candles')
    await search(two, 'far away thing', FAR)

    const result = await demand(shop.inventoryOrganizationId!)
    expect(result.searches.map(({ term, customers }: { term: string; customers: number }) => [term, customers])).toEqual([
      ['dog food', 2],
      ['candles', 1],
    ])
    expect(Object.keys(result.searches[0]).sort()).toEqual(['customers', 'lastSearchedAt', 'term'])
    expect(JSON.stringify(result)).not.toContain(one.userId)
  })

  it('keep only the finished word, and only roughly where', async () => {
    const customer = await registerVerifiedCustomer()
    await search(customer, 'cand')
    await search(customer, 'candles')
    const rows = await prisma.searchMiss.findMany()
    expect(rows.map((row) => [row.term, row.latitude, row.longitude])).toEqual([['candles', 23.03, 72.53]])
  })

  it('are refused when they are no product name, or without signing in', async () => {
    const customer = await registerVerifiedCustomer()
    for (const q of ['ab', '9876543210', 'me@mail.com', '<b>hi</b>', 'x'.repeat(41)]) {
      expect((await search(customer, q)).status, q).toBe(400)
    }
    expect((await search(customer, 'અગરબત્તી')).status).toBe(201)
    expect((await request(app).post('/api/customer/search-misses').send({ q: 'candles', ...HERE })).status).toBe(401)
  })

  it('are forgotten after a month', async () => {
    const [shop, customer] = await Promise.all([createShopHere(), registerVerifiedCustomer()])
    await search(customer, 'candles')
    await prisma.searchMiss.updateMany({ data: { createdAt: new Date(Date.now() - 31 * 86_400_000) } })
    expect((await demand(shop.inventoryOrganizationId!)).searches).toEqual([])
    await search(customer, 'dog food')
    expect(await prisma.searchMiss.count()).toBe(1)
  })
})

describe('what a shop may ask', () => {
  it('counts the customers waiting for its own sold-out items, per branch', async () => {
    const [shop, other, one, two] = await Promise.all([createShopHere(), createShopHere(), registerVerifiedCustomer(), registerVerifiedCustomer()])
    await prisma.stockAlert.createMany({
      data: [
        { userId: one.userId, shopId: shop.id, productId: 'p1', variantId: 'v1' },
        { userId: two.userId, shopId: shop.id, productId: 'p1', variantId: 'v1' },
        { userId: two.userId, shopId: other.id, productId: 'p2', variantId: 'v2' },
      ],
    })
    expect((await demand(shop.inventoryOrganizationId!, `another-branch,${shop.inventoryBranchId}`)).waiting).toEqual([{ productId: 'p1', variantId: 'v1', customers: 2 }])
    expect((await demand(shop.inventoryOrganizationId!, 'another-branch')).waiting).toEqual([])
  })

  it('needs the token the two servers share', async () => {
    expect((await request(app).get('/api/internal/shops/demand').query({ organizationId: 'x' })).status).toBeGreaterThanOrEqual(401)
  })
})
