/**
 * "Get help" with an order, the customer's door. The reports and their rules live in
 * NearCart-Inventory (tested there); here: only the customer who placed the order gets through,
 * only with their own photos, and an answer alerts them.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { createInventoryClientMock } from '../helpers/inventory-mock-factory'

vi.mock('../../src/services/inventory-client.service', () => createInventoryClientMock())
vi.mock('../../src/services/push-notification.service', () => ({
  sendPushToCustomer: vi.fn(async () => undefined),
  sendPushToTokens: vi.fn(async () => undefined),
}))
const { destroy } = vi.hoisted(() => ({ destroy: vi.fn() }))
vi.mock('../../src/config/cloudinary', () => ({ ensureCloudinaryConfigured: () => ({ uploader: { destroy } }) }))

import request from 'supertest'

import app from '../../src/app'
import env from '../../src/config/env'
import prisma from '../../src/lib/prisma'
import { callInventoryOrder } from '../../src/services/inventory-client.service'
import { cleanAbandonedIssuePhotos, cleanCompletedIssuePhotos, reconcileIssuePhotoReceipts } from '../../src/services/issue-photo-uploads.service'
import { expireInactiveHelpDrafts } from '../../src/services/order-help-drafts.service'
import { sendPushToCustomer } from '../../src/services/push-notification.service'
import { createHttpError } from '../../src/utils/httpError'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const bridge = vi.mocked(callInventoryOrder)
const push = vi.mocked(sendPushToCustomer)
let id: string
let userId: string
let token: string
let otherToken: string
const as = (who: string) => ({ Authorization: `Bearer ${who}` })
const report = { clientRequestId: 'report-0001', kind: 'MISSING_ITEMS', items: [{ id: 'i1', quantity: 1 }], text: '' }
const item = { id: 'c1', title: 'Items are missing', order: { id: 'inventory-id', orderNumber: 'X', shopName: 'Branch 1' } }

beforeAll(async () => {
  const { shopId } = await createApprovedShop({ deliveryFeeDefault: 40, serviceRadiusKm: 50 })
  token = (await registerVerifiedCustomer()).accessToken
  otherToken = (await registerVerifiedCustomer()).accessToken
  const placed = await request(app).post('/api/orders').set(as(token)).send({
    shopId, customerName: 'Helped', customerPhone: '9998887777', deliveryAddressLine1: '9 Lane', city: 'Test City',
    pincode: '400001', paymentMethod: 'COD', latitude: 23.03, longitude: 72.56, items: [{ productId: 'help-product', quantity: 1 }],
  })
  expect(placed.status).toBe(201)
  id = placed.body.item.id
  await vi.waitFor(async () => {
    const order = await prisma.order.findUniqueOrThrow({ where: { id } })
    expect(order.inventorySalesOrderId).toBeTruthy()
    userId = order.customerUserId!
  })
})
afterEach(() => vi.clearAllMocks())

describe('order help, customer side', () => {
  it('expires only inactive, unsubmitted drafts and releases their photos for cleanup', async () => {
    const now = new Date()
    const old = new Date(now.getTime() - (env.helpDraftRetentionDays + 1) * 86_400_000)
    const create = (kind: string, updatedAt: Date, submissionStartedAt: Date | null = null) =>
      prisma.orderHelpDraft.create({ data: {
        orderId: id, userId, kind, activeKind: kind, orderStatus: 'DELIVERED',
        promptId: 'REVIEW_CASE', answers: [], updatedAt, submissionStartedAt,
      } })
    const stale = await create('STALE_FIXTURE', old)
    const recent = await create('RECENT_FIXTURE', now)
    const pending = await create('PENDING_FIXTURE', old, old)
    const photo = await prisma.issuePhotoUpload.create({ data: {
      orderId: id, userId, draftId: stale.id, url: 'https://photos.test/expired-draft.jpg',
      storageKey: 'expired-draft-fixture', createdAt: old,
    } })
    expect(await expireInactiveHelpDrafts(now)).toBe(1)
    expect(await expireInactiveHelpDrafts(now)).toBe(0)
    expect(await prisma.orderHelpDraft.count({ where: { id: { in: [recent.id, pending.id] } } })).toBe(2)
    expect((await prisma.issuePhotoUpload.findUniqueOrThrow({ where: { id: photo.id } })).draftId).toBeNull()
    destroy.mockResolvedValueOnce({ result: 'ok' })
    expect(await cleanAbandonedIssuePhotos(now)).toBe(1)
    expect(destroy).toHaveBeenCalledWith(photo.storageKey, expect.any(Object))
  })

  it('keeps old photos attached to a draft and releases them when it is discarded', async () => {
    const draft = await prisma.orderHelpDraft.create({ data: {
      orderId: id, userId, kind: 'OTHER', activeKind: 'OTHER', orderStatus: 'DELIVERED', promptId: 'REVIEW_CASE', answers: [],
    } })
    await prisma.issuePhotoUpload.create({ data: {
      orderId: id, userId, draftId: draft.id, url: 'https://photos.test/draft-photo.jpg',
      storageKey: 'draft-fixture', createdAt: new Date(Date.now() - 25 * 60 * 60_000),
    } })
    expect(await cleanAbandonedIssuePhotos()).toBe(0)
    expect(destroy).not.toHaveBeenCalled()
    const discarded = await request(app).delete(`/api/orders/${id}/help/drafts/${draft.id}`).set(as(token)).send({ expectedCaseRevision: 0 })
    expect(discarded.status).toBe(204)
    destroy.mockResolvedValueOnce({ result: 'ok' })
    expect(await cleanAbandonedIssuePhotos()).toBe(1)
    expect(destroy).toHaveBeenCalledWith('draft-fixture', expect.any(Object))
  })

  it('keeps reserved photos across lost replies and removes only abandoned uploads', async () => {
    const photo = (name: string) => ({
      orderId: id, userId, storageKey: `fixture/${name}`,
      url: `https://res.cloudinary.com/${env.cloudinaryCloudName}/image/upload/${env.cloudinaryUploadFolder}/issue-photos/${userId}/${id}/${name}.jpg`,
    })
    const linked = await prisma.issuePhotoUpload.create({ data: photo('linked') })
    const abandoned = await prisma.issuePhotoUpload.create({ data: photo('abandoned') })
    const payload = { ...report, clientRequestId: 'retention-test-0001', photos: [linked.url] }
    const submit = (body = payload) => request(app).post(`/api/orders/${id}/help/cases`).set(as(token)).send(body)
    bridge.mockRejectedValueOnce(createHttpError(503, 'Lost Inventory response'))
    expect((await submit()).status).toBe(503)
    expect(await prisma.issuePhotoUpload.findUnique({ where: { id: linked.id } })).toMatchObject({
      claimedRequestId: payload.clientRequestId, linkedAt: null,
    })

    const afterExpiry = new Date(Date.now() + 25 * 60 * 60_000)
    destroy.mockRejectedValueOnce(new Error('Storage unavailable'))
    expect(await cleanAbandonedIssuePhotos(afterExpiry)).toBe(0)
    expect(destroy).toHaveBeenCalledTimes(1)
    expect(destroy.mock.calls[0]?.[0]).toBe(abandoned.storageKey)
    expect(await cleanAbandonedIssuePhotos(afterExpiry)).toBe(0)
    destroy.mockResolvedValueOnce({ result: 'not found' })
    expect(await cleanAbandonedIssuePhotos(new Date(afterExpiry.getTime() + 16 * 60_000))).toBe(1)
    expect((await submit({ ...payload, photos: [abandoned.url] })).status).toBe(400)
    expect((await submit({ ...payload, clientRequestId: 'other-request-0001' })).status).toBe(400)
    bridge.mockResolvedValueOnce({ receipt: null })
    await reconcileIssuePhotoReceipts(afterExpiry)
    expect((await prisma.issuePhotoUpload.findUnique({ where: { id: linked.id } }))?.linkedAt).toBeNull()
    const receiptCreatedAt = new Date()
    bridge.mockResolvedValueOnce({ receipt: { photos: [linked.url], createdAt: receiptCreatedAt.toISOString() } })
    await reconcileIssuePhotoReceipts(new Date(afterExpiry.getTime() + 61 * 60_000))
    expect(bridge).toHaveBeenLastCalledWith(expect.any(String), id, `help/photo-receipts/${payload.clientRequestId}`, {})
    expect((await prisma.issuePhotoUpload.findUnique({ where: { id: linked.id } }))?.linkedAt).toEqual(receiptCreatedAt)
    bridge.mockResolvedValueOnce(item)
    expect((await submit()).status).toBe(201)
    expect((await prisma.issuePhotoUpload.findUnique({ where: { id: linked.id } }))?.linkedAt).toBeTruthy()
    expect(destroy.mock.calls.every(([key]) => key === abandoned.storageKey)).toBe(true)
  })

  it('shows the order and the shop the way the customer knows them', async () => {
    bridge.mockResolvedValueOnce({ answers: [], topics: [], items: [], cases: [item] })
    const help = await request(app).get(`/api/orders/${id}/help`).set(as(token))
    const order = await prisma.order.findUniqueOrThrow({ where: { id } })
    expect(help.body.cases[0].order).toMatchObject({ id, shopName: order.shopName })
    expect(bridge).toHaveBeenLastCalledWith(expect.any(String), id, 'help', {})
  })

  it('deletes completed evidence only after Inventory authorizes expiry and retries storage failures', async () => {
    const old = new Date(Date.now() - 91 * 24 * 60 * 60_000)
    const photo = await prisma.issuePhotoUpload.create({ data: {
      orderId: id, userId, url: 'https://photos.test/completed.jpg', storageKey: 'completed-fixture',
      storageType: 'authenticated', claimedRequestId: 'completed-case-id', linkedAt: old,
    } })
    const now = new Date()
    bridge.mockResolvedValueOnce({ expired: false })
    expect(await cleanCompletedIssuePhotos(now)).toBe(0)
    expect(destroy).not.toHaveBeenCalled()
    bridge.mockResolvedValueOnce({ expired: true })
    destroy.mockRejectedValueOnce(new Error('Storage unavailable'))
    expect(await cleanCompletedIssuePhotos(new Date(now.getTime() + 61 * 60_000))).toBe(0)
    expect((await prisma.issuePhotoUpload.findUnique({ where: { id: photo.id } }))?.deletedAt).toBeNull()
    bridge.mockResolvedValueOnce({ expired: true })
    destroy.mockResolvedValueOnce({ result: 'ok' })
    expect(await cleanCompletedIssuePhotos(new Date(now.getTime() + 122 * 60_000))).toBe(1)
    expect((await prisma.issuePhotoUpload.findUnique({ where: { id: photo.id } }))?.deletedAt).toBeTruthy()
    expect(destroy.mock.calls.map(([key]) => key)).toEqual([photo.storageKey, photo.storageKey])
    expect(destroy).toHaveBeenLastCalledWith(photo.storageKey, { resource_type: 'image', type: 'authenticated', invalidate: true })
  })

  it('explains that help is waiting for the shop while order sync is pending', async () => {
    const { inventorySalesOrderId } = await prisma.order.findUniqueOrThrow({ where: { id } })
    await prisma.order.update({ where: { id }, data: { inventorySalesOrderId: null } })
    try {
      const help = await request(app).get(`/api/orders/${id}/help`).set(as(token))
      expect(help.status).toBe(200)
      expect(help.body).toMatchObject({ availability: 'SYNCING', answers: [], topics: [], cases: [] })
      expect(bridge).not.toHaveBeenCalled()
    } finally {
      await prisma.order.update({ where: { id }, data: { inventorySalesOrderId } })
    }
  })

  it("passes a report on with the customer's own photos only", async () => {
    const own = `https://res.cloudinary.com/${env.cloudinaryCloudName}/image/upload/v1/${env.cloudinaryUploadFolder}/order-photos/${userId}/a.jpg`
    bridge.mockResolvedValueOnce(item)
    const sent = await request(app).post(`/api/orders/${id}/help/cases`).set(as(token)).send({ ...report, photos: [own] })
    expect([sent.status, sent.body.item.order.id]).toEqual([201, id])
    expect(bridge).toHaveBeenLastCalledWith(expect.any(String), id, 'help/cases', { method: 'POST', body: { ...report, photos: [own] } })

    bridge.mockClear()
    for (const photos of [['https://example.com/a.jpg'], [own.replace(userId, 'someone-else')], Array(6).fill(own)]) {
      expect((await request(app).post(`/api/orders/${id}/help/cases`).set(as(token)).send({ ...report, photos })).status).toBe(400)
    }
    expect(bridge).not.toHaveBeenCalled()
  })

  it('lets nobody else in', async () => {
    const calls = [['get', ''], ['post', '/cases'], ['post', '/cases/c1/messages'], ['post', '/cases/c1/accept'], ['post', '/cases/c1/ask-nearcart']] as const
    for (const [method, path] of calls) {
      const body = method === 'post' ? { ...report, photos: [], clientId: 'message-0001', text: 'hi' } : undefined
      expect((await request(app)[method](`/api/orders/${id}/help${path}`).set(as(otherToken)).send(body)).status).toBe(404)
      expect((await request(app)[method](`/api/orders/${id}/help${path}`).send(body)).status).toBe(401)
    }
    expect(bridge).not.toHaveBeenCalled()
  })

  it('an answer alerts the customer and changes nothing about the order', async () => {
    const before = await prisma.order.findUniqueOrThrow({ where: { id } })
    const event = (fromShop: boolean, eventId: string) =>
      request(app).post('/api/internal/order-events').set('x-internal-service-token', env.inventoryInternalToken!)
        .send({ externalOrderId: id, status: 'DELIVERED', eventType: 'CASE_UPDATE', eventId, orderCase: { id: 'c1', fromShop } })
    expect((await event(true, `case-a-${id}`)).status).toBe(200)
    await event(true, `case-a-${id}`) // the same one again
    expect(push).toHaveBeenCalledTimes(1)
    expect(push.mock.calls[0]).toMatchObject([userId, { title: `${before.shopName} answered your report`, data: { orderId: id, caseId: 'c1' } }])
    await event(false, `case-b-${id}`)
    expect(push.mock.calls[1]![1].title).toBe('NearCart answered your report')
    expect((await prisma.order.findUniqueOrThrow({ where: { id } })).status).toBe(before.status)
  })
})
