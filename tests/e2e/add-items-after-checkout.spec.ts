/**
 * "Add more items", the customer's half. NearCart-Inventory holds the state (its own rules are
 * tested there); here: when it is offered, that the bill grows exactly once by exactly the added
 * price, and that a lost reply is repaired by the next read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createInventoryClientMock } from '../helpers/inventory-mock-factory'

vi.mock('../../src/services/inventory-client.service', () => createInventoryClientMock())
vi.mock('../../src/services/push-notification.service', () => ({
  sendPushToCustomer: vi.fn(async () => undefined),
  sendPushToTokens: vi.fn(async () => undefined),
}))

import request from 'supertest'

import app from '../../src/app'
import prisma from '../../src/lib/prisma'
import {
  checkInventoryAvailability,
  getInventorySalesOrderStatus,
  updateInventoryAddItems,
} from '../../src/services/inventory-client.service'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'
import { TEST_UNIT_PRICE } from '../helpers/inventory-mock-data'

const statusMock = vi.mocked(getInventorySalesOrderStatus)
const addMock = vi.mocked(updateInventoryAddItems)

type AddItems = { state: string; until: string; requestId?: string; lines?: Array<{ unitPrice: number; quantity: number }>; addedTotal?: number }
/** The shop's side, as far as this feature goes. */
const shop = { status: 'PENDING', addItems: null as AddItems | null }
const snapshot = () => ({ salesOrderId: 'so', orderNumber: 'SO-1', ...shop }) as never

function refuseWith(code: string) {
  return Object.assign(new Error('refused'), { upstreamErrors: { code, status: 'PENDING' } })
}

function shopWorks() {
  shop.status = 'PENDING'
  shop.addItems = null
  statusMock.mockImplementation(async () => snapshot())
  addMock.mockImplementation(async ({ action }) => {
    const until = new Date(Date.now() + 300_000).toISOString()
    if (action.action === 'start') shop.addItems = { state: 'OPEN', until }
    if (action.action === 'cancel') shop.addItems = { state: 'CLOSED', until }
    if (action.action === 'add') {
      shop.addItems = {
        state: 'ADDED',
        until,
        requestId: action.requestId,
        lines: action.lines,
        addedTotal: action.lines.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0),
      }
    }
    return snapshot()
  })
}

let people: Promise<{ shopId: string; token: string; otherToken: string }> | null = null
const getPeople = () =>
  (people ??= (async () => {
    const created = await createApprovedShop({ deliveryFeeDefault: 40, serviceRadiusKm: 50 })
    const [customer, other] = [await registerVerifiedCustomer(), await registerVerifiedCustomer()]
    return { shopId: created.shopId, token: customer.accessToken, otherToken: other.accessToken }
  })())

async function place() {
  shopWorks()
  const { shopId, token, otherToken } = await getPeople()
  const product = `add-${Math.random().toString(36).slice(2, 8)}`
  const placed = await request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send({
    shopId,
    customerName: 'Forgetful Customer',
    customerPhone: '9998887777',
    deliveryAddressLine1: '9 Lane',
    city: 'Test City',
    pincode: '400001',
    paymentMethod: 'COD',
    latitude: 23.03,
    longitude: 72.56,
    items: [{ productId: product, quantity: 2 }],
  })
  expect(placed.status).toBe(201)
  const id = placed.body.item.id as string
  const post = (path: string, body: object = {}, as = token) =>
    request(app).post(`/api/orders/${id}/add-items${path}`).set('Authorization', `Bearer ${as}`).send(body)
  const get = async () => (await request(app).get(`/api/orders/${id}`).set('Authorization', `Bearer ${token}`)).body.item
  const age = (seconds: number) =>
    prisma.order.update({ where: { id }, data: { placedAt: new Date(Date.now() - seconds * 1000) } })
  return { id, product, placed: placed.body.item, post, get, age, otherToken }
}

const requestId = () => `req_${Math.random().toString(36).slice(2, 12)}`

afterEach(() => {
  vi.clearAllMocks()
})

describe('add more items after checkout', () => {
  it('is offered for one minute, only while the shop has not answered', async () => {
    const { get, age, post } = await place()
    const fresh = (await get()).addItems
    expect(fresh.state).toBe('AVAILABLE')
    expect(fresh.secondsLeft).toBeGreaterThan(50)
    expect(fresh.secondsLeft).toBeLessThanOrEqual(60)

    shop.addItems = undefined as never
    expect((await get()).addItems).toBeNull()
    shop.addItems = null

    await age(61)
    expect((await get()).addItems).toBeNull()
    await age(70)
    const late = await post('/start')
    expect(late.status).toBe(409)
    expect(late.body.details.code).toBe('TIME_UP')
    expect(addMock).not.toHaveBeenCalled()

    await age(5)
    shop.status = 'CONFIRMED'
    expect((await get()).addItems).toBeNull()
  })

  it('adds more of the same and something new: the bill grows by exactly their price', async () => {
    const { product, placed, post, get, id } = await place()
    const started = await post('/start')
    expect(started.status).toBe(200)
    expect(started.body.item.addItems.state).toBe('ADDING')

    const body = {
      requestId: requestId(),
      items: [
        { productId: product, quantity: 3, expectedPrice: TEST_UNIT_PRICE },
        { productId: `${product}-new`, quantity: 1 },
        { productId: `${product}-new`, quantity: 1 },
      ],
    }
    const added = await post('', body)
    expect(added.status).toBe(200)

    // Stock is asked for what is already on the order plus the extra ones.
    expect(vi.mocked(checkInventoryAvailability).mock.lastCall![0].items.map((item) => item.quantity)).toEqual([5, 2])

    const order = added.body.item
    expect(order.addItems).toEqual({ state: 'ADDED', addedTotal: 5 * TEST_UNIT_PRICE })
    expect(order.items).toHaveLength(2)
    expect(order.items.find((item: { id: string }) => item.id === placed.items[0].id)).toMatchObject({
      quantity: 5,
      lineTotal: 5 * TEST_UNIT_PRICE,
    })
    expect(order.items.find((item: { id: string }) => item.id !== placed.items[0].id)).toMatchObject({
      name: `Test Product ${product}-new`,
      quantity: 2,
    })
    expect(order.subtotal).toBe(7 * TEST_UNIT_PRICE)
    expect(order.deliveryFee).toBe(placed.deliveryFee)
    expect(order.totalAmount).toBe(placed.totalAmount + 5 * TEST_UNIT_PRICE)

    // The same request again, and several reads at once, change nothing.
    expect((await post('', body)).body.item.totalAmount).toBe(order.totalAmount)
    await Promise.all([get(), get(), get()])
    expect((await get()).totalAmount).toBe(order.totalAmount)
    expect(await prisma.orderItem.count({ where: { orderId: id } })).toBe(2)
    expect(addMock.mock.calls.filter(([input]) => input.action.action === 'add')).toHaveLength(1)
  })

  it('repairs an add whose reply was lost, even after the shop accepted, and only once', async () => {
    const { product, placed, post, get } = await place()
    await post('/start')
    const works = addMock.getMockImplementation()!
    addMock.mockImplementationOnce(async (input) => {
      await works(input)
      throw new Error('socket hang up')
    })
    const body = { requestId: requestId(), items: [{ productId: product, quantity: 1 }] }
    const lost = await post('', body)
    expect(lost.status).toBe(503)

    shop.status = 'CONFIRMED'
    const reads = await Promise.all([get(), get()])
    for (const order of reads) expect(order.status).toBe('ACCEPTED')
    const retried = await post('', body)
    expect(retried.status).toBe(200)
    expect(retried.body.item.totalAmount).toBe(placed.totalAmount + TEST_UNIT_PRICE)
  })

  it('leaves the order alone when the customer changes their mind or the shop says no', async () => {
    const { product, placed, post, get } = await place()
    await post('/start')
    const stopped = await post('/cancel')
    expect(stopped.status).toBe(200)
    expect(stopped.body.item.addItems).toBeNull()
    expect(stopped.body.item.totalAmount).toBe(placed.totalAmount)

    for (const code of ['SHOP_STARTED', 'ALREADY_USED', 'TIME_UP', 'WAITING_FOR_CUSTOMER', 'PRICE_CHANGED']) {
      addMock.mockRejectedValueOnce(refuseWith(code))
      const refused = await post('', { requestId: requestId(), items: [{ productId: product, quantity: 1 }] })
      expect(refused.status).toBe(409)
      expect(refused.body.message).not.toMatch(/refused/)
    }
    expect((await get()).totalAmount).toBe(placed.totalAmount)
  })

  it('only the customer who placed it can use it, and nonsense is refused', async () => {
    const { product, post, otherToken } = await place()
    const body = { requestId: requestId(), items: [{ productId: product, quantity: 1 }] }
    expect((await post('/start', {}, otherToken)).status).toBe(404)
    expect((await post('', body, otherToken)).status).toBe(404)
    expect((await post('', { ...body, items: [] })).status).toBe(400)
    expect((await post('', { ...body, items: [{ productId: product, quantity: 0 }] })).status).toBe(400)
    expect((await post('', { ...body, requestId: 'x' })).status).toBe(400)
    expect(addMock).not.toHaveBeenCalled()
  })
})
