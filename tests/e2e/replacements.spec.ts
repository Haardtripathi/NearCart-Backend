/** "We don't have that, take this instead": the customer takes it or leaves it out, and the bill follows. */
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
import { getInventorySalesOrderStatus, respondToInventoryPartialFulfilment } from '../../src/services/inventory-client.service'
import { sendPushToCustomer } from '../../src/services/push-notification.service'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const pushMock = vi.mocked(sendPushToCustomer)
const respondMock = vi.mocked(respondToInventoryPartialFulfilment)

let setup: Promise<{ shopId: string; token: string }> | null = null
const people = () =>
  (setup ??= (async () => ({
    shopId: (await createApprovedShop({ deliveryFeeDefault: 40, serviceRadiusKm: 50 })).shopId,
    token: (await registerVerifiedCustomer()).accessToken,
  }))())

/** 4 butter and 2 bread at ₹100, and a shop that has no bread. */
async function scene({ wishes = {}, onlyBread = false, offerQuantity = 1 }: { wishes?: object; onlyBread?: boolean; offerQuantity?: number } = {}) {
  const { shopId, token } = await people()
  const auth = (call: request.Test) => call.set('Authorization', `Bearer ${token}`)
  const placed = await auth(request(app).post('/api/orders')).send({
    shopId, customerName: 'Choosing Customer', customerPhone: '9998887777', deliveryAddressLine1: 'Flat 1', city: 'Ahmedabad', pincode: '380015',
    paymentMethod: 'COD', latitude: 23.03, longitude: 72.56,
    items: [...(onlyBread ? [] : [{ productId: 'butter', quantity: 4 }]), { productId: 'bread', quantity: 2 }],
    ...wishes,
  })
  expect(placed.status).toBe(201)
  const { id, subtotal, totalAmount } = placed.body.item as { id: string; subtotal: number; totalAmount: number }
  const fee = totalAmount - subtotal
  const rest = subtotal - 200
  const proposal = {
    state: 'AWAITING_CUSTOMER', proposedAt: new Date().toISOString(), respondedAt: null, expiresAt: new Date(Date.now() + 600_000).toISOString(), note: null,
    removedItems: [{ itemId: 'so-bread', productId: 'bread', variantId: null, name: 'Bread', variantName: null, quantity: 2, lineTotal: 200, reason: null }],
    reducedItems: [],
    // Another size of the same product: the hardest case, since the product id is the same.
    replacements: [{
      itemId: 'so-bread', forName: 'Bread', productId: 'bread', variantId: 'bread-large', name: 'Bread', variantName: 'Large', size: '800 g', brand: 'Modern',
      imageUrl: 'https://img.test/bread.jpg', quantity: offerQuantity, unitPrice: 130, mrp: 140, lineTotal: 130 * offerQuantity, accepted: null as boolean | null,
    }],
    originalTotal: subtotal, proposedTotal: rest, proposedAmountPayable: rest + fee,
  }
  vi.mocked(getInventorySalesOrderStatus).mockImplementation(async () => ({ salesOrderId: 's', orderNumber: 'S', status: 'PENDING', partialFulfilment: proposal }) as never)
  const event = (eventType: string, status = 'PENDING', partialFulfilment: object = proposal) =>
    request(app).post('/api/internal/order-events').set('X-Internal-Service-Token', env.inventoryInternalToken)
      .send({ externalOrderId: id, status, eventType, partialFulfilment })
  return {
    id, fee, rest, proposal, event,
    respond: (body: object) => auth(request(app).post(`/api/orders/${id}/partial-response`)).send(body),
    stored: () => prisma.order.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { price: 'asc' } } } }),
  }
}

beforeEach(() => {
  pushMock.mockClear()
  respondMock.mockClear()
})

describe('something else instead', () => {
  it('is named in the notification', async () => {
    const { event } = await scene()
    await event('PARTIAL_PROPOSED')
    expect(pushMock.mock.calls[0]![1].body).toMatch(/ is short of Bread\. It offers Bread instead\. Tap to choose\.$/)
  })

  it('goes into the order and the bill when the customer takes it, once', async () => {
    const { id, fee, rest, proposal, event, respond, stored } = await scene({ offerQuantity: 2 })
    const answered = await respond({ accepted: true, replacementIds: ['so-bread'] })
    expect(answered.status, JSON.stringify(answered.body)).toBe(200)
    expect(respondMock).toHaveBeenCalledWith(expect.objectContaining({
      externalOrderId: id, accepted: true, replacementIds: ['so-bread'], revisedPayment: expect.objectContaining({ amountPayable: rest + 260 + fee }),
    }))

    const check = async () => {
      const order = await stored()
      expect([order.subtotal, order.totalAmount, order.items.length]).toEqual([rest + 260, rest + 260 + fee, 2])
      expect(order.items[1]).toMatchObject({
        name: 'Bread', size: '800 g', brand: 'Modern', image: 'https://img.test/bread.jpg', price: 130, mrp: 140, quantity: 2, lineTotal: 260,
        inventoryProductId: 'bread', inventoryVariantId: 'bread-large',
      })
    }
    await check()
    await event('CONFIRMED', 'CONFIRMED', { ...proposal, state: 'ACCEPTED', replacements: [{ ...proposal.replacements[0]!, accepted: true }] })
    await check()
  })

  it('is left out when the customer doesn\'t want it', async () => {
    const { fee, rest, respond, stored } = await scene()
    expect((await respond({ accepted: true })).status).toBe(200)
    expect(respondMock.mock.calls[0]![0].replacementIds).toBeUndefined()
    const order = await stored()
    expect([order.totalAmount, order.items.map((item) => item.name)]).toEqual([rest + fee, [expect.not.stringContaining('Bread')]])
  })

  it('must leave something in the order', async () => {
    const { respond, stored } = await scene({ onlyBread: true })
    const empty = await respond({ accepted: true })
    expect([empty.status, empty.body.details?.code]).toEqual([409, 'ORDER_EMPTY'])
    expect(respondMock).not.toHaveBeenCalled()
    expect((await stored()).items).toHaveLength(1)
    expect((await respond({ accepted: true, replacementIds: ['so-bread'] })).status).toBe(200)
  })
})

describe('"send the rest" customers', () => {
  const wishes = { ifMissing: 'SEND_REST' }

  it('are asked about something else, and get the rest when they don\'t answer', async () => {
    const { fee, rest, proposal, event, stored } = await scene({ wishes })
    await event('PARTIAL_PROPOSED')
    expect(respondMock).not.toHaveBeenCalled()
    expect(pushMock.mock.calls[0]![1].body).toContain('Tap to choose')

    await event('CONFIRMED', 'CONFIRMED', { ...proposal, state: 'ACCEPTED', replacements: [{ ...proposal.replacements[0]!, accepted: false }] })
    const order = await stored()
    expect([order.status, order.totalAmount, order.items.length]).toEqual(['ACCEPTED', rest + fee, 1])
    expect(pushMock.mock.calls[1]![1].body).toBe(`Not enough in the shop: Bread. As you asked, the rest is on its way. You pay ₹${rest + fee}.`)
  })
})
