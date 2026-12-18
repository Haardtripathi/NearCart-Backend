/**
 * The Inventory side's confirmation-deadline sweep reports an order the shop never confirmed as
 * eventType AUTO_CANCELLED (status REJECTED). The customer must get the "didn't confirm in time"
 * wording, not "the shop was unable to accept your order".
 */
import { describe, expect, it, vi } from 'vitest'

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
import { sendPushToCustomer } from '../../src/services/push-notification.service'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

async function placeOrder() {
  const shop = await createApprovedShop({ deliveryFeeDefault: 40, serviceRadiusKm: 50 })
  const customer = await registerVerifiedCustomer()
  const response = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customer.accessToken}`)
    .send({
      shopId: shop.shopId,
      customerName: 'Auto Cancel Customer',
      customerPhone: '9998887766',
      deliveryAddressLine1: '1 Deadline Street',
      city: 'Test City',
      pincode: '400001',
      paymentMethod: 'COD',
      latitude: 23.03,
      longitude: 72.56,
      items: [{ productId: `ac-${Math.random().toString(36).slice(2, 8)}`, quantity: 1 }],
    })
  expect(response.status).toBe(201)
  return response.body.item.id as string
}

describe('POST /internal/order-events — auto-cancel', () => {
  it('closes the order and tells the customer the shop did not confirm in time', async () => {
    const orderId = await placeOrder()
    vi.mocked(sendPushToCustomer).mockClear()

    const response = await request(app)
      .post('/api/internal/order-events')
      .set('x-internal-service-token', env.inventoryInternalToken)
      .send({ externalOrderId: orderId, status: 'REJECTED', eventType: 'AUTO_CANCELLED' })

    expect(response.status).toBe(200)
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    expect(stored.status).toBe('REJECTED')
    expect(vi.mocked(sendPushToCustomer)).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        title: 'Order cancelled',
        body: expect.stringMatching(/^Test Shop .+ didn't confirm your order in time, so it was cancelled\.$/),
        data: expect.objectContaining({ eventType: 'AUTO_CANCELLED' }),
      }),
    )
  })
})
