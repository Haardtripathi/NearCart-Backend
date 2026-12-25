/**
 * 2026-12-10 cross-app gaps, NearCart side:
 *  - a DRIVER_ASSIGNED event is only an offer: no "X has been assigned" push, and the order detail
 *    says the offer is unanswered (`driverAcceptedAt: null`) until DRIVER_ACCEPTED lands — or the
 *    bridge poll reports the accept when that webhook was lost;
 *  - the shop's rejection reason rides the REJECTED event onto the customer's order detail.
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
import { getInventorySalesOrderStatus } from '../../src/services/inventory-client.service'
import { sendPushToCustomer } from '../../src/services/push-notification.service'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const RAVI = { fullName: 'Ravi Kumar', phone: '9876500001', vehicleType: 'BIKE' }
const SUNIL = { fullName: 'Sunil Shah', phone: '9876500002', vehicleType: 'SCOOTER' }

async function placeOrder() {
  const shop = await createApprovedShop({ deliveryFeeDefault: 40, serviceRadiusKm: 50 })
  const customer = await registerVerifiedCustomer()
  const response = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customer.accessToken}`)
    .send({
      shopId: shop.shopId,
      customerName: 'Acceptance Customer',
      customerPhone: '9998887766',
      deliveryAddressLine1: '1 Driver Street',
      city: 'Test City',
      pincode: '400001',
      paymentMethod: 'COD',
      latitude: 23.03,
      longitude: 72.56,
      items: [{ productId: `da-${Math.random().toString(36).slice(2, 8)}`, quantity: 1 }],
    })
  expect(response.status).toBe(201)
  return { orderId: response.body.item.id as string, token: customer.accessToken as string }
}

function sendEvent(body: Record<string, unknown>) {
  return request(app)
    .post('/api/internal/order-events')
    .set('x-internal-service-token', env.inventoryInternalToken)
    .send(body)
}

async function detail(orderId: string, token: string) {
  const response = await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${token}`)
  expect(response.status).toBe(200)
  return response.body.item as Record<string, unknown>
}

describe('driver acceptance over the order-event webhook', () => {
  it('an offer is not announced; the accept is, and only for the current driver', async () => {
    const { orderId, token } = await placeOrder()
    const shopName = (await detail(orderId, token)).shopName as string
    expect(shopName).toBeTruthy()
    // The poll must not interfere: report "no signal" for driver fields.
    vi.mocked(getInventorySalesOrderStatus).mockResolvedValue({
      salesOrderId: 'so',
      orderNumber: 'SO-1',
      status: 'READY',
    } as never)

    await sendEvent({ externalOrderId: orderId, status: 'CONFIRMED', eventType: 'CONFIRMED' }).expect(200)
    vi.mocked(sendPushToCustomer).mockClear()

    await sendEvent({ externalOrderId: orderId, status: 'READY', eventType: 'DRIVER_ASSIGNED', assignedDriver: RAVI }).expect(200)
    expect(vi.mocked(sendPushToCustomer)).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ data: expect.objectContaining({ eventType: 'DRIVER_ASSIGNED' }) }),
    )
    let item = await detail(orderId, token)
    expect(item.driverName).toBe('Ravi Kumar')
    expect(item.driverAcceptedAt).toBeNull()

    await sendEvent({
      externalOrderId: orderId,
      status: 'READY',
      eventType: 'DRIVER_ACCEPTED',
      assignedDriver: RAVI,
      driverAcceptedAt: new Date().toISOString(),
    }).expect(200)
    expect(vi.mocked(sendPushToCustomer)).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: `Ravi Kumar is going to ${shopName} to collect your order.`,
        data: expect.objectContaining({ eventType: 'DRIVER_ACCEPTED' }),
      }),
    )
    item = await detail(orderId, token)
    expect(item.driverAcceptedAt).not.toBeNull()

    // Ravi drops it; Sunil is offered it — Ravi's accept must not count for Sunil.
    await sendEvent({ externalOrderId: orderId, status: 'READY', eventType: 'DRIVER_UNASSIGNED' }).expect(200)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await sendEvent({ externalOrderId: orderId, status: 'READY', eventType: 'DRIVER_ASSIGNED', assignedDriver: SUNIL }).expect(200)
    item = await detail(orderId, token)
    expect(item.driverName).toBe('Sunil Shah')
    expect(item.driverAcceptedAt).toBeNull()
  })

  it('a lost DRIVER_ACCEPTED is recovered from the bridge poll', async () => {
    const { orderId, token } = await placeOrder()
    vi.mocked(getInventorySalesOrderStatus).mockResolvedValue({
      salesOrderId: 'so',
      orderNumber: 'SO-1',
      status: 'READY',
      assignedDriver: RAVI,
      driverAssignedAt: new Date().toISOString(),
      driverAcceptedAt: null,
    } as never)

    let item = await detail(orderId, token)
    expect(item.status).toBe('READY_FOR_PICKUP')
    expect(item.driverName).toBe('Ravi Kumar')
    expect(item.driverAcceptedAt).toBeNull()

    vi.mocked(getInventorySalesOrderStatus).mockResolvedValue({
      salesOrderId: 'so',
      orderNumber: 'SO-1',
      status: 'READY',
      assignedDriver: RAVI,
      driverAssignedAt: new Date().toISOString(),
      driverAcceptedAt: new Date().toISOString(),
    } as never)
    item = await detail(orderId, token)
    expect(item.driverAcceptedAt).not.toBeNull()
  })
})

describe('rejection reason', () => {
  it('rides the REJECTED event onto the order detail and into the push', async () => {
    const { orderId, token } = await placeOrder()
    vi.mocked(sendPushToCustomer).mockClear()

    await sendEvent({
      externalOrderId: orderId,
      status: 'REJECTED',
      eventType: 'REJECTED',
      rejectionReason: 'Out of fresh milk today',
    }).expect(200)

    expect(vi.mocked(sendPushToCustomer)).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        title: 'Order declined',
        body: expect.stringMatching(/^Test Shop .+ couldn't take your order: Out of fresh milk today$/),
      }),
    )
    const item = await detail(orderId, token)
    expect(item.status).toBe('REJECTED')
    expect(item.rejectionReason).toBe('Out of fresh milk today')
  })

  it('is recovered from the poll when the REJECTED event was lost; an auto-cancel has none', async () => {
    const polled = await placeOrder()
    vi.mocked(getInventorySalesOrderStatus).mockResolvedValueOnce({
      salesOrderId: 'so',
      orderNumber: 'SO-1',
      status: 'REJECTED',
      rejectionReason: 'Shop closing early',
    } as never)
    const item = await detail(polled.orderId, polled.token)
    expect(item.status).toBe('REJECTED')
    expect(item.rejectionReason).toBe('Shop closing early')

    const auto = await placeOrder()
    await sendEvent({ externalOrderId: auto.orderId, status: 'REJECTED', eventType: 'AUTO_CANCELLED' }).expect(200)
    expect((await detail(auto.orderId, auto.token)).rejectionReason).toBeNull()
  })
})

describe("an order the driver couldn't deliver", () => {
  it.each(['webhook', 'poll'])('is cancelled with nothing due and the reason shown (%s)', async (route) => {
    const { orderId, token } = await placeOrder()
    const returned = { status: 'RETURNED', rejectionReason: 'Customer not reachable' }
    vi.mocked(getInventorySalesOrderStatus).mockResolvedValue({
      salesOrderId: 'so',
      orderNumber: 'SO-1',
      ...(route === 'poll' ? returned : { status: 'OUT_FOR_DELIVERY' }),
    } as never)
    vi.mocked(sendPushToCustomer).mockClear()

    if (route === 'webhook') {
      await sendEvent({ externalOrderId: orderId, eventType: 'DELIVERY_FAILED', ...returned }).expect(200)
      expect(vi.mocked(sendPushToCustomer)).toHaveBeenCalledTimes(1)
      expect(vi.mocked(sendPushToCustomer)).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          title: "Your order couldn't be delivered",
          body: expect.stringContaining('Customer not reachable'),
        }),
      )
    }

    const item = await detail(orderId, token)
    expect(item).toMatchObject({ status: 'CANCELLED', paymentStatus: 'PENDING', rejectionReason: 'Customer not reachable' })
    expect(item.deliveredAt ?? null).toBeNull()
  })
})

describe('what the driver reports from the road', () => {
  const lastPush = () => vi.mocked(sendPushToCustomer).mock.calls.at(-1)?.[1] as { title: string; body: string }

  it('rings at the door with the cash to keep ready, says how late, and frees the customer when the shop was closed', async () => {
    const { orderId, token } = await placeOrder()
    const road = {
      atDoorSince: new Date().toISOString(), delay: null, late: false, shopClosed: false,
      payByUpi: { upiId: 'ravi@okaxis', payeeName: 'Ravi Kumar', amount: 140 },
    }
    vi.mocked(getInventorySalesOrderStatus).mockResolvedValue({ salesOrderId: 'so', orderNumber: 'SO-1', status: 'OUT_FOR_DELIVERY', assignedDriver: RAVI, road } as never)
    const shopName = (await detail(orderId, token)).shopName as string
    expect((await detail(orderId, token)).road).toEqual(road)

    const event = (eventType: string, extra: object, status = 'OUT_FOR_DELIVERY') => sendEvent({ externalOrderId: orderId, status, eventType, ...extra }).expect(200)
    await event('DRIVER_DELAYED', { road: { driverName: 'Ravi Kumar', minutes: 20, reason: 'RAIN' } })
    expect(lastPush()).toMatchObject({ title: 'Your order is running late', body: 'About 20 minutes later because of rain. Ravi Kumar is still bringing it.' })
    await event('DRIVER_DELAYED', { road: { driverName: shopName, minutes: 20, reason: 'PACKING' } })
    expect(lastPush()).toMatchObject({ title: 'The shop needs a little longer', body: `${shopName} is busy and needs about 20 more minutes to pack your order.` })
    await event('DRIVER_AT_DOOR', { road: { driverName: 'Ravi Kumar', amountToCollect: 140 } })
    expect(lastPush()).toMatchObject({ title: 'Ravi Kumar is at your door', body: `Please keep ₹140 ready and take your order from ${shopName}.` })
    await event('DRIVER_AT_DOOR', { road: { driverName: 'Ravi Kumar', amountToCollect: 0 } })
    expect(lastPush().body).toBe(`Please come and take your order from ${shopName}.`)
  })

  it('a closed shop takes the driver off the order and offers a free cancel', async () => {
    const { orderId, token } = await placeOrder()
    vi.mocked(getInventorySalesOrderStatus).mockResolvedValue({
      salesOrderId: 'so', orderNumber: 'SO-1', status: 'READY', assignedDriver: null, noDriverCancelAt: new Date(Date.now() - 60_000).toISOString(),
      road: { atDoorSince: null, delay: null, late: false, shopClosed: true, payByUpi: null },
    } as never)
    await sendEvent({ externalOrderId: orderId, status: 'READY', eventType: 'DRIVER_ASSIGNED', assignedDriver: RAVI }).expect(200)
    await sendEvent({ externalOrderId: orderId, status: 'READY', eventType: 'PICKUP_FAILED' }).expect(200)
    expect(lastPush().title).toMatch(/ was closed$/)
    expect(await detail(orderId, token)).toMatchObject({ driverName: null, isCancellable: true, cancelReason: 'NO_DRIVER', road: { shopClosed: true } })
  })
})
