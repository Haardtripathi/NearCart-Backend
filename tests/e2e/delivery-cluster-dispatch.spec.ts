import { describe, expect, it, vi } from 'vitest'

import { createInventoryClientMock } from '../helpers/inventory-mock-factory'

vi.mock('../../src/services/inventory-client.service', () => createInventoryClientMock())

import request from 'supertest'

import app from '../../src/app'
import { pushSalesOrderToInventory } from '../../src/services/inventory-client.service'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const DROP_LATITUDE = 23.0225
const DROP_LONGITUDE = 72.5714

function kmNorth(km: number): number {
  return km / 111.32
}

async function createShopKmNorth(kmFromDrop: number, options: Record<string, unknown> = {}) {
  return createApprovedShop({
    latitude: DROP_LATITUDE + kmNorth(kmFromDrop),
    longitude: DROP_LONGITUDE,
    serviceRadiusKm: 50,
    deliveryFeeDefault: 35,
    ...options,
  })
}

function quote(shopIds: string[], latitude = DROP_LATITUDE, longitude = DROP_LONGITUDE) {
  return request(app).post('/api/public/delivery-quote').send({ shopIds, lat: latitude, lng: longitude })
}

describe('priced trip identity at checkout', () => {
  it.each([true, false])('keeps separately priced trips separate in dispatch (client group: %s)', async (clientGroup) => {
    vi.mocked(pushSalesOrderToInventory).mockClear()
    const shops = []
    for (const km of [2, 2.15, -2, -2.15, 0]) shops.push(await createShopKmNorth(km))
    const customer = await registerVerifiedCustomer()
    const basketShopIds = shops.map((shop) => shop.shopId)
    const quoted = await quote(basketShopIds)
    expect(quoted.status).toBe(200)
    expect(quoted.body.item.clusters).toHaveLength(3)
    const orders = []
    for (const shopId of basketShopIds) {
      const response = await request(app).post('/api/orders')
        .set('Authorization', `Bearer ${customer.accessToken}`)
        .send({
          shopId, basketShopIds: [...basketShopIds].reverse(),
          ...(clientGroup ? { checkoutGroupId: 'split-trip-checkout' } : {}),
          customerName: 'Split Trip Customer', customerPhone: '9998887777',
          deliveryAddressLine1: '12 Cluster Lane', city: 'Ahmedabad', pincode: '380009',
          latitude: DROP_LATITUDE, longitude: DROP_LONGITUDE, paymentMethod: 'COD',
          items: [{ productId: 'split-cluster-product', quantity: 1 }],
        })
      expect(response.status).toBe(201)
      orders.push(response.body.item)
    }
    expect(orders[0].checkoutGroupId).toBeTruthy()
    expect(orders[0].checkoutGroupId).toBe(orders[1].checkoutGroupId)
    expect(orders[2].checkoutGroupId).toBeTruthy()
    expect(orders[2].checkoutGroupId).toBe(orders[3].checkoutGroupId)
    expect(orders[0].checkoutGroupId).not.toBe(orders[2].checkoutGroupId)
    expect(orders[4].checkoutGroupId).toBeNull()
    expect(orders[4].combinedDelivery).toBe(false)
    const pushes = vi.mocked(pushSalesOrderToInventory).mock.calls.map(([payload]) => payload)
    expect(pushes).toHaveLength(5)
    pushes.forEach((payload, index) => {
      expect(payload.delivery?.checkoutGroupId).toBe(orders[index].checkoutGroupId)
      expect(payload.payment.deliveryFee).toBe(orders[index].deliveryFee)
    })
    expect(orders.reduce((sum, order) => sum + order.deliveryFee, 0)).toBe(quoted.body.item.total)
  })

})
