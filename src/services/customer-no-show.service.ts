import env from '../config/env'
import prisma from '../lib/prisma'
import { createHttpError } from '../utils/httpError'

/**
 * Orders are paid in cash at the door, so an order nobody takes costs the shop its packing and the
 * driver the trip. Somebody who does it again and again waits before ordering again.
 */
const WINDOW_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

export const REJECTION_REASON_AUDIT_ACTION = 'ORDER_REJECTION_REASON'

/** The customer's own doing. A wrong pin or a broken scooter isn't counted. */
const CUSTOMER_FAULTS = new Set(['CUSTOMER_UNREACHABLE', 'CUSTOMER_REFUSED'])

function failureCodeOf(afterJson: string | null): string | null {
  try {
    return (JSON.parse(afterJson ?? 'null') as { failureCode?: string } | null)?.failureCode ?? null
  } catch {
    return null
  }
}

export async function assertCustomerTakesOrders(customerUserId: string): Promise<void> {
  const limit = env.customerNoShowLimit
  if (limit === 0) return

  const cancelled = await prisma.order.findMany({
    where: { customerUserId, status: 'CANCELLED', placedAt: { gte: new Date(Date.now() - WINDOW_DAYS * DAY_MS) } },
    select: { id: true, placedAt: true },
    orderBy: { placedAt: 'desc' },
    take: 100,
  })
  if (cancelled.length < limit) return

  const reasons = await prisma.auditLog.findMany({
    where: { entityType: 'Order', action: REJECTION_REASON_AUDIT_ACTION, entityId: { in: cancelled.map((order) => order.id) } },
    select: { entityId: true, afterJson: true },
  })
  const atFault = new Set(reasons.filter((row) => CUSTOMER_FAULTS.has(failureCodeOf(row.afterJson) ?? '')).map((row) => row.entityId))
  const notTaken = cancelled.filter((order) => atFault.has(order.id))
  if (notTaken.length < limit) return

  // Free again once the oldest of the last `limit` orders falls out of the window.
  const until = new Date(notTaken[limit - 1]!.placedAt.getTime() + WINDOW_DAYS * DAY_MS)
  const day = until.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' })
  throw createHttpError(
    403,
    `${notTaken.length} of your orders came back because nobody took them at the door. You can order again from ${day}. If this is a mistake, please write to us from Help.`,
    { code: 'TOO_MANY_ORDERS_NOT_TAKEN', until: until.toISOString() },
  )
}
