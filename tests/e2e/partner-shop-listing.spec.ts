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

  it('waits hidden, follows edits, then shows after approval and is left alone', async () => {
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
    expect(later.body.item).toMatchObject({ shopId, name: 'Ramesh Kirana', approvalStatus: 'APPROVED' })
    // A rejected shop stays rejected when the Partner app asks again.
    await updateShopApproval(shopId, 'REJECTED')
    expect((await put(body)).body.item.approvalStatus).toBe('REJECTED')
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
