/**
 * What the customer says at checkout (send the rest, which notes they pay with), what they correct
 * while the order runs, and the wait for people who don't take their orders.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createInventoryClientMock } from '../helpers/inventory-mock-factory'

vi.mock('../../src/services/inventory-client.service', () => createInventoryClientMock())
vi.mock('../../src/services/push-notification.service', () => ({
  sendPushToCustomer: vi.fn(async () => undefined),
  sendPushToTokens: vi.fn(async () => undefined),
}))

import request from 'supertest'

import app from '../../src/app'
import env from '../../src/config/env'
import prisma from '../../src/lib/prisma'
import {
  getInventorySalesOrderStatus,
  pushSalesOrderToInventory,
  respondToInventoryPartialFulfilment,
  updateInventoryDeliveryDetails,
} from '../../src/services/inventory-client.service'
import { sendPushToCustomer } from '../../src/services/push-notification.service'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const pushMock = vi.mocked(sendPushToCustomer)
const bridgeMock = vi.mocked(pushSalesOrderToInventory)
const respondMock = vi.mocked(respondToInventoryPartialFulfilment)
const detailsMock = vi.mocked(updateInventoryDeliveryDetails)

// Signing up is rate limited, so the file shares its people; each no-show test needs its own.
let shopPromise: Promise<string> | null = null
const shop = () => (shopPromise ??= createApprovedShop({ deliveryFeeDefault: 40, serviceRadiusKm: 50 }).then((entry) => entry.shopId))
let customerPromise: Promise<string> | null = null
const customer = () => (customerPromise ??= registerVerifiedCustomer().then((entry) => entry.accessToken))

const checkout = async (token: string, extra: object = {}) =>
  request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send({
    shopId: await shop(),
    customerName: 'Wishing Customer',
    customerPhone: '9998887777',
    deliveryAddressLine1: 'Flat 204, Wrong House',
    city: 'Ahmedabad',
    pincode: '380015',
    landmark: 'Temple',
    paymentMethod: 'COD',
    latitude: 23.03,
    longitude: 72.56,
    items: [{ productId: 'wish-a', quantity: 4 }, { productId: 'wish-b', quantity: 2 }],
    ...extra,
  })

async function place(extra: object = {}) {
  const token = await customer()
  const response = await checkout(token, extra)
  expect(response.status).toBe(201)
  return { token, ...response.body.item } as { token: string; id: string; items: Array<{ inventoryProductId: string }>; [key: string]: unknown }
}

const event = (body: object) =>
  request(app).post('/api/internal/order-events').set('X-Internal-Service-Token', env.inventoryInternalToken).send(body)

const correct = (order: { id: string; token: string }, body: object = {}) =>
  request(app).patch(`/api/orders/${order.id}/delivery-details`).set('Authorization', `Bearer ${order.token}`)
    .send({ deliveryAddressLine1: 'Flat 402, Right House', deliveryAddressLine2: 'B wing', landmark: '', customerPhone: '+91 98765 43210', notes: 'Ring twice', ...body })

beforeEach(() => {
  for (const mock of [pushMock, bridgeMock, respondMock, detailsMock]) mock.mockClear()
})

describe('wishes at checkout', () => {
  it('keeps them and tells the shop, with an anonymous key for the account', async () => {
    const order = await place({ ifMissing: 'SEND_REST', paysWith: 500 })
    expect(order).toMatchObject({ ifMissing: 'SEND_REST', paysWith: 500 })
    const sent = bridgeMock.mock.calls[0]![0]
    expect(sent.wishes).toEqual({ ifMissing: 'SEND_REST', paysWith: 500 })
    expect(sent.customer.key).toMatch(/^[a-f0-9]{64}$/)

    await place()
    expect(bridgeMock.mock.calls[1]![0].customer.key).toBe(sent.customer.key)
    expect(bridgeMock.mock.calls[1]![0].wishes).toBeUndefined()
  })

  it('asks when the customer chose nothing', async () => {
    expect(await place()).toMatchObject({ ifMissing: 'ASK', paysWith: null })
  })
})

describe('send the rest', () => {
  const propose = (order: Awaited<ReturnType<typeof place>>, proposedTotal: number) => {
    const partialFulfilment = {
      state: 'AWAITING_CUSTOMER', proposedAt: new Date().toISOString(), respondedAt: null, expiresAt: new Date(Date.now() + 600_000).toISOString(), note: null,
      removedItems: [{ itemId: 'x', productId: order.items[1]!.inventoryProductId, variantId: null, name: 'Bread', variantName: null, quantity: 2, lineTotal: 200, reason: null }],
      reducedItems: [], originalTotal: 600, proposedTotal, proposedAmountPayable: proposedTotal + 40,
    }
    vi.mocked(getInventorySalesOrderStatus).mockResolvedValueOnce({ salesOrderId: 's', orderNumber: 'S', status: 'PENDING', partialFulfilment } as never)
    return event({ externalOrderId: order.id, status: 'PENDING', eventType: 'PARTIAL_PROPOSED', partialFulfilment })
  }

  it('says yes for the customer and tells them what is missing', async () => {
    const order = await place({ ifMissing: 'SEND_REST' })
    expect((await propose(order, 400)).status).toBe(200)

    expect(respondMock).toHaveBeenCalledWith(expect.objectContaining({ externalOrderId: order.id, accepted: true, agreedInAdvance: true }))
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } })
    expect(stored.subtotal).toBe(400)
    expect(stored.items).toHaveLength(1)
    expect(pushMock).toHaveBeenCalledTimes(1)
    expect(pushMock.mock.calls[0]![1].body).toBe('Not enough in the shop: Bread. As you asked, the rest is on its way. You pay ₹440.')
  })

  it('asks when less than half is left, or when the shop can\'t be answered', async () => {
    const small = await place({ ifMissing: 'SEND_REST' })
    await propose(small, 200)
    expect(respondMock).not.toHaveBeenCalled()
    expect(pushMock).toHaveBeenCalledTimes(1)

    const unlucky = await place({ ifMissing: 'SEND_REST' })
    respondMock.mockRejectedValueOnce(new Error('timeout'))
    await propose(unlucky, 400)
    expect(pushMock.mock.calls[1]![1].body).not.toContain('on its way')
    expect((await prisma.order.findUniqueOrThrow({ where: { id: unlucky.id } })).subtotal).toBe(600)
  })

  it('leaves the choice to everybody else', async () => {
    const order = await place()
    await propose(order, 400)
    expect(respondMock).not.toHaveBeenCalled()
  })
})

describe('correcting the address of a running order', () => {
  it('tells the shop first, then changes the order', async () => {
    const order = await place()
    const response = await correct(order)
    expect(response.status).toBe(200)
    expect(response.body.item).toMatchObject({ deliveryAddressLine1: 'Flat 402, Right House', deliveryAddressLine2: 'B wing', landmark: null, customerPhone: '9876543210', notes: 'Ring twice', latitude: 23.03 })
    expect(detailsMock).toHaveBeenCalledWith(expect.objectContaining({
      externalOrderId: order.id, addressLine: 'Flat 402, Right House, B wing, Ahmedabad, 380015', phone: '9876543210', notes: 'Ring twice',
    }))
  })

  it('changes nothing when the shop can\'t be reached', async () => {
    const order = await place()
    detailsMock.mockRejectedValueOnce(new Error('timeout'))
    expect((await correct(order)).status).toBe(503)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).deliveryAddressLine1).toBe('Flat 204, Wrong House')
  })

  it('corrects the other shop of the same trip too, but not its note', async () => {
    const [first, second, alone] = [await place({ notes: 'one' }), await place({ notes: 'two' }), await place()]
    await prisma.order.updateMany({ where: { id: { in: [first.id, second.id] } }, data: { checkoutGroupId: `group-${first.id}` } })
    await correct(first)
    expect(await prisma.order.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({ deliveryAddressLine1: 'Flat 402, Right House', notes: 'two' })
    expect(await prisma.order.findUniqueOrThrow({ where: { id: alone.id } })).toMatchObject({ deliveryAddressLine1: 'Flat 204, Wrong House' })
    expect(detailsMock).toHaveBeenCalledTimes(2)
  })

  it('refuses finished orders, other people and a phone number that isn\'t one', async () => {
    const order = await place()
    expect((await correct(order, { customerPhone: '12345' })).status).toBe(400)
    const stranger = (await registerVerifiedCustomer()).accessToken
    expect((await correct({ id: order.id, token: stranger })).status).toBe(404)
    await prisma.order.update({ where: { id: order.id }, data: { status: 'DELIVERED' } })
    expect((await correct(order)).status).toBe(409)
    expect(detailsMock).not.toHaveBeenCalled()
  })
})

describe('orders nobody took', () => {
  const failDelivery = (id: string, failureCode: string) =>
    event({ externalOrderId: id, status: 'RETURNED', eventType: 'DELIVERY_FAILED', rejectionReason: 'Reason from the driver', failureCode })

  it('makes the customer wait after three in a month, and only for their own doing', async () => {
    const token = (await registerVerifiedCustomer()).accessToken
    const placedIds: string[] = []
    for (const code of ['CUSTOMER_REFUSED', 'WRONG_ADDRESS', 'CUSTOMER_UNREACHABLE', 'VEHICLE_PROBLEM', 'CUSTOMER_REFUSED']) {
      const placed = await checkout(token)
      expect(placed.status).toBe(201)
      placedIds.push(placed.body.item.id)
      expect((await failDelivery(placed.body.item.id, code)).status).toBe(200)
    }
    const refused = await checkout(token)
    expect(refused.status).toBe(403)
    expect(refused.body.message).toContain('3 of your orders came back')

    // A month later the oldest no longer counts.
    const [oldest] = await prisma.order.findMany({ where: { id: { in: placedIds } }, orderBy: { placedAt: 'asc' } })
    await prisma.order.update({ where: { id: oldest!.id }, data: { placedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) } })
    expect((await checkout(token)).status).toBe(201)
  })
})

describe('a shop that blocked the customer', () => {
  it('says so instead of "try again"', async () => {
    bridgeMock.mockRejectedValueOnce(Object.assign(new Error("This shop doesn't take orders from this customer"), { status: 409 }))
    const refused = await checkout(await customer())
    expect(refused.status).toBe(409)
    expect(refused.body.message).toContain("can't take orders from you")
  })
})
