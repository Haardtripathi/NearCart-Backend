/** The shop finds something missing after it accepted: items and bill follow, the customer hears and may cancel. */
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
import { cancelSalesOrderInInventory, getInventorySalesOrderStatus } from '../../src/services/inventory-client.service'
import { sendPushToCustomer } from '../../src/services/push-notification.service'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const pushMock = vi.mocked(sendPushToCustomer)
let setup: Promise<{ shopId: string; token: string }> | null = null
const people = () =>
  (setup ??= (async () => ({
    shopId: (await createApprovedShop({ deliveryFeeDefault: 40, serviceRadiusKm: 50 })).shopId,
    token: (await registerVerifiedCustomer()).accessToken,
  }))())

/** 2 × rice 1 kg, 1 × rice 5 kg (the same product), 4 × butter, ₹100 each. */
async function scene() {
  const { shopId, token } = await people()
  const auth = (call: request.Test) => call.set('Authorization', `Bearer ${token}`)
  const placed = await auth(request(app).post('/api/orders')).send({
    shopId, customerName: 'Missing Customer', customerPhone: '9998887766', deliveryAddressLine1: 'Flat 2', city: 'Ahmedabad', pincode: '380015',
    paymentMethod: 'COD', latitude: 23.03, longitude: 72.56,
    items: [{ productId: 'rice', variantId: 'rice-1kg', quantity: 2 }, { productId: 'rice', variantId: 'rice-5kg', quantity: 1 }, { productId: 'butter', variantId: 'butter-v', quantity: 4 }],
  })
  expect(placed.status).toBe(201)
  const { id, subtotal, totalAmount } = placed.body.item as { id: string; subtotal: number; totalAmount: number }
  const fee = totalAmount - subtotal
  const takenOff = {
    at: new Date().toISOString(), originalTotal: 700, total: 300, amountPayable: 300 + fee, customerMayCancel: true,
    items: [
      { itemId: 'a', productId: 'rice', variantId: 'rice-1kg', name: 'Rice', variantName: '1 kg', fromQuantity: 2, toQuantity: 0 },
      { itemId: 'b', productId: 'butter', variantId: 'butter-v', name: 'Butter', variantName: null, fromQuantity: 4, toQuantity: 2 },
    ],
  }
  const shopSays = (body: object) =>
    vi.mocked(getInventorySalesOrderStatus).mockImplementation(async () => ({ salesOrderId: 's', orderNumber: 'S', status: 'CONFIRMED', ...body }) as never)
  shopSays({ takenOff })
  return {
    id, fee, takenOff, shopSays,
    event: (body: object = {}) =>
      request(app).post('/api/internal/order-events').set('X-Internal-Service-Token', env.inventoryInternalToken)
        .send({ externalOrderId: id, status: 'CONFIRMED', eventType: 'ITEMS_TAKEN_OFF', takenOff, takenOffNow: ['Rice', 'Butter'], ...body }),
    open: async () => (await auth(request(app).get(`/api/orders/${id}`))).body.item,
    cancel: () => auth(request(app).post(`/api/orders/${id}/cancel`)).send({}),
    stored: async () => {
      const order = await prisma.order.findUniqueOrThrow({ where: { id }, include: { items: true } })
      return { total: order.totalAmount, items: order.items.map((item) => `${item.inventoryVariantId}×${item.quantity}`).sort() }
    },
  }
}

beforeEach(() => pushMock.mockClear())

describe('something is missing after the shop accepted', () => {
  it('the order gets smaller, the message says what and how much, and the other size stays', async () => {
    const { event, stored, open, fee } = await scene()
    expect((await event()).status).toBe(200)
    const smaller = { total: 300 + fee, items: ['butter-v×2', 'rice-5kg×1'] }
    expect(await stored()).toEqual(smaller)
    const { title, body } = pushMock.mock.calls.at(-1)![1]
    expect(title).toMatch(/ is missing something$/)
    expect(body).toBe(`While packing, the shop found it doesn't have enough: Rice and Butter. You pay ₹${300 + fee} now. You can cancel if you don't want the rest.`)

    // Opening it (and opening it again) changes nothing more.
    await open()
    const seen = await open()
    expect(await stored()).toEqual(smaller)
    expect(seen).toMatchObject({ isCancellable: true, cancelReason: 'ITEMS_MISSING', takenOff: { originalTotal: 700, amountPayable: 300 + fee } })
  })

  it('also when the message from the shop got lost', async () => {
    const { open, stored, fee } = await scene()
    expect((await open()).totalAmount).toBe(300 + fee)
    expect((await stored()).items).toEqual(['butter-v×2', 'rice-5kg×1'])
  })

  it('may be cancelled, but not when "send the rest" was chosen', async () => {
    const { open, cancel, id, shopSays, takenOff } = await scene()
    shopSays({ takenOff: { ...takenOff, customerMayCancel: false } })
    expect(await open()).toMatchObject({ isCancellable: false })
    shopSays({ takenOff })
    expect((await open()).isCancellable).toBe(true)
    vi.mocked(cancelSalesOrderInInventory).mockResolvedValueOnce({ salesOrderId: 's', orderNumber: 'S', status: 'CANCELLED', cancelledAt: new Date().toISOString() } as never)
    expect((await cancel()).status).toBe(200)
    expect((await prisma.order.findUniqueOrThrow({ where: { id } })).status).toBe('CANCELLED')
  })

  it('a smaller order agreed before accepting keeps the other size too', async () => {
    const { shopSays, open, stored, fee } = await scene()
    shopSays({
      partialFulfilment: {
        state: 'ACCEPTED', proposedAt: 'x', respondedAt: 'x', expiresAt: 'x', note: null, reducedItems: [], replacements: [],
        removedItems: [{ itemId: 'a', productId: 'rice', variantId: 'rice-1kg', name: 'Rice', variantName: '1 kg', quantity: 2, lineTotal: 200, reason: null }],
        originalTotal: 700, proposedTotal: 500, proposedAmountPayable: 500 + fee,
      },
    })
    for (let pass = 0; pass < 3; pass += 1) await open()
    expect(await stored()).toEqual({ total: 500 + fee, items: ['butter-v×4', 'rice-5kg×1'] })
  })
})
