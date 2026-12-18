/**
 * Prices worked out by hand from the owner's rules (₹20 + ₹8/km; Saver 20% off, at least ₹5 off,
 * never below ₹10), checked on the cart preview AND on the order the customer is charged.
 */
import { describe, expect, it, vi } from 'vitest'

import { createInventoryClientMock } from '../helpers/inventory-mock-factory'

vi.mock('../../src/services/inventory-client.service', () => createInventoryClientMock())

import request from 'supertest'

import app from '../../src/app'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const DROP = { latitude: 23.0225, longitude: 72.5714 }
// One degree of latitude on the 6371 km sphere the app measures with.
const KM_PER_DEGREE = 111.195
const items = [{ productId: 'price-reference-product', quantity: 1 }]

function shopAt(km: number) {
  return createApprovedShop({
    latitude: DROP.latitude + km / KM_PER_DEGREE,
    longitude: DROP.longitude,
    deliveryFeeDefault: 99,
    serviceRadiusKm: 10,
  })
}

function validate(shopId: string, deliverySpeed?: 'SAVER') {
  return request(app).post('/api/public/cart/validate').send({ shopId, items, ...DROP, deliverySpeed })
}

async function placeOrder(shopId: string, deliverySpeed?: 'SAVER') {
  const customer = await registerVerifiedCustomer()
  return request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customer.accessToken}`)
    .send({
      shopId,
      items,
      ...DROP,
      deliverySpeed,
      customerName: 'Price Customer',
      customerPhone: '9998887777',
      deliveryAddressLine1: '12 Price Lane',
      city: 'Ahmedabad',
      pincode: '380009',
      paymentMethod: 'COD',
    })
}

describe('delivery prices worked out by hand', () => {
  it.each([
    { km: 0.1, standard: 21, saver: 16 }, // 20.8; 20% is ₹4, so the ₹5 minimum applies
    { km: 1, standard: 28, saver: 22 }, // 20% of 28 = 5.6 -> ₹6
    { km: 2, standard: 36, saver: 29 }, // 7.2 -> ₹7
    { km: 3, standard: 44, saver: 35 }, // 8.8 -> ₹9
  ])('$km km: ₹$standard standard, ₹$saver Saver — same on the cart and the order', async ({ km, standard, saver }) => {
    const { shopId } = await shopAt(km)
    for (const [speed, fee] of [[undefined, standard], ['SAVER', saver]] as const) {
      const cart = await validate(shopId, speed)
      expect(cart.status).toBe(200)
      const { summary } = cart.body.item
      expect(summary.deliveryFee).toBe(fee)
      expect(summary.saverDiscount).toBe(standard - saver)
      expect(summary.totalAmount).toBe(summary.subtotal + fee)

      const order = await placeOrder(shopId, speed)
      expect(order.status).toBe(201)
      expect(order.body.item.deliveryFee).toBe(fee)
      expect(order.body.item.totalAmount).toBe(order.body.item.subtotal + fee)
    }
  })

  it('delivers right up to the edge of the radius and refuses just past it', async () => {
    const inside = await shopAt(9.99)
    const outside = await shopAt(10.01)
    expect((await validate(inside.shopId)).status).toBe(200)
    expect((await validate(outside.shopId)).status).toBe(400)
    expect((await placeOrder(outside.shopId)).status).toBe(400)
  })
})
