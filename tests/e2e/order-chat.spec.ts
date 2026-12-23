/**
 * The customer's door to the chats about an order. The chats and their rules live in
 * NearCart-Inventory (tested there); here: only the customer who placed the order gets through, the
 * shop's refusals arrive as they are, and a message from the shop or driver alerts the customer.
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
let token: string
let otherToken: string
const as = (who: string) => ({ Authorization: `Bearer ${who}` })
const message = { clientMessageId: 'message-0001', text: 'Is it ready?' }

beforeAll(async () => {
  const { shopId } = await createApprovedShop({ deliveryFeeDefault: 40, serviceRadiusKm: 50 })
  token = (await registerVerifiedCustomer()).accessToken
  otherToken = (await registerVerifiedCustomer()).accessToken
  const placed = await request(app).post('/api/orders').set(as(token)).send({
    shopId, customerName: 'Chatty', customerPhone: '9998887777', deliveryAddressLine1: '9 Lane', city: 'Test City',
    pincode: '400001', paymentMethod: 'COD', latitude: 23.03, longitude: 72.56, items: [{ productId: 'chat-product', quantity: 1 }],
  })
  expect(placed.status).toBe(201)
  id = placed.body.item.id
  await vi.waitFor(async () => {
    expect((await prisma.order.findUniqueOrThrow({ where: { id } })).inventorySalesOrderId).toBeTruthy()
  })
})
afterEach(() => vi.clearAllMocks())

describe('order chat, customer side', () => {
  it('passes the call on for the customer who placed the order, with the shop name they know', async () => {
    bridge.mockResolvedValueOnce({ items: [{ room: 'CUSTOMER_SHOP', kind: 'CUSTOMER_SHOP', name: 'Branch 1', unread: 2 }] })
    const list = await request(app).get(`/api/orders/${id}/chats`).set(as(token))
    const order = await prisma.order.findUniqueOrThrow({ where: { id } })
    expect(list.body.items[0]).toMatchObject({ name: order.shopName, unread: 2 })

    bridge.mockResolvedValueOnce({ seq: 1 })
    const sent = await request(app).post(`/api/orders/${id}/chats/CUSTOMER_SHOP/messages`).set(as(token)).send(message)
    expect([sent.status, sent.body.item.seq]).toEqual([201, 1])
    expect(bridge).toHaveBeenLastCalledWith(expect.any(String), id, 'chats/CUSTOMER_SHOP/messages', { method: 'POST', body: message })
  })

  it('lets nobody else in', async () => {
    for (const [method, path] of [['get', ''], ['get', '/CUSTOMER_SHOP/messages'], ['post', '/CUSTOMER_SHOP/messages'], ['post', '/CUSTOMER_SHOP/read']] as const) {
      const body = method === 'post' ? { ...message, seq: 1 } : undefined
      expect((await request(app)[method](`/api/orders/${id}/chats${path}`).set(as(otherToken)).send(body)).status).toBe(404)
      expect((await request(app)[method](`/api/orders/${id}/chats${path}`).send(body)).status).toBe(401)
    }
    expect(bridge).not.toHaveBeenCalled()
  })

  it('passes a refusal on with its code', async () => {
    bridge.mockRejectedValueOnce(Object.assign(new Error('This chat is closed'), { status: 409, upstreamErrors: { code: 'CHAT_CLOSED' } }))
    const sent = await request(app).post(`/api/orders/${id}/chats/CUSTOMER_SHOP/messages`).set(as(token)).send(message)
    expect(sent.status).toBe(409)
    expect(sent.body).toMatchObject({ message: 'This chat is closed', details: { code: 'CHAT_CLOSED' } })
  })

  it('alerts the customer, also after delivery, once per event and without the text', async () => {
    await prisma.order.update({ where: { id }, data: { status: 'DELIVERED' } })
    const event = { externalOrderId: id, status: 'DELIVERED', eventType: 'CHAT_MESSAGE', eventId: `chat-${id}`, chat: { room: 'CUSTOMER_DRIVER', senderName: 'Mahesh' } }
    for (let i = 0; i < 2; i += 1) {
      expect((await request(app).post('/api/internal/order-events').set('x-internal-service-token', env.inventoryInternalToken).send(event)).status).toBe(200)
    }
    expect(push).toHaveBeenCalledTimes(1)
    expect(push.mock.calls[0]![1]).toMatchObject({
      title: 'New order message',
      body: 'Open NearCart to read and reply.',
      data: { orderId: id, chatRoom: 'CUSTOMER_DRIVER' },
    })
    expect((await prisma.order.findUniqueOrThrow({ where: { id } })).status).toBe('DELIVERED')
  })
})
