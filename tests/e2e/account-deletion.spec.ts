import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'

import app from '../../src/app'
import prisma from '../../src/lib/prisma'
import { registerVerifiedCustomer } from '../helpers/fixtures'

vi.mock('../../src/services/inventory-client.service', async () => (await import('../helpers/inventory-mock-factory')).createInventoryClientMock())

const PASSWORD = 'DeleteMe123!'

async function customerWithPassword() {
  const customer = await registerVerifiedCustomer()
  const { hashPassword } = await import('../../src/utils/password')
  await prisma.user.update({ where: { id: customer.userId }, data: { passwordHash: await hashPassword(PASSWORD), phone: `9${Math.floor(1e8 + Math.random() * 8e8)}` } })
  const auth = { Authorization: `Bearer ${customer.accessToken}` }
  return { ...customer, auth, remove: (password = PASSWORD) => request(app).post('/api/customer/account/delete').set(auth).send({ password }) }
}

const order = (userId: string, status: 'DELIVERED' | 'OUT_FOR_DELIVERY') =>
  prisma.order.create({
    data: {
      orderNumber: `DEL-${userId}-${status}`, customerUserId: userId, shopId: 'shop', shopName: 'Shop', status, paymentMethod: 'COD', customerName: 'Asha Patel',
      customerPhone: '9876543210', deliveryAddressLine1: '12 Hill Road', city: 'Ahmedabad', pincode: '380015', subtotal: 100, totalAmount: 120,
    },
  })

describe('a customer deleting their account', () => {
  it('needs the right password and changes nothing without it', async () => {
    const customer = await customerWithPassword()
    const wrong = await customer.remove('something else')
    // 401 would sign the app out.
    expect(wrong.status).toBe(403)
    expect((await customer.remove('')).status).toBe(400)
    expect((await request(app).get('/api/customer/profile').set(customer.auth)).status).toBe(200)
  })

  it('waits while an order is on the way', async () => {
    const customer = await customerWithPassword()
    const open = await order(customer.userId, 'OUT_FOR_DELIVERY')
    expect((await customer.remove()).status).toBe(409)
    await prisma.order.update({ where: { id: open.id }, data: { status: 'DELIVERED' } })
    expect((await customer.remove()).status).toBe(200)
  })

  it('removes personal details, signs out everywhere, keeps the order, and frees the email', async () => {
    const customer = await customerWithPassword()
    const { userId } = customer
    await prisma.address.create({ data: { userId, label: 'Home', fullName: 'Asha Patel', phone: '9876543210', line1: '12 Hill Road', city: 'Ahmedabad', pincode: '380015' } })
    await prisma.deviceToken.create({ data: { ownerId: userId, expoPushToken: `ExponentPushToken[${userId}]` } })
    const done = await order(userId, 'DELIVERED')

    expect((await customer.remove()).status).toBe(200)

    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } })
    expect(user).toMatchObject({ phone: null, isActive: false, fullName: 'NearCart customer' })
    expect(JSON.stringify(user)).not.toContain(customer.email)
    for (const count of [
      prisma.address.count({ where: { userId } }),
      prisma.deviceToken.count({ where: { ownerId: userId } }),
      prisma.refreshToken.count({ where: { userId } }),
    ]) expect(await count).toBe(0)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: done.id } })).customerName).toBe('Asha Patel')

    expect((await request(app).get('/api/customer/profile').set(customer.auth)).status).toBe(401)
    expect((await request(app).post('/api/auth/login').send({ email: customer.email, password: PASSWORD })).status).toBe(401)
    const again = await request(app).post('/api/auth/register/customer').send({ fullName: 'Asha Patel', email: customer.email, password: PASSWORD })
    expect(again.status, JSON.stringify(again.body)).toBe(201)
  })
})
