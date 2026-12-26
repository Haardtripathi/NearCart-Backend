// A shop that signed up in the Partner app: listed as PENDING, hidden until the admin approves.
import { randomUUID } from 'node:crypto'

import request from 'supertest'
import { afterEach, describe, expect, it, vi } from 'vitest'

import app from '../../src/app'
import * as mailer from '../../src/config/mailer'
import env from '../../src/config/env'
import prisma from '../../src/lib/prisma'
import { updateShopApproval } from '../../src/services/admin.service'
import * as inventory from '../../src/services/inventory-client.service'
import { hashPassword } from '../../src/utils/password'

// Far from every other spec's shops.
const SPOT = { latitude: 12.2958, longitude: 76.6394 }

function listing(overrides: Record<string, unknown> = {}) {
  return {
    organizationId: `org-${randomUUID()}`,
    branchId: `branch-${randomUUID()}`,
    businessName: 'Ramesh Kirana',
    ownerName: 'Ramesh',
    name: 'Ramesh Kirana',
    category: 'Grocery',
    phone: '9999999999',
    addressLine1: '1 Market Road',
    city: 'Mysuru',
    pincode: '570001',
    ...SPOT,
    ...overrides,
  }
}

const put = (body: unknown) =>
  request(app).put('/api/internal/shops/listing').set('x-internal-service-token', env.inventoryInternalToken ?? '').send(body as object)

async function nearbyIds() {
  const response = await request(app).get('/api/public/shops').query({ lat: SPOT.latitude, lng: SPOT.longitude, limit: 50 })
  expect(response.status).toBe(200)
  return (response.body.items as Array<{ id: string }>).map((shop) => shop.id)
}

describe('listing a shop that signed up in the Partner app', () => {
  afterEach(() => vi.restoreAllMocks())

  it('needs the internal token and complete details', async () => {
    expect((await request(app).put('/api/internal/shops/listing').send(listing())).status).toBe(403)
    expect((await put(listing({ latitude: null }))).status).toBe(400)
  })

  it('waits hidden, follows edits, then shows after approval under the approved name', async () => {
    const body = listing()
    const created = await put(body)
    expect(created.status).toBe(200)
    const shopId = created.body.item.shopId as string
    expect(created.body.item).toMatchObject({ approvalStatus: 'PENDING', inventoryBranchId: body.branchId })
    expect(await nearbyIds()).not.toContain(shopId)
    expect((await request(app).get(`/api/public/shops/${shopId}`)).status).toBe(404)

    await put({ ...body, addressLine1: '2 Market Road' })
    expect(await prisma.shop.findUniqueOrThrow({ where: { id: shopId } })).toMatchObject({
      addressLine1: '2 Market Road',
      approvalStatus: 'PENDING',
    })

    await updateShopApproval(shopId, 'APPROVED')
    expect(await nearbyIds()).toContain(shopId)

    const later = await put({ ...body, name: 'Something else' })
    expect(later.body.item).toMatchObject({ shopId, name: 'Ramesh Kirana', approvalStatus: 'APPROVED', detailsWaiting: ['name'] })
    // A rejected shop stays rejected when the Partner app asks again.
    await updateShopApproval(shopId, 'REJECTED')
    expect((await put(body)).body.item.approvalStatus).toBe('REJECTED')
  })

  describe('once customers see the shop', () => {
    const NEW_PLACE = { addressLine1: '9 Station Road', pincode: '570021', latitude: SPOT.latitude + 0.02, longitude: SPOT.longitude }

    async function approvedShop() {
      const body = listing()
      const shopId = (await put(body)).body.item.shopId as string
      await updateShopApproval(shopId, 'APPROVED')
      return { body, shopId, read: () => prisma.shop.findUniqueOrThrow({ where: { id: shopId } }) }
    }

    async function adminToken() {
      const email = `admin-${randomUUID()}@example.com`
      await prisma.user.create({ data: { fullName: 'Admin', email, passwordHash: await hashPassword('NearCart@123'), role: 'ADMIN' } })
      const login = await request(app).post('/api/auth/login').send({ email, password: 'NearCart@123' })
      return login.body.accessToken as string
    }

    it('a new phone number, photo, licence or better pin shows at once, without asking anyone', async () => {
      const mail = vi.spyOn(mailer, 'sendMail').mockResolvedValue(undefined as never)
      const { body, shopId } = await approvedShop()
      mail.mockClear()
      const saved = await put({
        ...body,
        phone: '8888888888',
        addressLine2: 'Near the temple',
        latitude: SPOT.latitude + 0.001,
        logoImageUrl: 'https://example.com/new.jpg',
        fssaiNumber: '10012345678901',
        gstin: '29ABCDE1234F1Z5',
      })
      expect(saved.body.item).toMatchObject({ detailsWaiting: [], listingSyncedAt: expect.any(String) })
      expect((await request(app).get(`/api/public/shops/${shopId}`)).body.item).toMatchObject({
        phone: '8888888888',
        addressLine2: 'Near the temple',
        logoImageUrl: 'https://example.com/new.jpg',
        fssaiNumber: '10012345678901',
        gstin: '29ABCDE1234F1Z5',
      })
      // The e-mail address may be the owner's private one.
      expect((await request(app).get(`/api/public/shops/${shopId}`)).body.item).not.toHaveProperty('email')
      // Taking the photo away in the Partner app doesn't leave customers with an empty card.
      await put({ ...body, logoImageUrl: null, fssaiNumber: null })
      expect((await request(app).get(`/api/public/shops/${shopId}`)).body.item).toMatchObject({
        logoImageUrl: 'https://example.com/new.jpg',
        fssaiNumber: null,
      })
      expect(mail).not.toHaveBeenCalled()
    })

    it('a new name and a move wait for the admin, who is told once', async () => {
      const mail = vi.spyOn(mailer, 'sendMail').mockResolvedValue(undefined as never)
      const told = vi.spyOn(inventory, 'sendInventoryListingDecision').mockResolvedValue(undefined)
      const token = await adminToken()
      const { body, shopId, read } = await approvedShop()
      mail.mockClear()
      told.mockClear()

      const change = { ...body, ...NEW_PLACE, name: 'Ramesh Super Mart', phone: '8888888888' }
      expect((await put(change)).body.item.detailsWaiting).toEqual(['name', 'address'])
      await vi.waitFor(() => expect(mail).toHaveBeenCalled())
      const mails = mail.mock.calls.length
      await put({ ...change, phone: '7777777777' })
      expect(mail).toHaveBeenCalledTimes(mails)
      expect(await read()).toMatchObject({ name: 'Ramesh Kirana', addressLine1: '1 Market Road', latitude: SPOT.latitude, phone: '7777777777' })

      const asAdmin = () => request(app).get('/api/admin/shop-owners/pending').set('Authorization', `Bearer ${token}`)
      const mine = async () => ((await asAdmin()).body.changes as Array<{ shop: { id: string }; details: unknown }>).filter((row) => row.shop.id === shopId)
      expect(await mine()).toMatchObject([{ details: { name: 'Ramesh Super Mart', address: { addressLine1: '9 Station Road' } } }])

      const decide = (approvalStatus: string) =>
        request(app).patch(`/api/admin/shops/${shopId}/details`).set('Authorization', `Bearer ${token}`).send({ approvalStatus })
      expect((await decide('APPROVED')).status).toBe(200)
      expect(await read()).toMatchObject({ name: 'Ramesh Super Mart', addressLine1: '9 Station Road', pincode: '570021', pendingDetails: null })
      expect(told).toHaveBeenCalledWith(expect.objectContaining({ branchId: body.branchId, decision: 'DETAILS_APPROVED' }))
      expect(await mine()).toEqual([])
      expect((await decide('APPROVED')).status).toBe(409)
      expect((await put(change)).body.item.detailsWaiting).toEqual([])
    })

    it('a refused name stays refused on later edits, another name is asked about again', async () => {
      const mail = vi.spyOn(mailer, 'sendMail').mockResolvedValue(undefined as never)
      vi.spyOn(inventory, 'sendInventoryListingDecision').mockResolvedValue(undefined)
      const token = await adminToken()
      const { body, shopId, read } = await approvedShop()
      await put({ ...body, name: 'Best Shop 50% Off' })
      await request(app).patch(`/api/admin/shops/${shopId}/details`).set('Authorization', `Bearer ${token}`).send({ approvalStatus: 'REJECTED' })
      await vi.waitFor(() => expect(mail).toHaveBeenCalled())
      mail.mockClear()

      expect((await put({ ...body, name: 'Best Shop 50% Off', phone: '6666666666' })).body.item.detailsWaiting).toEqual([])
      expect(mail).not.toHaveBeenCalled()
      expect(await read()).toMatchObject({ name: 'Ramesh Kirana', phone: '6666666666' })
      expect((await put({ ...body, name: 'Ramesh Mart' })).body.item.detailsWaiting).toEqual(['name'])
      // Back to the approved name: nothing to decide.
      expect((await put(body)).body.item.detailsWaiting).toEqual([])
      expect((await read()).pendingDetails).toBeNull()
    })

    it('only an admin may decide', async () => {
      const { shopId } = await approvedShop()
      expect((await request(app).patch(`/api/admin/shops/${shopId}/details`).send({ approvalStatus: 'APPROVED' })).status).toBe(401)
    })
  })

  it('lists one shop per branch and one owner per business, however many calls arrive at once', async () => {
    const body = listing()
    const second = { ...body, branchId: `branch-${randomUUID()}`, name: 'Ramesh Kirana 2' }
    const responses = await Promise.all([put(body), put(body), put(body), put(second)])
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200])

    const shops = await prisma.shop.findMany({ where: { inventoryOrganizationId: body.organizationId } })
    expect(shops).toHaveLength(2)
    expect(new Set(shops.map((shop) => shop.ownerProfileId)).size).toBe(1)
  })

  it('the only owner deletes the account: hidden first, then without contact details', async () => {
    const mail = vi.spyOn(mailer, 'sendMail').mockResolvedValue({ delivered: true })
    vi.spyOn(inventory, 'sendInventoryListingDecision').mockResolvedValue()
    const body = listing({ email: 'ramesh@example.test' })
    const shopId = (await put(body)).body.item.shopId as string
    await updateShopApproval(shopId, 'APPROVED')
    const other = (await put(listing({ name: 'Next door' }))).body.item.shopId as string
    await updateShopApproval(other, 'APPROVED')
    const closed = (state: string, token = env.inventoryInternalToken ?? '') =>
      request(app).put('/api/internal/shops/closed').set('x-internal-service-token', token).send({ organizationId: body.organizationId, state })

    expect((await closed('HIDDEN', 'wrong')).status).toBe(403)
    expect((await closed('SOMETHING')).status).toBe(400)
    expect((await closed('HIDDEN')).status).toBe(200)
    expect(await nearbyIds()).toEqual(expect.not.arrayContaining([shopId]))
    expect((await request(app).get(`/api/public/shops/${shopId}`)).status).toBe(404)
    // The deletion didn't go through.
    await closed('OPEN')
    expect(await nearbyIds()).toEqual(expect.arrayContaining([shopId, other]))

    const admin = await prisma.user.create({
      data: { fullName: 'Closing Admin', email: `admin-${randomUUID()}@example.test`, passwordHash: 'x', role: 'ADMIN' },
    })
    mail.mockClear()
    await closed('GONE')
    expect(await nearbyIds()).not.toContain(shopId)
    expect(await nearbyIds()).toContain(other)
    const row = await prisma.shop.findUniqueOrThrow({ where: { id: shopId }, include: { ownerProfile: { include: { user: true } } } })
    expect(row).toMatchObject({ isActive: false, phone: '', email: null, name: 'Ramesh Kirana' })
    expect(row.ownerProfile.user.fullName).toBe('Closed shop')
    await vi.waitFor(() => expect(mail.mock.calls.map(([message]) => message).filter((message) => message.to === admin.email)).toEqual([
      expect.objectContaining({ subject: 'Ramesh Kirana left NearCart' }),
    ]))
    await prisma.user.delete({ where: { id: admin.id } })
    // Closed before anybody approved it: it leaves the admin's queue.
    const early = listing({ name: 'Never Opened' })
    const earlyId = (await put(early)).body.item.shopId as string
    await request(app).put('/api/internal/shops/closed').set('x-internal-service-token', env.inventoryInternalToken ?? '').send({ organizationId: early.organizationId, state: 'GONE' })
    expect((await prisma.shop.findUniqueOrThrow({ where: { id: earlyId } })).approvalStatus).toBe('REJECTED')
    // A shop NearCart never listed.
    expect((await request(app).put('/api/internal/shops/closed').set('x-internal-service-token', env.inventoryInternalToken ?? '').send({ organizationId: 'nobody', state: 'GONE' })).status).toBe(200)
  })

  it('emails the admins once when a shop starts waiting, and tells the shop once per decision', async () => {
    const mail = vi.spyOn(mailer, 'sendMail').mockResolvedValue({ delivered: true })
    const tell = vi.spyOn(inventory, 'sendInventoryListingDecision').mockResolvedValue()
    const admin = await prisma.user.create({
      data: { fullName: 'Listing Admin', email: `admin-${randomUUID()}@example.test`, passwordHash: 'x', role: 'ADMIN' },
    })

    const body = listing({ name: 'Meena <Stores>' })
    const shopId = (await put(body)).body.item.shopId as string
    await put(body)
    const toAdmin = () => mail.mock.calls.map(([message]) => message).filter((message) => message.to === admin.email)
    await vi.waitFor(() => expect(toAdmin()).toHaveLength(1))
    expect(toAdmin()[0]).toMatchObject({ subject: 'New shop waiting: Meena <Stores>' })
    expect(toAdmin()[0]!.html).toContain('Meena &lt;Stores&gt;')
    await prisma.user.delete({ where: { id: admin.id } })

    await updateShopApproval(shopId, 'APPROVED')
    await updateShopApproval(shopId, 'APPROVED')
    expect(tell.mock.calls).toEqual([[{ organizationId: body.organizationId, branchId: body.branchId, decision: 'APPROVED' }]])

    // A shop that can't be told is still approved or rejected.
    tell.mockRejectedValueOnce(new Error('down'))
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect((await updateShopApproval(shopId, 'REJECTED')).item.approvalStatus).toBe('REJECTED')
  })
})
