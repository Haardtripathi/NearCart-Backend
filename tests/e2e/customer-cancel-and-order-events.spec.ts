/**
 * Customer cancel + reverse-webhook edge cases on the bridge contract.
 *
 *  - A checkout push that FAILED from this side's point of view can still have created the
 *    SalesOrder (client timeout while Inventory was mid-write). Cancelling such an order must
 *    still cancel it on the shop's side, by externalOrderId — it used to be skipped entirely.
 *  - A 409 from the shop's side (already rejected / auto-cancelled) is the customer's real
 *    answer, not something to paper over with CANCELLED.
 *  - DRIVER_UNASSIGNED that also advances the status must still clear the driver.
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
  getInventorySalesOrderStatus,
  pushSalesOrderToInventory,
} from '../../src/services/inventory-client.service'
import { reconcileFailedInventorySyncs } from '../../src/services/orders.service'
import { createHttpError } from '../../src/utils/httpError'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const pushMock = vi.mocked(pushSalesOrderToInventory)
const cancelMock = vi.mocked(cancelSalesOrderInInventory)
const statusMock = vi.mocked(getInventorySalesOrderStatus)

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

async function placeOrder(): Promise<{ id: string; accessToken: string }> {
  const fixture = await getFixture()
  const suffix = Math.random().toString(36).slice(2, 8)

  const response = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${fixture.accessToken}`)
    .send({
      shopId: fixture.shopId,
      customerName: 'Cancel Edge Customer',
      customerPhone: '9998887766',
      deliveryAddressLine1: '1 Cancel Street',
      city: 'Test City',
      pincode: '400001',
      paymentMethod: 'COD',
      latitude: 23.03,
      longitude: 72.56,
      items: [{ productId: `ce-${suffix}`, quantity: 1 }],
    })

  expect(response.status).toBe(201)
  return { id: response.body.item.id, accessToken: fixture.accessToken }
}

function cancel(order: { id: string; accessToken: string }) {
  return request(app)
    .post(`/api/orders/${order.id}/cancel`)
    .set('Authorization', `Bearer ${order.accessToken}`)
}

describe('POST /orders/:orderId/cancel — bridge edge cases', () => {
  it('still cancels on the shop side when the checkout push had FAILED (it may have landed anyway)', async () => {
    pushMock.mockRejectedValueOnce(createHttpError(504, 'Inventory service request timed out'))
    const order = await placeOrder()

    const placed = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    expect(placed.inventorySyncStatus).toBe('FAILED')
    expect(placed.inventorySalesOrderId).toBeNull()

    cancelMock.mockClear()
    const response = await cancel(order)

    expect(response.status).toBe(200)
    expect(response.body.item.status).toBe('CANCELLED')
    expect(cancelMock).toHaveBeenCalledTimes(1)
    expect(cancelMock.mock.calls[0]![0]).toMatchObject({ externalOrderId: order.id })

    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    expect(stored.inventorySyncStatus).toBe('SYNCED')
  })

  it('treats a 404 for a never-landed push as nothing to cancel, and the sweep leaves it alone', async () => {
    pushMock.mockRejectedValueOnce(createHttpError(502, 'Inventory service is unavailable'))
    const order = await placeOrder()

    cancelMock.mockRejectedValueOnce(createHttpError(404, 'No sales order found for this externalOrderId'))
    const response = await cancel(order)

    expect(response.status).toBe(200)
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    expect(stored.status).toBe('CANCELLED')
    expect(stored.inventorySyncStatus).toBe('NOT_APPLICABLE')
  })

  it('the retry sweep re-cancels a FAILED, never-synced cancelled order by externalOrderId', async () => {
    pushMock.mockRejectedValueOnce(createHttpError(504, 'timed out'))
    const order = await placeOrder()

    // The customer's cancel reaches nobody (bridge down) -> FAILED, to be retried.
    cancelMock.mockRejectedValueOnce(createHttpError(502, 'Inventory service is unavailable'))
    const response = await cancel(order)
    expect(response.status).toBe(200)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).inventorySyncStatus).toBe('FAILED')

    cancelMock.mockClear()
    await reconcileFailedInventorySyncs()

    expect(cancelMock.mock.calls.some(([input]) => input.externalOrderId === order.id)).toBe(true)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).inventorySyncStatus).toBe('SYNCED')
  })

  it("surfaces the shop's real outcome on a 409 instead of overwriting it with CANCELLED", async () => {
    const order = await placeOrder()

    // Poll before the cancel still says PENDING; the shop rejects in between; the post-409
    // re-poll sees it.
    statusMock
      .mockResolvedValueOnce({ salesOrderId: 's', orderNumber: 'SO', status: 'PENDING' } as never)
      .mockResolvedValueOnce({ salesOrderId: 's', orderNumber: 'SO', status: 'REJECTED' } as never)
    cancelMock.mockRejectedValueOnce(createHttpError(409, 'Order is already closed'))

    const response = await cancel(order)

    expect(response.status).toBe(409)
    expect(response.body.message).toMatch(/rejected/i)
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    expect(stored.status).toBe('REJECTED')
  })
})

describe('POST /orders — the shop system refuses the push outright', () => {
  it('cancels the order and tells the customer at checkout instead of leaving it pending forever', async () => {
    const fixture = await getFixture()
    pushMock.mockRejectedValueOnce(createHttpError(400, 'This branch is not currently accepting orders'))

    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${fixture.accessToken}`)
      .send({
        shopId: fixture.shopId,
        customerName: 'Refused Customer',
        customerPhone: '9998887766',
        deliveryAddressLine1: '1 Cancel Street',
        city: 'Test City',
        pincode: '400001',
        paymentMethod: 'COD',
        latitude: 23.03,
        longitude: 72.56,
        items: [{ productId: `refused-${Math.random().toString(36).slice(2, 8)}`, quantity: 1 }],
      })

    expect(response.status).toBe(409)
    expect(response.body.message).toMatch(/couldn't accept this order/i)

    const orderId = response.body.details?.orderId ?? response.body.orderId
    const stored = orderId
      ? await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
      : await prisma.order.findFirstOrThrow({ where: { customerName: 'Refused Customer' }, orderBy: { placedAt: 'desc' } })
    expect(stored.status).toBe('CANCELLED')
    expect(stored.inventorySyncStatus).toBe('NOT_APPLICABLE')

    // Nothing left for the retry sweep to keep hammering the bridge with.
    pushMock.mockClear()
    await reconcileFailedInventorySyncs()
    expect(pushMock.mock.calls.some(([input]) => input.externalOrderId === stored.id)).toBe(false)
  })
})

describe('POST /internal/order-events — driver unassignment', () => {
  it('clears the driver even when the unassign event also advances the status', async () => {
    const order = await placeOrder()
    await prisma.order.update({
      where: { id: order.id },
      data: {
        status: 'ACCEPTED',
        driverName: 'Declining Driver',
        driverPhone: '9000000001',
        driverVehicleType: 'BIKE',
        driverAssignedAt: new Date(),
      },
    })

    // The READY webhook was dropped, so READY first arrives on the unassign itself.
    const response = await request(app)
      .post('/api/internal/order-events')
      .set('x-internal-service-token', env.inventoryInternalToken)
      .send({ externalOrderId: order.id, status: 'READY', eventType: 'DRIVER_UNASSIGNED' })

    expect(response.status).toBe(200)
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    expect(stored.status).toBe('READY_FOR_PICKUP')
    expect(stored.driverName).toBeNull()
    expect(stored.driverPhone).toBeNull()
    expect(stored.driverAssignedAt).toBeNull()
  })
})
