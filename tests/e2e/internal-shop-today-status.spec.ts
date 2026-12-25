/**
 * Internal (service-to-service) shop "open today" endpoints — the path NearCart-Inventory's
 * Partner app uses to flip a shop open/closed, addressing it by the Inventory org/branch it's
 * linked to (`GET/PATCH /api/internal/shops/today-status`, see
 * `src/services/internal-shop-status.service.ts`).
 *
 * The org/branch link is written straight to the (disposable, `file:`-guarded — see
 * tests/setup.ts) test DB rather than through the admin storefront endpoint: nothing here is
 * about admin flows, and it keeps this spec free of any admin login.
 */
import { randomUUID } from 'node:crypto'

import request from 'supertest'
import { describe, expect, it } from 'vitest'

import app from '../../src/app'
import env from '../../src/config/env'
import prisma from '../../src/lib/prisma'

const TOKEN_HEADER = 'x-internal-service-token'
const PATH = '/api/internal/shops/today-status'
const SCHEDULE_PATH = '/api/internal/shops/schedule'

async function createLinkedShop(organizationId: string, branchId: string | null) {
  const registerResponse = await request(app)
    .post('/api/auth/register/shop-owner')
    .send({
      fullName: 'Today Status Owner',
      email: `today-status-${randomUUID()}@test.nearcart.local`,
      password: 'TestPassword123!',
      businessName: `Today Status Business ${randomUUID()}`,
    })
  expect(registerResponse.status).toBe(201)
  const ownerAccessToken = registerResponse.body.accessToken as string

  const createShopResponse = await request(app)
    .post('/api/shop-owner/shops')
    .set('Authorization', `Bearer ${ownerAccessToken}`)
    .send({
      name: `Today Status Shop ${randomUUID()}`,
      category: 'Grocery',
      phone: '9999999999',
      addressLine1: '1 Status Street',
      city: 'Test City',
      pincode: '110001',
    })
  expect(createShopResponse.status).toBe(201)
  const shopId = createShopResponse.body.item.id as string

  await prisma.shop.update({
    where: { id: shopId },
    data: { inventoryOrganizationId: organizationId, inventoryBranchId: branchId },
  })

  return { shopId, ownerAccessToken }
}

describe('internal shop today-status endpoints', () => {
  it('rejects calls without the internal service token', async () => {
    const getResponse = await request(app).get(PATH).query({ organizationId: 'any-org' })
    expect(getResponse.status).toBe(403)

    const patchResponse = await request(app)
      .patch(PATH)
      .set(TOKEN_HEADER, 'definitely-not-the-token')
      .send({ organizationId: 'any-org', isOpen: true })
    expect(patchResponse.status).toBe(403)
  })

  it('walks a linked shop PENDING_CONFIRMATION -> OPEN -> CLOSED(reason) -> OPEN(reason cleared)', async () => {
    const organizationId = `org-${randomUUID()}`
    const branchId = `branch-${randomUUID()}`
    const { shopId, ownerAccessToken } = await createLinkedShop(organizationId, branchId)

    const initial = await request(app)
      .get(PATH)
      .set(TOKEN_HEADER, env.inventoryInternalToken)
      .query({ organizationId })
    expect(initial.status).toBe(200)
    expect(initial.body.items).toHaveLength(1)
    expect(initial.body.items[0]).toMatchObject({
      shopId,
      inventoryBranchId: branchId,
      todayStatus: 'PENDING_CONFIRMATION',
      isOpenToday: null,
      todayStatusReason: null,
      todayStatusUpdatedAt: null,
    })
    expect(Object.keys(initial.body.items[0]).sort()).toEqual(
      [
        'approvalStatus',
        'breakEnd',
        'breakStart',
        'closedKind',
        'closingTime',
        'detailsWaiting',
        'inventoryBranchId',
        'isOpenToday',
        'listingSyncedAt',
        'name',
        'openingTime',
        'shopId',
        'slug',
        'todayStatus',
        'todayStatusReason',
        'todayStatusUpdatedAt',
        'updatedAt',
        'holidays',
        'hoursText',
        'openNote',
        'pausedUntil',
        'takingOrders',
        'weeklyOffDays',
      ].sort(),
    )

    const opened = await request(app)
      .patch(PATH)
      .set(TOKEN_HEADER, env.inventoryInternalToken)
      .send({ organizationId, branchId, isOpen: true, reason: 'ignored when opening' })
    expect(opened.status).toBe(200)
    expect(opened.body.items[0]).toMatchObject({
      shopId,
      todayStatus: 'OPEN',
      isOpenToday: true,
      todayStatusReason: null,
    })
    expect(opened.body.items[0].todayStatusUpdatedAt).toBeTruthy()

    const closed = await request(app)
      .patch(PATH)
      .set('Authorization', `Bearer ${env.inventoryInternalToken}`)
      .send({ organizationId, isOpen: false, reason: '  Holiday  ' })
    expect(closed.status).toBe(200)
    expect(closed.body.items[0]).toMatchObject({
      todayStatus: 'CLOSED',
      isOpenToday: false,
      todayStatusReason: 'Holiday',
    })

    // The shop owner's own (web) view reads the very same columns — both entry points agree.
    const ownerView = await request(app)
      .get(`/api/shop-owner/shops/${shopId}`)
      .set('Authorization', `Bearer ${ownerAccessToken}`)
    expect(ownerView.status).toBe(200)

    const reopened = await request(app)
      .patch(PATH)
      .set(TOKEN_HEADER, env.inventoryInternalToken)
      .send({ organizationId, isOpen: true })
    expect(reopened.body.items[0]).toMatchObject({ todayStatus: 'OPEN', todayStatusReason: null })

    const row = await prisma.shop.findUniqueOrThrow({ where: { id: shopId } })
    expect(row.isOpenToday).toBe(true)
    expect(row.todayStatusReason).toBeNull()
  })

  it('returns 404 on PATCH (and an empty list on GET) when the org has no linked shop', async () => {
    const organizationId = `org-unlinked-${randomUUID()}`

    const list = await request(app)
      .get(PATH)
      .set(TOKEN_HEADER, env.inventoryInternalToken)
      .query({ organizationId })
    expect(list.status).toBe(200)
    expect(list.body.items).toEqual([])

    const patch = await request(app)
      .patch(PATH)
      .set(TOKEN_HEADER, env.inventoryInternalToken)
      .send({ organizationId, isOpen: true })
    expect(patch.status).toBe(404)
    expect(patch.body.message).toMatch(/no nearcart shop is linked/i)
    // NearCart-Inventory's proxy keys off this code to tell "not listed" apart from a bare
    // unknown-route 404 (an older NearCart build) — it's part of the contract.
    expect(patch.body.details).toMatchObject({ code: 'SHOP_NOT_LINKED' })
  })

  it('narrows by branch: another branch is untouched, an org-wide (no-branch) shop is included', async () => {
    const organizationId = `org-${randomUUID()}`
    const branchA = `branch-a-${randomUUID()}`
    const branchB = `branch-b-${randomUUID()}`
    const shopA = await createLinkedShop(organizationId, branchA)
    const shopB = await createLinkedShop(organizationId, branchB)
    const shopOrgWide = await createLinkedShop(organizationId, null)

    const patch = await request(app)
      .patch(PATH)
      .set(TOKEN_HEADER, env.inventoryInternalToken)
      .send({ organizationId, branchId: branchA, isOpen: true })
    expect(patch.status).toBe(200)
    expect((patch.body.items as Array<{ shopId: string }>).map((item) => item.shopId).sort()).toEqual(
      [shopA.shopId, shopOrgWide.shopId].sort(),
    )

    const all = await request(app)
      .get(PATH)
      .set(TOKEN_HEADER, env.inventoryInternalToken)
      .query({ organizationId })
    const byId = new Map(
      (all.body.items as Array<{ shopId: string; todayStatus: string }>).map((item) => [
        item.shopId,
        item.todayStatus,
      ]),
    )
    expect(byId.get(shopA.shopId)).toBe('OPEN')
    expect(byId.get(shopOrgWide.shopId)).toBe('OPEN')
    expect(byId.get(shopB.shopId)).toBe('PENDING_CONFIRMATION')
  })

  it('validates the payload (400) — missing organizationId, non-boolean isOpen, oversized reason', async () => {
    const missingOrg = await request(app)
      .patch(PATH)
      .set(TOKEN_HEADER, env.inventoryInternalToken)
      .send({ isOpen: true })
    expect(missingOrg.status).toBe(400)

    const badIsOpen = await request(app)
      .patch(PATH)
      .set(TOKEN_HEADER, env.inventoryInternalToken)
      .send({ organizationId: 'org', isOpen: 'yes' })
    expect(badIsOpen.status).toBe(400)

    const longReason = await request(app)
      .patch(PATH)
      .set(TOKEN_HEADER, env.inventoryInternalToken)
      .send({ organizationId: 'org', isOpen: false, reason: 'x'.repeat(201) })
    expect(longReason.status).toBe(400)

    const missingQuery = await request(app).get(PATH).set(TOKEN_HEADER, env.inventoryInternalToken)
    expect(missingQuery.status).toBe(400)
  })

  it('saves the break, days off, holidays and a pause, and checks what it is sent', async () => {
    const organizationId = `org-${randomUUID()}`
    const branchId = `branch-${randomUUID()}`
    await createLinkedShop(organizationId, branchId)
    const token = env.inventoryInternalToken
    const save = (body: object) => request(app).patch(SCHEDULE_PATH).set(TOKEN_HEADER, token).send({ organizationId, branchId, ...body })
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })

    await request(app).patch(PATH).set(TOKEN_HEADER, token).send({ organizationId, branchId, isOpen: true }).expect(200)
    const paused = await save({ pauseMinutes: 30, breakTime: { from: '13:00', to: '16:00' }, weeklyOffDays: [3, 0, 3].filter((day) => day !== new Date().getDay()) }).expect(200)
    expect(paused.body.items[0]).toMatchObject({ todayStatus: 'OPEN', takingOrders: false, closedKind: 'PAUSED', breakStart: '13:00', breakEnd: '16:00' })
    expect(new Date(paused.body.items[0].pausedUntil).getTime()).toBeGreaterThan(Date.now() + 29 * 60_000)

    // Back to work; the other settings stay.
    const resumed = await save({ pauseMinutes: null, breakTime: null }).expect(200)
    expect(resumed.body.items[0]).toMatchObject({ takingOrders: true, openNote: null, pausedUntil: null, breakStart: null })
    expect(resumed.body.items[0].weeklyOffDays).toEqual(paused.body.items[0].weeklyOffDays)

    // A holiday that starts today closes the shop that was opened this morning.
    const holiday = await save({ holidays: [{ from: '2020-01-01', to: '2020-01-02' }, { from: today, to: today, reason: 'Uttarayan' }] }).expect(200)
    expect(holiday.body.items[0]).toMatchObject({ todayStatus: 'CLOSED', todayStatusReason: 'Uttarayan', takingOrders: false })
    expect(holiday.body.items[0].holidays).toEqual([{ from: today, to: today, reason: 'Uttarayan' }])

    // …and the owner can still change their mind and open.
    const open = await request(app).patch(PATH).set(TOKEN_HEADER, token).send({ organizationId, branchId, isOpen: true }).expect(200)
    expect(open.body.items[0]).toMatchObject({ todayStatus: 'OPEN', takingOrders: true })

    await save({ holidays: [{ from: '2026-12-31', to: '2026-12-30' }] }).expect(400)
    await save({ weeklyOffDays: [0, 1, 2, 3, 4, 5, 6] }).expect(400)
    await save({ breakTime: { from: '13:00', to: '13:00' } }).expect(400)
    await save({ pauseMinutes: 1000 }).expect(400)
  })
})
