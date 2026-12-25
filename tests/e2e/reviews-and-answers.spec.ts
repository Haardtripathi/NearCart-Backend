/** Stars for the shop and the driver, "don't send this driver again", and the shop's public answer. */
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
import * as mailer from '../../src/config/mailer'
import prisma from '../../src/lib/prisma'
import { sendInventoryOrderFeedback } from '../../src/services/inventory-client.service'
import { sendPushToCustomer } from '../../src/services/push-notification.service'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const feedbackMock = vi.mocked(sendInventoryOrderFeedback)
const pushMock = vi.mocked(sendPushToCustomer)

const people = (() => {
  let ready: Promise<{ token: string; shopId: string; scope: { organizationId: string; branchId: string } }> | null = null
  return () => (ready ??= (async () => {
    const [{ shopId }, { accessToken }] = [await createApprovedShop({ serviceRadiusKm: 50 }), await registerVerifiedCustomer()]
    const shop = await prisma.shop.findUniqueOrThrow({ where: { id: shopId } })
    return { token: accessToken, shopId, scope: { organizationId: shop.inventoryOrganizationId!, branchId: shop.inventoryBranchId! } }
  })())
})()

async function deliveredOrder(): Promise<string> {
  const { token, shopId } = await people()
  const response = await request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send({
    shopId, customerName: 'Rating Customer', customerPhone: '9998887777', deliveryAddressLine1: 'Flat 1', city: 'Ahmedabad', pincode: '380015',
    paymentMethod: 'COD', latitude: 23.03, longitude: 72.56, items: [{ productId: 'rate-a', quantity: 1 }],
  })
  expect(response.status).toBe(201)
  await prisma.order.update({ where: { id: response.body.item.id }, data: { status: 'DELIVERED' } })
  return response.body.item.id
}

const review = async (id: string, body: object) =>
  request(app).post(`/api/orders/${id}/review`).set('Authorization', `Bearer ${(await people()).token}`).send(body)
const avoid = async (id: string, value: boolean) =>
  request(app).put(`/api/orders/${id}/avoid-driver`).set('Authorization', `Bearer ${(await people()).token}`).send({ avoid: value })
const order = async (id: string) =>
  (await request(app).get(`/api/orders/${id}`).set('Authorization', `Bearer ${(await people()).token}`)).body.item
const internal = (method: 'get' | 'put', path: string) =>
  request(app)[method](`/api/internal/shops/reviews${path}`).set('X-Internal-Service-Token', env.inventoryInternalToken)

beforeEach(() => {
  feedbackMock.mockReset().mockResolvedValue(undefined)
  pushMock.mockClear()
})

describe('the customer', () => {
  it('rates the shop and the driver in one go', async () => {
    const id = await deliveredOrder()
    expect((await review(id, { rating: 4, comment: 'Quick', driverRating: 5 })).status).toBe(201)
    expect(feedbackMock).toHaveBeenCalledWith(expect.any(String), id, {
      customerKey: expect.stringMatching(/^[a-f0-9]{64}$/), driverRating: 5, avoidDriver: undefined, shopReview: { rating: 4, comment: 'Quick' },
    })
    expect((await order(id)).review).toMatchObject({ rating: 4, driverRating: 5, avoidDriver: false, shopReply: null })
  })

  it('still gets the review saved when the shop side is away, unless a driver must stay away', async () => {
    feedbackMock.mockRejectedValue(new Error('down'))
    const id = await deliveredOrder()
    const refused = await review(id, { rating: 1, driverRating: 1, avoidDriver: true })
    expect(refused.status).toBe(503)
    expect(refused.body.message).toBe("We couldn't send your review just now. Please try again.")
    expect((await order(id)).review).toBeNull()
    expect((await review(id, { rating: 1, driverRating: 1 })).status).toBe(201)
  })

  it('changes their mind about the driver', async () => {
    const id = await deliveredOrder()
    expect((await avoid(id, true)).status).toBe(404)
    await review(id, { rating: 3, driverRating: 1, avoidDriver: true })
    expect((await order(id)).review.avoidDriver).toBe(true)
    feedbackMock.mockClear()
    expect((await avoid(id, false)).status).toBe(200)
    expect(feedbackMock).toHaveBeenCalledWith(expect.any(String), id, { customerKey: expect.any(String), avoidDriver: false })
    expect((await order(id)).review).toMatchObject({ avoidDriver: false, driverRating: 1 })
  })
})

describe('the shop', () => {
  it('sees its reviews, answers once with a push, and everyone can read the answer', async () => {
    const { shopId, scope } = await people()
    const id = await deliveredOrder()
    await review(id, { rating: 2, comment: 'Milk was sour' })

    const list = (query: object) => internal('get', '').query({ organizationId: scope.organizationId, ...query })
    const { body } = await list({ branchIds: scope.branchId, toAnswer: 'true' })
    const mine = body.items.find((item: { comment: string }) => item.comment === 'Milk was sour')
    expect(mine).toMatchObject({ rating: 2, reviewerName: 'Test C.', reply: null })
    expect((await list({ branchIds: 'another-branch' })).body.items).toEqual([])

    const answer = (text: string, organizationId = scope.organizationId) => internal('put', `/${mine.id}/reply`).send({ organizationId, text })
    expect((await answer('Hi', 'other-org')).status).toBe(404)
    expect((await answer('Sorry, please ask for new milk')).body.item.reply).toBe('Sorry, please ask for new milk')
    await answer('Sorry, please ask for fresh milk')
    expect(pushMock).toHaveBeenCalledTimes(1)
    expect((await list({ toAnswer: 'true' })).body.items.map((item: { id: string }) => item.id)).not.toContain(mine.id)

    const pub = await request(app).get(`/api/public/shops/${shopId}/reviews`)
    expect(pub.body.items.find((item: { id: string }) => item.id === mine.id)).toMatchObject({
      reviewerName: 'Test C.', shopReply: 'Sorry, please ask for fresh milk',
    })
    expect((await answer('')).body.item).toMatchObject({ reply: null, repliedAt: null })
  })
})

describe('a reported review', () => {
  const reported = () => request(app).get('/api/internal/reviews/reported').set('X-Internal-Service-Token', env.inventoryInternalToken)
  const mine = async (id: string) => (await reported()).body.items.filter((item: { id: string }) => item.id === id)
  const decide = (id: string, decision: string) =>
    request(app).post(`/api/internal/reviews/reported/${id}`).set('X-Internal-Service-Token', env.inventoryInternalToken).send({ decision })
  const report = async (id: string, reason = 'RUDE', token?: string) =>
    request(app).post(`/api/reviews/${id}/report`).set('Authorization', `Bearer ${token ?? (await people()).token}`).send({ reason })
  const shopReport = async (id: string, scope: object) =>
    request(app).post(`/api/internal/shops/reviews/${id}/report`).set('X-Internal-Service-Token', env.inventoryInternalToken).send({ ...scope, reason: 'NOT_TRUE' })

  async function written(comment?: string, reply?: string) {
    const orderId = await deliveredOrder()
    const id = (await review(orderId, { rating: 1, comment })).body.item.id as string
    const { scope } = await people()
    if (reply) await internal('put', `/${id}/reply`).send({ ...scope, branchIds: scope.branchId, text: reply })
    return { orderId, id }
  }
  const shopReviews = async () => (await request(app).get(`/api/public/shops/${(await people()).shopId}/reviews?limit=50`)).body

  it('waits for the admin once, however often the same people report it', async () => {
    const mail = vi.spyOn(mailer, 'sendMail').mockResolvedValue(undefined as never)
    const { id } = await written('You are all thieves', 'Thank you')
    const { scope } = await people()
    expect((await request(app).post(`/api/reviews/${id}/report`).send({ reason: 'RUDE' })).status).toBe(401)
    expect((await report(id, 'BORING')).status).toBe(400)
    expect((await report(id)).status).toBe(200)
    expect((await report(id)).status).toBe(200)
    expect((await shopReport(id, { ...scope, branchIds: scope.branchId })).status).toBe(200)
    expect((await shopReport(id, { organizationId: 'someone-else' })).status).toBe(404)
    expect((await report('nothing')).status).toBe(404)

    expect(await mine(id)).toMatchObject([
      { comment: 'You are all thieves', reply: 'Thank you', rating: 1, reports: [{ from: 'CUSTOMER', reason: 'Rude or hateful' }, { from: 'SHOP', reason: 'Not true or an advert' }] },
    ])
    const subjects = new Set(mail.mock.calls.map(([sent]) => sent.subject))
    expect([...subjects].filter((subject) => subject.includes('was reported'))).toHaveLength(1)
    mail.mockRestore()
  })

  it('loses its words but not its stars', async () => {
    const { orderId, id } = await written('My neighbour lives at 12 Rose Lane', 'Sorry')
    const before = (await shopReviews()).meta
    await report(id, 'PRIVATE')
    expect((await decide(id, 'REMOVE_WORDS')).status).toBe(200)

    const after = await shopReviews()
    expect(after.items.find((item: { id: string }) => item.id === id)).toMatchObject({ rating: 1, comment: null, shopReply: null })
    expect(after.meta).toMatchObject({ reviewCount: before.reviewCount, averageRating: before.averageRating })
    expect(JSON.stringify(after)).not.toContain('Rose Lane')
    expect((await order(orderId)).review).toMatchObject({ rating: 1, comment: null, wordsRemoved: true })
    expect(await mine(id)).toEqual([])
  })

  it('can stay, or lose only the answer of a rude shop', async () => {
    const { id } = await written('The milk was sour', 'Then go somewhere else, idiot')
    await report(id)
    await decide(id, 'REMOVE_ANSWER')
    expect((await shopReviews()).items.find((item: { id: string }) => item.id === id)).toMatchObject({ comment: 'The milk was sour', shopReply: null })

    // The same person can't bring it back to the admin again and again; somebody else can.
    await report(id)
    expect(await mine(id)).toEqual([])
    await report(id, 'OTHER', (await registerVerifiedCustomer()).accessToken)
    expect(await mine(id)).toHaveLength(1)
    await decide(id, 'KEEP')
    expect((await shopReviews()).items.find((item: { id: string }) => item.id === id)).toMatchObject({ comment: 'The milk was sour' })
    expect(await mine(id)).toEqual([])
  })

  it('with only stars has nothing to report', async () => {
    const { id } = await written()
    expect((await report(id)).status).toBe(200)
    expect(await mine(id)).toEqual([])
  })
})
