/**
 * "Tell me when it's back" (services/stock-alerts.service.ts). The stock itself comes from
 * NearCart-Inventory, which is mocked here.
 */
import { randomUUID } from 'node:crypto'

import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import app from '../../src/app'
import prisma from '../../src/lib/prisma'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const checkStock = vi.hoisted(() => vi.fn())
const push = vi.hoisted(() => vi.fn())

vi.mock('../../src/services/inventory-client.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/inventory-client.service')>()),
  checkInventoryAvailability: checkStock,
}))
vi.mock('../../src/services/push-notification.service', () => ({ sendPushToCustomer: push, sendPushToTokens: vi.fn() }))

const { sendStockAlerts } = await import('../../src/services/stock-alerts.service')

/** Pieces in stock per variant; a variant that isn't listed no longer exists. */
let stock: Record<string, number> = {}

type Shop = Awaited<ReturnType<typeof createApprovedShop>>
type Customer = Awaited<ReturnType<typeof registerVerifiedCustomer>>

const api = (customer: Customer) => ({
  list: async () => (await request(app).get('/api/customer/stock-alerts').set('Authorization', `Bearer ${customer.accessToken}`)).body.item.variantIds,
  add: (shop: Shop, variantId: string) =>
    request(app).post('/api/customer/stock-alerts').set('Authorization', `Bearer ${customer.accessToken}`).send({ shopId: shop.shopSlug, productId: `product-${variantId}`, variantId }),
  remove: (variantId: string) => request(app).delete(`/api/customer/stock-alerts/${variantId}`).set('Authorization', `Bearer ${customer.accessToken}`),
})

const soldOut = () => {
  const id = randomUUID()
  stock[id] = 0
  return id
}

beforeEach(async () => {
  await prisma.stockAlert.deleteMany()
  stock = {}
  push.mockReset()
  checkStock.mockReset()
  checkStock.mockImplementation(async ({ items }: { items: Array<{ productId: string; variantId: string }> }) => ({
    items: items.map(({ productId, variantId }) =>
      variantId in stock
        ? { productId, variantId, availableQuantity: stock[variantId], status: stock[variantId]! > 0 ? 'VALID' : 'OUT_OF_STOCK', product: { name: `Item ${variantId.slice(0, 4)}` } }
        : { productId, variantId, availableQuantity: 0, status: 'NOT_FOUND', code: 'VARIANT_UNAVAILABLE' },
    ),
  }))
})

describe('waiting for a sold-out item', () => {
  it('can be switched on and off, and a second tap changes nothing', async () => {
    const [shop, customer] = await Promise.all([createApprovedShop(), registerVerifiedCustomer()])
    const milk = soldOut()

    expect((await api(customer).add(shop, milk)).status).toBe(201)
    expect((await api(customer).add(shop, milk)).status).toBe(201)
    expect(await api(customer).list()).toEqual([milk])

    expect((await api(customer).remove(milk)).status).toBe(200)
    expect(await api(customer).list()).toEqual([])
  })

  it('is refused for an item that is in stock or no longer sold, and for a guest', async () => {
    const [shop, customer] = await Promise.all([createApprovedShop(), registerVerifiedCustomer()])
    const bread = soldOut()
    stock[bread] = 3

    expect((await api(customer).add(shop, bread)).status).toBe(409)
    expect((await api(customer).add(shop, 'gone')).status).toBe(404)
    expect((await request(app).post('/api/customer/stock-alerts').send({ shopId: shop.shopId, productId: 'p', variantId: bread })).status).toBe(401)
    expect(await prisma.stockAlert.count()).toBe(0)
  })
})

describe('the push', () => {
  it('goes out once per customer, names what is back, and leaves the rest waiting', async () => {
    const [shop, first, second] = await Promise.all([createApprovedShop(), registerVerifiedCustomer(), registerVerifiedCustomer()])
    const [milk, eggs, rice] = [soldOut(), soldOut(), soldOut()]
    for (const item of [milk, eggs, rice]) await api(first).add(shop, item)
    await api(second).add(shop, rice)

    expect(await sendStockAlerts()).toBe(0)
    expect(push).not.toHaveBeenCalled()

    stock[milk] = 5
    stock[eggs] = 1
    expect(await sendStockAlerts()).toBe(1)
    expect(push).toHaveBeenCalledTimes(1)
    const [, message] = push.mock.calls[0]!
    expect(message.body).toContain(`Item ${milk.slice(0, 4)} and Item ${eggs.slice(0, 4)} are back at`)
    expect(message.data).toMatchObject({ eventType: 'STOCK_BACK', shopSlug: shop.shopSlug })

    expect(await sendStockAlerts()).toBe(0)
    expect(await api(first).list()).toEqual([rice])
    expect(await api(second).list()).toEqual([rice])
  })

  it('waits until the shop is open', async () => {
    const [shop, customer] = await Promise.all([createApprovedShop(), registerVerifiedCustomer()])
    const milk = soldOut()
    await api(customer).add(shop, milk)
    stock[milk] = 5

    await prisma.shop.update({ where: { id: shop.shopId }, data: { isOpenToday: false } })
    expect(await sendStockAlerts()).toBe(0)
    expect(await api(customer).list()).toEqual([milk])

    await prisma.shop.update({ where: { id: shop.shopId }, data: { isOpenToday: true } })
    expect(await sendStockAlerts()).toBe(1)
  })

  it('keeps everyone waiting when the stock can not be read, without stopping the other shops', async () => {
    const [down, fine, customer] = await Promise.all([createApprovedShop(), createApprovedShop(), registerVerifiedCustomer()])
    const [milk, eggs] = [soldOut(), soldOut()]
    await api(customer).add(down, milk)
    await api(customer).add(fine, eggs)
    stock[milk] = 1
    stock[eggs] = 1
    const answer = checkStock.getMockImplementation()!
    checkStock.mockImplementation(async (input: { items: Array<{ variantId: string }> }) => {
      if (input.items.some((item) => item.variantId === milk)) throw new Error('Inventory is down')
      return answer(input)
    })

    expect(await sendStockAlerts()).toBe(1)
    expect(await api(customer).list()).toEqual([milk])
  })

  it('stops waiting after two months', async () => {
    const [shop, customer] = await Promise.all([createApprovedShop(), registerVerifiedCustomer()])
    const milk = soldOut()
    await api(customer).add(shop, milk)
    await sendStockAlerts(new Date(Date.now() + 59 * 86_400_000))
    expect(await api(customer).list()).toEqual([milk])
    await sendStockAlerts(new Date(Date.now() + 61 * 86_400_000))
    expect(await api(customer).list()).toEqual([])
  })
})
