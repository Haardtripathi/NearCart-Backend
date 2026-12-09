/**
 * Daily "confirm you're open" sweep (`services/shop-open-reminder.service.ts`).
 *
 * The bridge call to NearCart-Inventory is mocked: what matters here is how many calls go out per
 * organization, which branches they name, and that a failed call is retried on the next tick.
 */
import { randomUUID } from 'node:crypto'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { kvDel } from '../../src/lib/kvStore'

import prisma from '../../src/lib/prisma'
import { createApprovedShop } from '../helpers/fixtures'

const sendReminder = vi.hoisted(() => vi.fn())

vi.mock('../../src/services/inventory-client.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/inventory-client.service')>()),
  sendInventoryShopOpenReminder: sendReminder,
}))

const { sendShopOpenReminders } = await import('../../src/services/shop-open-reminder.service')

function callsFor(organizationId: string) {
  return sendReminder.mock.calls
    .map(([input]) => input as { organizationId: string; branchIds?: string[] })
    .filter((input) => input.organizationId === organizationId)
}

beforeEach(() => {
  sendReminder.mockReset()
})

describe('shop-open reminder sweep', () => {
  it('sends one call per organization naming every unconfirmed branch, and retries after a failure', async () => {
    const organizationId = `org-${randomUUID()}`
    const branchA = `branch-a-${randomUUID()}`
    const branchB = `branch-b-${randomUUID()}`
    const shopA = await createApprovedShop()
    const shopB = await createApprovedShop()
    await prisma.shop.update({
      where: { id: shopA.shopId },
      data: { inventoryOrganizationId: organizationId, inventoryBranchId: branchA, todayStatusUpdatedAt: null, isOpenToday: null },
    })
    await prisma.shop.update({
      where: { id: shopB.shopId },
      data: { inventoryOrganizationId: organizationId, inventoryBranchId: branchB, todayStatusUpdatedAt: null, isOpenToday: null },
    })

    // Inventory unreachable: nothing is "used up" for today.
    sendReminder.mockRejectedValue(new Error('bridge down'))
    await sendShopOpenReminders()
    expect(callsFor(organizationId)).toHaveLength(1)

    sendReminder.mockReset()
    sendReminder.mockResolvedValue({ organizationId, notified: true })
    await sendShopOpenReminders()
    const calls = callsFor(organizationId)
    expect(calls).toHaveLength(1)
    expect([...(calls[0]!.branchIds ?? [])].sort()).toEqual([branchA, branchB].sort())

    // Already reminded today.
    sendReminder.mockClear()
    await sendShopOpenReminders()
    expect(callsFor(organizationId)).toHaveLength(0)
  })
  it('does not remind a shop twice in one day after a restart wipes the in-memory claim (no Redis)', async () => {
    const organizationId = `org-${randomUUID()}`
    const shop = await createApprovedShop()
    await prisma.shop.update({
      where: { id: shop.shopId },
      data: { inventoryOrganizationId: organizationId, inventoryBranchId: null, todayStatusUpdatedAt: null, isOpenToday: null },
    })

    sendReminder.mockResolvedValue({ organizationId, notified: true })
    await sendShopOpenReminders()
    expect(callsFor(organizationId)).toHaveLength(1)

    // Simulate the process restarting: the kv claim (process memory without Redis) is gone.
    const dayKey = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    await kvDel(`shop-open-reminder:${shop.shopId}:${dayKey}`)

    sendReminder.mockClear()
    await sendShopOpenReminders()
    expect(callsFor(organizationId)).toHaveLength(0)
    expect(
      await prisma.auditLog.count({ where: { entityType: 'SHOP_OPEN_REMINDER', entityId: `${shop.shopId}:${dayKey}` } }),
    ).toBe(1)
  })
})
