/** Ordering for a chosen hour, also from a shop that is closed right now. */
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { createInventoryClientMock } from '../helpers/inventory-mock-factory'

vi.mock('../../src/services/inventory-client.service', () => createInventoryClientMock())
vi.mock('../../src/services/push-notification.service', () => ({
  sendPushToCustomer: vi.fn(async () => undefined),
  sendPushToTokens: vi.fn(async () => undefined),
}))

import request from 'supertest'

import app from '../../src/app'
import env from '../../src/config/env'
import { listInventoryNotices, pushSalesOrderToInventory } from '../../src/services/inventory-client.service'
import { sendPushToCustomer } from '../../src/services/push-notification.service'
import { forgetNotices } from '../../src/services/service-notices.service'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const HERE = { latitude: 23.03, longitude: 72.56 }
let shopId: string
let slug: string
let token: string

beforeAll(async () => {
  const shop = await createApprovedShop({ serviceRadiusKm: 50, ...HERE })
  shopId = shop.shopId
  slug = shop.shopSlug
  await request(app).patch(`/api/shop-owner/shops/${shopId}/today-status`).set('Authorization', `Bearer ${shop.ownerAccessToken}`).send({ isOpen: false }).expect(200)
  token = (await registerVerifiedCustomer()).accessToken
})

const items = [{ productId: 'later-a', quantity: 2 }]
const validate = (extra: object = {}) => request(app).post('/api/public/cart/validate').send({ shopId, items, ...HERE, ...extra })
const order = (extra: object = {}) => request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send({
  shopId, items, customerName: 'Later Customer', customerPhone: '9998887777', deliveryAddressLine1: 'Flat 9', city: 'Ahmedabad', pincode: '380015',
  paymentMethod: 'COD', ...HERE, ...extra,
})
const slots = async () => (await validate({ forLater: true })).body.item.deliverySlots as Array<{ from: string; until: string }>

describe('order for later', () => {
  it('offers the hours of a closed shop, and still refuses it for now', async () => {
    const now = await validate()
    expect(now.body.details.code).toBe('SHOP_NOT_OPEN_TODAY')
    const list = await slots()
    expect(list.length).toBeGreaterThan(10)
    const { body } = await request(app).get(`/api/public/shops/${slug}`)
    expect((body.item ?? body.shop ?? body).laterFrom).toBe(list[0]!.from)
    expect((await validate({ deliverFrom: list[0]!.from })).status).toBe(200)
    expect((await order()).body.details.code).toBe('SHOP_NOT_OPEN_TODAY')
  })

  it('takes the order and tells the shop when it is for', async () => {
    const [slot] = await slots()
    const placed = await order({ deliverFrom: slot!.from })
    expect(placed.status, JSON.stringify(placed.body)).toBe(201)
    expect(placed.body.item).toMatchObject({ deliverFrom: slot!.from, deliverUntil: slot!.until })
    const { delivery } = vi.mocked(pushSalesOrderToInventory).mock.lastCall![0] as unknown as { delivery: Record<string, string> }
    expect(delivery).toMatchObject({ deliverFrom: slot!.from, deliverUntil: slot!.until })
    expect(Date.parse(delivery.shopAnswersAt!)).toBeGreaterThan(Date.now())

    const { body } = await request(app).get('/api/customer/orders').set('Authorization', `Bearer ${token}`)
    expect(body.items[0]).toMatchObject({ id: placed.body.item.id, deliverFrom: slot!.from })

    for (const [eventType, status] of [['CONFIRMED', 'CONFIRMED'], ['READY', 'READY']]) {
      await request(app).post('/api/internal/order-events').set('x-internal-service-token', env.inventoryInternalToken!)
        .send({ externalOrderId: placed.body.item.id, status, eventType }).expect(200)
    }
    const texts = vi.mocked(sendPushToCustomer).mock.calls.map(([, message]) => message.body)
    expect(texts).toEqual([expect.stringMatching(/said yes\. It comes (tomorrow|\w{3} \d+ \w{3}), /), expect.stringMatching(/is packed\. It comes /)])
  })

  it('refuses an hour that is not on offer, with the ones that are', async () => {
    const gone = await order({ deliverFrom: new Date(Date.now() + 10 * 60_000).toISOString() })
    expect(gone.status).toBe(409)
    expect(gone.body.details.code).toBe('DELIVERY_TIME_GONE')
    expect(gone.body.details.data.deliverySlots.length).toBeGreaterThan(10)
  })

  it('goes through while new orders are paused, for a time after the pause', async () => {
    const [slot] = await slots()
    const pause = (endsAt: Date) => {
      forgetNotices()
      vi.mocked(listInventoryNotices).mockResolvedValue([{ id: 'n', title: 'Heavy rain', message: '', pausesOrders: true, endsAt: endsAt.toISOString(), ...HERE, radiusKm: 3 }])
    }
    pause(new Date(Date.parse(slot!.from) + 1000))
    expect((await order({ deliverFrom: slot!.from })).body.details.code).toBe('ORDERS_PAUSED')
    pause(new Date(Date.parse(slot!.from) - 1000))
    expect((await order({ deliverFrom: slot!.from })).status).toBe(201)
  })
})
