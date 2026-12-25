/**
 * Service-to-service variant of the shop owner's daily "open today" confirmation (see
 * `shop-owner.service.ts`'s `updateShopTodayStatus` + `utils/shop-availability.ts`).
 *
 * Real shop owners run their shop from the NearCart-Inventory "Partner" app, which only ever
 * talks to the Inventory backend — so Inventory proxies the switch here, addressing the shop by
 * the Inventory organization (and optionally branch) it's linked to rather than by NearCart's own
 * shop id / owner login. Authorisation (who in the org may flip it) is Inventory's job; this side
 * only trusts the shared internal token (`requireInternalServiceAuth`).
 */

import type { Prisma, Shop } from '@prisma/client'

import prisma from '../lib/prisma'
import { bumpShopDirectoryGeneration } from '../lib/cache'
import { createHttpError } from '../utils/httpError'
import { readPendingDetails } from '../utils/pending-shop-details'
import {
  getShopClosedInfo,
  getShopHoursText,
  getShopTodayStatus,
  isShopOpenNow,
  parseHolidays,
  parseWeeklyOffDays,
  plannedClosure,
  toShopBusinessDayKey,
} from '../utils/shop-availability'
import type { UpdateShopScheduleInput } from '../validation/shop-owner.validation'
import { buildShopTodayStatusData } from './shop-owner.service'

interface InternalShopScope {
  organizationId: string
  branchId?: string | undefined
}

interface InternalUpdateShopTodayStatusInput extends InternalShopScope {
  isOpen: boolean
  reason?: string | undefined
}

// A shop linked to the org with NO specific branch is the org's one storefront, so a
// branch-narrowed call still includes it — otherwise a Partner-app user with a branch filter
// active would be told "not listed" about a shop that plainly is.
function buildLinkedShopWhere(scope: InternalShopScope): Prisma.ShopWhereInput {
  return {
    inventoryOrganizationId: scope.organizationId,
    ...(scope.branchId
      ? { OR: [{ inventoryBranchId: scope.branchId }, { inventoryBranchId: null }] }
      : {}),
  }
}

function mapShopTodayStatusItem(shop: Shop) {
  const today = toShopBusinessDayKey(shop, new Date())
  const closed = getShopClosedInfo(shop)
  return {
    shopId: shop.id,
    name: shop.name,
    slug: shop.slug,
    inventoryBranchId: shop.inventoryBranchId,
    todayStatus: getShopTodayStatus(shop),
    isOpenToday: shop.isOpenToday,
    todayStatusReason: closed?.reason ?? shop.todayStatusReason,
    todayStatusUpdatedAt: shop.todayStatusUpdatedAt,
    openingTime: shop.openingTime,
    closingTime: shop.closingTime,
    // Whether customers can order at this moment, and if not, what they are told.
    takingOrders: getShopTodayStatus(shop) === 'OPEN' && isShopOpenNow(shop) !== false,
    openNote: closed?.note ?? null,
    closedKind: closed?.kind ?? null,
    hoursText: getShopHoursText(shop),
    breakStart: shop.breakStart,
    breakEnd: shop.breakEnd,
    weeklyOffDays: parseWeeklyOffDays(shop.weeklyOffDays),
    // Past ones only take up space.
    holidays: parseHolidays(shop.holidays).filter((holiday) => holiday.to >= today),
    pausedUntil: shop.pausedUntil && shop.pausedUntil > new Date() ? shop.pausedUntil : null,
    approvalStatus: shop.approvalStatus,
    updatedAt: shop.updatedAt,
    listingSyncedAt: shop.listingSyncedAt,
    // What customers don't see yet: 'name', 'address'.
    detailsWaiting: Object.keys(readPendingDetails(shop) ?? {}),
  }
}

async function findLinkedShops(scope: InternalShopScope): Promise<Shop[]> {
  return prisma.shop.findMany({
    where: buildLinkedShopWhere(scope),
    orderBy: { createdAt: 'asc' },
  })
}

async function listLinkedShopsTodayStatus(scope: InternalShopScope) {
  const shops = await findLinkedShops(scope)

  return { items: shops.map(mapShopTodayStatusItem) }
}

async function requireLinkedShops(scope: InternalShopScope): Promise<Shop[]> {
  const shops = await findLinkedShops(scope)

  if (shops.length === 0) {
    throw createHttpError(
      404,
      scope.branchId
        ? 'No NearCart shop is linked to this inventory organization and branch'
        : 'No NearCart shop is linked to this inventory organization',
      { code: 'SHOP_NOT_LINKED' },
    )
  }

  return shops
}

async function updateLinkedShopsTodayStatus(payload: InternalUpdateShopTodayStatusInput) {
  const shops = await requireLinkedShops(payload)

  const shopIds = shops.map((shop) => shop.id)

  // One `data` object for every matched shop so they all carry the identical timestamp.
  await prisma.shop.updateMany({
    where: { id: { in: shopIds } },
    data: buildShopTodayStatusData(payload),
  })

  // Same reason as the shop owner's own switch: today's flag is on every public shop card.
  bumpShopDirectoryGeneration()

  const updatedShops = await prisma.shop.findMany({
    where: { id: { in: shopIds } },
    orderBy: { createdAt: 'asc' },
  })

  return { items: updatedShops.map(mapShopTodayStatusItem) }
}

/** Break, days off, holidays and "no orders for 30 minutes". Only the fields sent are changed. */
async function updateLinkedShopsSchedule(payload: InternalShopScope & UpdateShopScheduleInput) {
  const shops = await requireLinkedShops(payload)
  const now = new Date()

  await prisma.$transaction(
    shops.map((shop) => {
      const next = {
        weeklyOffDays: payload.weeklyOffDays ? [...new Set(payload.weeklyOffDays)].sort().join(',') || null : shop.weeklyOffDays,
        holidays: payload.holidays ?? parseHolidays(shop.holidays),
      }
      const today = toShopBusinessDayKey(shop, now)
      const wasOff = plannedClosure(shop, today) != null
      const isOff = plannedClosure(next, today) != null
      return prisma.shop.update({
        where: { id: shop.id },
        data: {
          ...(payload.breakTime === undefined
            ? {}
            : { breakStart: payload.breakTime?.from ?? null, breakEnd: payload.breakTime?.to ?? null }),
          ...(payload.weeklyOffDays ? { weeklyOffDays: next.weeklyOffDays } : {}),
          ...(payload.holidays
            ? { holidays: next.holidays.filter((holiday) => holiday.to >= today) as unknown as Prisma.InputJsonValue }
            : {}),
          ...(payload.pauseMinutes === undefined
            ? {}
            : { pausedUntil: payload.pauseMinutes ? new Date(now.getTime() + payload.pauseMinutes * 60_000) : null }),
          // A day off that starts today closes a shop that was opened this morning.
          ...(isOff && !wasOff ? { isOpenToday: null, todayStatusReason: null, todayStatusUpdatedAt: null } : {}),
        },
      })
    }),
  )

  bumpShopDirectoryGeneration()

  const updatedShops = await findLinkedShops(payload)
  return { items: updatedShops.map(mapShopTodayStatusItem) }
}

export { updateLinkedShopsSchedule, listLinkedShopsTodayStatus, mapShopTodayStatusItem, updateLinkedShopsTodayStatus }
export type { InternalShopScope, InternalUpdateShopTodayStatusInput }
