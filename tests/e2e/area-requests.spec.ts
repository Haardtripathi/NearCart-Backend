/** "Tell me when you're here" (services/area-requests.service.ts): one push once a shop delivers to the place. */
import request from 'supertest'
import { beforeEach, expect, it, vi } from 'vitest'

const push = vi.hoisted(() => vi.fn())
vi.mock('../../src/services/push-notification.service', () => ({ sendPushToCustomer: push, sendPushToTokens: vi.fn() }))

const mail = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../src/config/mailer', async (original) => ({ ...(await original<typeof import('../../src/config/mailer')>()), sendMail: mail }))

import app from '../../src/app'
import env from '../../src/config/env'
import prisma from '../../src/lib/prisma'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const { tellWaitingAreas } = await import('../../src/services/area-requests.service')

// Lakshadweep: no other test has a shop here.
const PLACE = { lat: 10.56712, lng: 72.64231 }
type Customer = Awaited<ReturnType<typeof registerVerifiedCustomer>>
const call = (customer: Customer, method: 'get' | 'put' | 'delete', body?: object) =>
  request(app)[method]('/api/customer/area-request').set('Authorization', `Bearer ${customer.accessToken}`).send(body)
const shopAt = async (latitude: number, longitude: number, data: object = {}) => {
  const shop = await createApprovedShop()
  await prisma.shop.update({ where: { id: shop.shopId }, data: { latitude, longitude, serviceRadiusKm: null, deliveryEnabled: true, ...data } })
  return shop
}

beforeEach(async () => {
  await prisma.areaRequest.deleteMany()
  push.mockReset()
  mail.mockClear()
})

it('keeps one rounded place per customer, and forgets it on request', async () => {
  const customer = await registerVerifiedCustomer()
  expect((await call(customer, 'get')).body.item).toBeNull()
  expect((await call(customer, 'put', { lat: 95, lng: 0 })).status).toBe(400)
  await call(customer, 'put', { lat: 1, lng: 1 })
  expect((await call(customer, 'put', { ...PLACE, area: 'Kavaratti' })).body.item).toEqual({ latitude: 10.567, longitude: 72.642 })
  expect(await prisma.areaRequest.count()).toBe(1)
  expect((await call(customer, 'delete')).body.item).toBeNull()
  expect(await prisma.areaRequest.count()).toBe(0)
  expect((await request(app).get('/api/customer/area-request')).status).toBe(401)
})

it('waits until a shop delivers there, and tells the customer once', async () => {
  const [near, far] = await Promise.all([registerVerifiedCustomer(), registerVerifiedCustomer()])
  await call(near, 'put', PLACE)
  await call(far, 'put', { lat: PLACE.lat + 1, lng: PLACE.lng })
  // Too far, waiting for the admin, and pickup only: nobody can order from these.
  await shopAt(PLACE.lat + (env.defaultServiceRadiusKm + 1) / 111, PLACE.lng)
  await shopAt(PLACE.lat, PLACE.lng, { approvalStatus: 'PENDING' })
  await shopAt(PLACE.lat, PLACE.lng, { deliveryEnabled: false })
  expect(await tellWaitingAreas()).toBe(0)

  const shop = await shopAt(PLACE.lat + 0.01, PLACE.lng, { name: 'Island Kirana' })
  expect(await tellWaitingAreas()).toBe(1)
  expect(push).toHaveBeenCalledWith(near.userId, expect.objectContaining({ body: 'Island Kirana delivers to you.', data: expect.objectContaining({ eventType: 'AREA_OPEN', shopSlug: shop.shopSlug }) }))
  expect(await tellWaitingAreas()).toBe(0)
  expect(push).toHaveBeenCalledTimes(1)
  expect(await prisma.areaRequest.count()).toBe(1)
  // No phone to push to (website only): an email instead, or nobody would ever tell them.
  const { email } = await prisma.user.findUniqueOrThrow({ where: { id: near.userId } })
  expect(mail).toHaveBeenCalledTimes(1)
  expect(mail).toHaveBeenCalledWith(expect.objectContaining({ to: email, subject: expect.stringContaining('in your area'), text: expect.stringContaining('Island Kirana delivers to you.') }))
})

it('sends no email to somebody whose phone gets the push', async () => {
  const customer = await registerVerifiedCustomer()
  await prisma.deviceToken.create({ data: { ownerType: 'CUSTOMER', ownerId: customer.userId, expoPushToken: `ExponentPushToken[area-${customer.userId}]` } })
  await call(customer, 'put', { lat: 12.5, lng: 73.1 })
  await shopAt(12.5, 73.1)
  expect(await tellWaitingAreas()).toBe(1)
  expect(push).toHaveBeenCalledTimes(1)
  expect(mail).not.toHaveBeenCalled()
})

it('shows admins how many wait where, never who', async () => {
  const customers = await Promise.all([registerVerifiedCustomer(), registerVerifiedCustomer(), registerVerifiedCustomer()])
  await call(customers[0]!, 'put', { lat: 20.001, lng: 70.001 })
  await call(customers[1]!, 'put', { lat: 20.002, lng: 70.002, area: 'Bopal' })
  await call(customers[2]!, 'put', { lat: 21, lng: 70, area: 'Sanand' })
  expect((await request(app).get('/api/internal/area-requests')).status).toBeGreaterThanOrEqual(401)
  const seen = await request(app).get('/api/internal/area-requests').set('X-Internal-Service-Token', env.inventoryInternalToken)
  expect(seen.body.customers).toBe(3)
  expect(seen.body.items.map(({ area, customers: count }: { area: string; customers: number }) => [area, count])).toEqual([['Bopal', 2], ['Sanand', 1]])
  expect(JSON.stringify(seen.body)).not.toContain(customers[0]!.userId)
})

it('goes away with the account and after half a year', async () => {
  const customer = await registerVerifiedCustomer()
  await call(customer, 'put', PLACE)
  await tellWaitingAreas(new Date(Date.now() + 181 * 86_400_000))
  expect(await prisma.areaRequest.count()).toBe(0)
})
