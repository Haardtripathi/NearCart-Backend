/**
 * Customer flow + bridge contract fixes from the 2026-12-09 audit ("fix all" round):
 *
 *  - a customer cancel refused by the shop (it confirmed first) shows the customer the true status;
 *    the retry sweep is the only caller that sends SYNC_RETRY;
 *  - retried order-event webhooks (same eventId) never double-push the customer;
 *  - the orders list reconciles live orders whose webhook was lost, within a bounded budget;
 *  - a partial-fulfilment answer after the shop closed the order is a quiet no-op;
 *  - checkout requires a pinned delivery location (saved addresses included);
 *  - a shop's serviceRadiusKm can only widen the default;
 *  - a stale cart variant is reported as unavailable.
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
import {
  cancelSalesOrderInInventory,
  checkInventoryAvailability,
  getInventorySalesOrderStatus,
  respondToInventoryPartialFulfilment,
} from '../../src/services/inventory-client.service'
import { sendPushToCustomer } from '../../src/services/push-notification.service'
import { reconcileFailedInventorySyncs } from '../../src/services/orders.service'
import { createHttpError } from '../../src/utils/httpError'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const cancelMock = vi.mocked(cancelSalesOrderInInventory)
const statusMock = vi.mocked(getInventorySalesOrderStatus)
const respondMock = vi.mocked(respondToInventoryPartialFulfilment)
const availabilityMock = vi.mocked(checkInventoryAvailability)
const pushMock = vi.mocked(sendPushToCustomer)

const INTERNAL_TOKEN = process.env.INVENTORY_INTERNAL_TOKEN ?? env.inventoryInternalToken
const DROP = { latitude: 23.03, longitude: 72.56 }

let sharedFixture: Promise<{ shopId: string; accessToken: string }> | null = null

function getFixture() {
  if (!sharedFixture) {
    sharedFixture = (async () => {
      const shop = await createApprovedShop({ deliveryFeeDefault: 40, serviceRadiusKm: 50 })
      const customer = await registerVerifiedCustomer()
      return { shopId: shop.shopId, accessToken: customer.accessToken }
    })()
  }

  return sharedFixture
}

function orderBody(shopId: string, extra: Record<string, unknown> = {}) {
  return {
    shopId,
    customerName: 'Audit Customer',
    customerPhone: '9998887766',
    deliveryAddressLine1: '1 Audit Street',
    city: 'Test City',
    pincode: '400001',
    paymentMethod: 'COD',
    items: [{ productId: `audit-${Math.random().toString(36).slice(2, 8)}`, quantity: 1 }],
    ...DROP,
    ...extra,
  }
}

async function placeOrder(fixture?: { shopId: string; accessToken: string }) {
  const resolved = fixture ?? (await getFixture())
  const response = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${resolved.accessToken}`)
    .send(orderBody(resolved.shopId))

  expect(response.status).toBe(201)
  return { id: response.body.item.id as string, accessToken: resolved.accessToken }
}

function upstream409(errors: Record<string, unknown>) {
  const error = createHttpError(409, 'Order can no longer be cancelled by the customer')
  Object.defineProperty(error, 'upstreamErrors', { value: errors, enumerable: false })
  return error
}

function sendEvent(body: Record<string, unknown>) {
  return request(app)
    .post('/api/internal/order-events')
    .set('x-internal-service-token', INTERNAL_TOKEN)
    .send(body)
}

describe('customer cancel after the shop confirmed', () => {
  it('answers 409 with the true status and records it locally (customer cancel sends CUSTOMER)', async () => {
    const order = await placeOrder()
    cancelMock.mockClear()
    cancelMock.mockRejectedValueOnce(upstream409({ status: 'CONFIRMED', salesOrderId: 'so-1', orderNumber: 'SO-1' }))

    const response = await request(app)
      .post(`/api/orders/${order.id}/cancel`)
      .set('Authorization', `Bearer ${order.accessToken}`)

    expect(response.status).toBe(409)
    expect(response.body.message).toMatch(/accepted by the shop/i)
    expect(response.body.details).toMatchObject({ code: 'ORDER_NOT_CANCELLABLE', status: 'ACCEPTED' })
    expect(cancelMock.mock.calls[0]![0]).toMatchObject({ reason: 'CUSTOMER' })

    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    expect(stored.status).toBe('ACCEPTED')
    expect(stored.acceptedAt).not.toBeNull()
  })

  it('answers with the same code + true status when the confirm webhook already landed', async () => {
    // Cross-app E2E 2026-12-10: once the CONFIRMED webhook has been applied locally, the refusal
    // came from the early status check without `details`, so clients got two different shapes
    // for the same refusal depending only on webhook timing.
    const order = await placeOrder()
    await sendEvent({ externalOrderId: order.id, status: 'CONFIRMED', eventType: 'CONFIRMED' }).expect(200)
    // The shop's side decides: only an order left unpacked for too long may go.
    cancelMock.mockRejectedValueOnce(upstream409({ status: 'CONFIRMED', salesOrderId: 'so-1', orderNumber: 'SO-1' }))

    const response = await request(app)
      .post(`/api/orders/${order.id}/cancel`)
      .set('Authorization', `Bearer ${order.accessToken}`)

    expect(response.status).toBe(409)
    expect(response.body.message).toMatch(/accepted by the shop/i)
    expect(response.body.details).toMatchObject({ code: 'ORDER_NOT_CANCELLABLE', status: 'ACCEPTED' })
  })

  it('cancels an accepted order when the shop side agrees it waited too long', async () => {
    const order = await placeOrder()
    await sendEvent({ externalOrderId: order.id, status: 'CONFIRMED', eventType: 'CONFIRMED' }).expect(200)

    const response = await request(app)
      .post(`/api/orders/${order.id}/cancel`)
      .set('Authorization', `Bearer ${order.accessToken}`)

    expect(response.status).toBe(200)
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    expect(stored.status).toBe('CANCELLED')
  })

  it('learns the SalesOrder id from the refusal when the checkout push had "failed"', async () => {
    const order = await placeOrder()
    await prisma.order.update({
      where: { id: order.id },
      data: { inventorySalesOrderId: null, inventorySyncStatus: 'FAILED' },
    })
    cancelMock.mockRejectedValueOnce(upstream409({ status: 'READY', salesOrderId: 'so-learned' }))

    const response = await request(app)
      .post(`/api/orders/${order.id}/cancel`)
      .set('Authorization', `Bearer ${order.accessToken}`)

    expect(response.status).toBe(409)
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    expect(stored.status).toBe('READY_FOR_PICKUP')
    expect(stored.inventorySalesOrderId).toBe('so-learned')
  })

  it('the retry sweep still re-sends cancellation of a legacy order marked cancelled before acknowledgment', async () => {
    const order = await placeOrder()
    await prisma.order.update({
      where: { id: order.id },
      data: { status: 'CANCELLED', inventorySyncStatus: 'FAILED' },
    })

    cancelMock.mockClear()
    await reconcileFailedInventorySyncs()

    const call = cancelMock.mock.calls.find(([input]) => input.externalOrderId === order.id)
    expect(call?.[0]).toMatchObject({ reason: 'SYNC_RETRY' })
  })
})

describe('order-event webhook retries', () => {
  it('applies an eventId once: a retried delivery is acknowledged without a second push', async () => {
    const order = await placeOrder()
    pushMock.mockClear()
    const event = { externalOrderId: order.id, status: 'CONFIRMED', eventType: 'CONFIRMED', eventId: `evt-${order.id}` }

    const first = await sendEvent(event)
    const retry = await sendEvent(event)

    expect(first.status).toBe(200)
    expect(retry.status).toBe(200)
    expect(retry.body.duplicate).toBe(true)
    expect(pushMock).toHaveBeenCalledTimes(1)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('ACCEPTED')
  })

  it('different events (and events without an id, from older senders) are each processed', async () => {
    const order = await placeOrder()
    pushMock.mockClear()

    await sendEvent({ externalOrderId: order.id, status: 'CONFIRMED', eventType: 'CONFIRMED', eventId: `a-${order.id}` }).expect(200)
    await sendEvent({ externalOrderId: order.id, status: 'READY', eventType: 'READY', eventId: `b-${order.id}` }).expect(200)
    await sendEvent({ externalOrderId: order.id, status: 'READY', eventType: 'DRIVER_UNASSIGNED' }).expect(200)

    expect(pushMock).toHaveBeenCalledTimes(3)
  })
})

describe('orders list reconciles lost webhooks', () => {
  it('shows the shop-side status for a live order whose webhook never arrived', async () => {
    const customer = await registerVerifiedCustomer()
    const fixture = { shopId: (await getFixture()).shopId, accessToken: customer.accessToken }
    const order = await placeOrder(fixture)

    statusMock.mockImplementation(async (externalOrderId: string) => ({
      salesOrderId: 's',
      orderNumber: 'SO',
      status: externalOrderId === order.id ? 'CONFIRMED' : 'PENDING',
    }))

    const response = await request(app)
      .get('/api/customer/orders')
      .set('Authorization', `Bearer ${customer.accessToken}`)

    statusMock.mockReset()
    statusMock.mockImplementation(async () => ({ salesOrderId: 's', orderNumber: 'SO', status: 'PENDING' }))

    expect(response.status).toBe(200)
    const row = response.body.items.find((item: { id: string }) => item.id === order.id)
    expect(row.status).toBe('ACCEPTED')
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('ACCEPTED')
  })

  it('caps bridge calls per request, throttles non-pending orders, and never fails the list', async () => {
    const customer = await registerVerifiedCustomer()
    const fixture = { shopId: (await getFixture()).shopId, accessToken: customer.accessToken }

    for (let index = 0; index < 7; index += 1) {
      const placed = await placeOrder(fixture)
      await prisma.order.update({ where: { id: placed.id }, data: { status: 'ACCEPTED' } })
    }

    statusMock.mockClear()
    statusMock.mockRejectedValue(createHttpError(504, 'timed out'))

    const first = await request(app)
      .get('/api/customer/orders')
      .set('Authorization', `Bearer ${customer.accessToken}`)
    expect(first.status).toBe(200)
    expect(first.body.items).toHaveLength(7)
    expect(statusMock.mock.calls.length).toBeLessThanOrEqual(5)
    expect(statusMock.mock.calls.length).toBeGreaterThan(0)

    statusMock.mockClear()
    await request(app).get('/api/customer/orders').set('Authorization', `Bearer ${customer.accessToken}`).expect(200)
    // Same orders, checked less than a minute ago — not re-polled from the list.
    expect(statusMock).not.toHaveBeenCalled()

    statusMock.mockReset()
    statusMock.mockImplementation(async () => ({ salesOrderId: 's', orderNumber: 'SO', status: 'PENDING' }))
  })
})

const AWAITING_PROPOSAL = {
  state: 'AWAITING_CUSTOMER' as const,
  proposedAt: new Date().toISOString(),
  respondedAt: null,
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  note: null,
  removedItems: [],
  reducedItems: [],
  originalTotal: 100,
  proposedTotal: 50,
  proposedAmountPayable: 90,
}

describe('partial-fulfilment answer after the shop closed the order', () => {
  function answer(order: { id: string; accessToken: string }, accepted: boolean) {
    return request(app)
      .post(`/api/orders/${order.id}/partial-response`)
      .set('Authorization', `Bearer ${order.accessToken}`)
      .send({ accepted })
  }

  it('the shop rejected first: a quiet no-op returning REJECTED, nothing sent to the shop', async () => {
    const order = await placeOrder()
    statusMock.mockResolvedValueOnce({ salesOrderId: 's', orderNumber: 'SO', status: 'REJECTED', partialFulfilment: null })
    respondMock.mockClear()

    const response = await answer(order, true)

    expect(response.status).toBe(200)
    expect(response.body.item).toMatchObject({ status: 'REJECTED', partialFulfilment: null, responseIgnored: true })
    expect(respondMock).not.toHaveBeenCalled()
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('REJECTED')
  })

  it('an older Inventory still reporting the open proposal on a cancelled order is handled the same way', async () => {
    const order = await placeOrder()
    statusMock.mockResolvedValueOnce({ salesOrderId: 's', orderNumber: 'SO', status: 'CANCELLED', partialFulfilment: AWAITING_PROPOSAL })

    const response = await answer(order, false)

    expect(response.status).toBe(200)
    expect(response.body.item).toMatchObject({ status: 'CANCELLED', partialFulfilment: null })
  })

  it('lost the race on the bridge (applied: false, order rejected): nothing applied locally either', async () => {
    const order = await placeOrder()
    statusMock.mockResolvedValueOnce({ salesOrderId: 's', orderNumber: 'SO', status: 'PENDING', partialFulfilment: AWAITING_PROPOSAL })
    respondMock.mockResolvedValueOnce({ salesOrderId: 's', orderNumber: 'SO', status: 'REJECTED', partialFulfilment: null, applied: false })

    const response = await answer(order, true)

    expect(response.status).toBe(200)
    expect(response.body.item).toMatchObject({ status: 'REJECTED', responseIgnored: true })
  })

  it('an order already closed here answers without calling the bridge at all', async () => {
    const order = await placeOrder()
    await prisma.order.update({ where: { id: order.id }, data: { status: 'REJECTED' } })
    statusMock.mockClear()

    const response = await answer(order, true)

    expect(response.status).toBe(200)
    expect(response.body.item.status).toBe('REJECTED')
    expect(statusMock).not.toHaveBeenCalled()
  })

  it('the order detail drops an open proposal once the order is no longer pending', async () => {
    const order = await placeOrder()
    statusMock.mockResolvedValueOnce({ salesOrderId: 's', orderNumber: 'SO', status: 'REJECTED', partialFulfilment: AWAITING_PROPOSAL })

    const response = await request(app)
      .get(`/api/orders/${order.id}`)
      .set('Authorization', `Bearer ${order.accessToken}`)

    expect(response.status).toBe(200)
    expect(response.body.item).toMatchObject({ status: 'REJECTED', partialFulfilment: null })
  })
})

describe('checkout requires a pinned delivery location', () => {
  it('refuses an ad-hoc address without coordinates', async () => {
    const fixture = await getFixture()
    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${fixture.accessToken}`)
      .send(orderBody(fixture.shopId, { latitude: undefined, longitude: undefined }))

    expect(response.status).toBe(400)
    expect(response.body.details.code).toBe('DELIVERY_LOCATION_REQUIRED')
  })

  it('refuses a saved address with no pin, even when the request carries coordinates', async () => {
    const customer = await registerVerifiedCustomer()
    const fixture = await getFixture()
    const address = await prisma.address.create({
      data: {
        userId: customer.userId,
        label: 'Old home',
        fullName: 'Audit Customer',
        phone: '9998887766',
        line1: '1 Unpinned Road',
        city: 'Test City',
        pincode: '400001',
      },
    })

    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.accessToken}`)
      .send(orderBody(fixture.shopId, { addressId: address.id }))

    expect(response.status).toBe(400)
    expect(response.body.details).toMatchObject({ code: 'ADDRESS_LOCATION_REQUIRED', addressId: address.id })
    expect(response.body.message).toMatch(/pin on the map/i)
  })

  it('new saved addresses must carry a pin; updates move it as a pair and cannot clear it', async () => {
    const customer = await registerVerifiedCustomer()
    const base = {
      label: 'Home',
      fullName: 'Audit Customer',
      phone: '9998887766',
      line1: '2 Pinned Road',
      city: 'Test City',
      pincode: '400001',
    }

    const unpinned = await request(app)
      .post('/api/customer/addresses')
      .set('Authorization', `Bearer ${customer.accessToken}`)
      .send(base)
    expect(unpinned.status).toBe(400)

    const pinned = await request(app)
      .post('/api/customer/addresses')
      .set('Authorization', `Bearer ${customer.accessToken}`)
      .send({ ...base, ...DROP })
    expect(pinned.status).toBe(201)
    const addressId = pinned.body.item.id as string

    const half = await request(app)
      .patch(`/api/customer/addresses/${addressId}`)
      .set('Authorization', `Bearer ${customer.accessToken}`)
      .send({ latitude: 23.04 })
    expect(half.status).toBe(400)

    const cleared = await request(app)
      .patch(`/api/customer/addresses/${addressId}`)
      .set('Authorization', `Bearer ${customer.accessToken}`)
      .send({ latitude: null, longitude: null })
    expect(cleared.status).toBe(400)
  })
})

describe('service radius can only widen the default', () => {
  // ~1 km of latitude.
  const KM = 1 / 110.574

  it('a stored radius below the default is treated as the default', async () => {
    const shop = await createApprovedShop({ latitude: DROP.latitude, longitude: DROP.longitude, serviceRadiusKm: 50 })
    await prisma.shop.update({ where: { id: shop.shopId }, data: { serviceRadiusKm: 0.5 } })
    const customer = await registerVerifiedCustomer()
    const withinDefault = (env.defaultServiceRadiusKm - 1) * KM

    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.accessToken}`)
      .send(orderBody(shop.shopId, { latitude: DROP.latitude + withinDefault }))

    expect(response.status).toBe(201)
  })

  it('a shop owner cannot set a radius below the default', async () => {
    const shop = await createApprovedShop({ serviceRadiusKm: 50 })

    const tooSmall = await request(app)
      .patch(`/api/shop-owner/shops/${shop.shopId}`)
      .set('Authorization', `Bearer ${shop.ownerAccessToken}`)
      .send({ serviceRadiusKm: env.defaultServiceRadiusKm - 1 })
    expect(tooSmall.status).toBe(400)

    const wider = await request(app)
      .patch(`/api/shop-owner/shops/${shop.shopId}`)
      .set('Authorization', `Bearer ${shop.ownerAccessToken}`)
      .send({ serviceRadiusKm: env.defaultServiceRadiusKm + 2 })
    expect(wider.status).toBe(200)
  })
})

describe('stale cart variant', () => {
  it('is reported as unavailable with its code, and checkout refuses it', async () => {
    const fixture = await getFixture()
    const staleResponse = {
      items: [
        {
          productId: 'stale-product',
          variantId: 'gone-variant',
          requestedQuantity: 1,
          quantityAccepted: 0,
          availableQuantity: 0,
          price: null,
          mrp: null,
          stockStatus: 'OUT_OF_STOCK' as const,
          status: 'NOT_FOUND' as const,
          code: 'VARIANT_UNAVAILABLE',
          reason: 'The option you picked for this item is no longer available.',
        },
      ],
      summary: { validCount: 0, invalidCount: 1 },
      shopInventory: {
        organization: { id: 'o', name: 'O', slug: 'o', currencyCode: 'INR' },
        branch: { id: 'b', name: 'B', code: null },
      },
    }
    availabilityMock.mockResolvedValueOnce(staleResponse as never).mockResolvedValueOnce(staleResponse as never)

    const validate = await request(app)
      .post('/api/public/cart/validate')
      .send({ shopId: fixture.shopId, items: [{ productId: 'stale-product', variantId: 'gone-variant', quantity: 1 }], ...DROP })
    expect(validate.status).toBe(200)
    expect(validate.body.item.invalidItems[0]).toMatchObject({ variantId: 'gone-variant', code: 'VARIANT_UNAVAILABLE' })

    const checkout = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${fixture.accessToken}`)
      .send(orderBody(fixture.shopId, { items: [{ productId: 'stale-product', variantId: 'gone-variant', quantity: 1 }] }))
    expect(checkout.status).toBe(400)
  })
})
