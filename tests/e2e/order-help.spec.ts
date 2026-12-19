/**
 * "Get help" with an order, the customer's door. The reports and their rules live in
 * NearCart-Inventory (tested there); here: only the customer who placed the order gets through,
 * only with their own photos, and an answer alerts them.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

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
import { callInventoryOrder } from '../../src/services/inventory-client.service'
import { sendPushToCustomer } from '../../src/services/push-notification.service'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const bridge = vi.mocked(callInventoryOrder)
const push = vi.mocked(sendPushToCustomer)
let id: string
let userId: string
let token: string
let otherToken: string
const as = (who: string) => ({ Authorization: `Bearer ${who}` })
const report = { clientRequestId: 'report-0001', kind: 'MISSING_ITEMS', items: [{ id: 'i1', quantity: 1 }], text: '' }
const item = { id: 'c1', title: 'Items are missing', order: { id: 'inventory-id', orderNumber: 'X', shopName: 'Branch 1' } }

beforeAll(async () => {
  const { shopId } = await createApprovedShop({ deliveryFeeDefault: 40, serviceRadiusKm: 50 })
  token = (await registerVerifiedCustomer()).accessToken
  otherToken = (await registerVerifiedCustomer()).accessToken
  const placed = await request(app).post('/api/orders').set(as(token)).send({
    shopId, customerName: 'Helped', customerPhone: '9998887777', deliveryAddressLine1: '9 Lane', city: 'Test City',
    pincode: '400001', paymentMethod: 'COD', latitude: 23.03, longitude: 72.56, items: [{ productId: 'help-product', quantity: 1 }],
  })
  expect(placed.status).toBe(201)
  id = placed.body.item.id
  await vi.waitFor(async () => {
    const order = await prisma.order.findUniqueOrThrow({ where: { id } })
    expect(order.inventorySalesOrderId).toBeTruthy()
    userId = order.customerUserId!
  })
})
afterEach(() => vi.clearAllMocks())

describe('order help, customer side', () => {
  it('shows the order and the shop the way the customer knows them', async () => {
    bridge.mockResolvedValueOnce({ answers: [], topics: [], items: [], cases: [item] })
    const help = await request(app).get(`/api/orders/${id}/help`).set(as(token))
    const order = await prisma.order.findUniqueOrThrow({ where: { id } })
    expect(help.body.cases[0].order).toMatchObject({ id, shopName: order.shopName })
    expect(bridge).toHaveBeenLastCalledWith(expect.any(String), id, 'help', {})
  })

  it("passes a report on with the customer's own photos only", async () => {
    const own = `https://res.cloudinary.com/${env.cloudinaryCloudName}/image/upload/v1/${env.cloudinaryUploadFolder}/order-photos/${userId}/a.jpg`
    bridge.mockResolvedValueOnce(item)
    const sent = await request(app).post(`/api/orders/${id}/help/cases`).set(as(token)).send({ ...report, photos: [own] })
    expect([sent.status, sent.body.item.order.id]).toEqual([201, id])
    expect(bridge).toHaveBeenLastCalledWith(expect.any(String), id, 'help/cases', { method: 'POST', body: { ...report, photos: [own] } })

    bridge.mockClear()
    for (const photos of [['https://example.com/a.jpg'], [own.replace(userId, 'someone-else')], Array(6).fill(own)]) {
      expect((await request(app).post(`/api/orders/${id}/help/cases`).set(as(token)).send({ ...report, photos })).status).toBe(400)
    }
    expect(bridge).not.toHaveBeenCalled()
  })

  it('lets nobody else in', async () => {
    const calls = [['get', ''], ['post', '/cases'], ['post', '/cases/c1/messages'], ['post', '/cases/c1/accept'], ['post', '/cases/c1/ask-nearcart']] as const
    for (const [method, path] of calls) {
      const body = method === 'post' ? { ...report, photos: [], clientId: 'message-0001', text: 'hi' } : undefined
      expect((await request(app)[method](`/api/orders/${id}/help${path}`).set(as(otherToken)).send(body)).status).toBe(404)
      expect((await request(app)[method](`/api/orders/${id}/help${path}`).send(body)).status).toBe(401)
    }
    expect(bridge).not.toHaveBeenCalled()
  })

  it('an answer alerts the customer and changes nothing about the order', async () => {
    const before = await prisma.order.findUniqueOrThrow({ where: { id } })
    const event = (fromShop: boolean, eventId: string) =>
      request(app).post('/api/internal/order-events').set('x-internal-service-token', env.inventoryInternalToken!)
        .send({ externalOrderId: id, status: 'DELIVERED', eventType: 'CASE_UPDATE', eventId, orderCase: { id: 'c1', fromShop } })
    expect((await event(true, `case-a-${id}`)).status).toBe(200)
    await event(true, `case-a-${id}`) // the same one again
    expect(push).toHaveBeenCalledTimes(1)
    expect(push.mock.calls[0]).toMatchObject([userId, { title: `${before.shopName} answered your report`, data: { orderId: id, caseId: 'c1' } }])
    await event(false, `case-b-${id}`)
    expect(push.mock.calls[1]![1].title).toBe('NearCart answered your report')
    expect((await prisma.order.findUniqueOrThrow({ where: { id } })).status).toBe(before.status)
  })
})
