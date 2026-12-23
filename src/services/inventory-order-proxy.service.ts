/**
 * For what NearCart-Inventory keeps about a customer's order (chats, help). Checks that the order is
 * the customer's, passes the call on, and keeps the code of a refusal for the apps.
 */
import prisma from '../lib/prisma'
import type { HttpError } from '../types/http'
import { createHttpError } from '../utils/httpError'
import { callInventoryOrder, getInventoryUpstreamErrors } from './inventory-client.service'

async function loadCustomerOrderTarget(orderId: string, userId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      customerUserId: true,
      shopName: true,
      status: true,
      inventorySalesOrderId: true,
      inventoryTargetOrganizationId: true,
      shop: { select: { inventoryOrganizationId: true } },
    },
  })
  if (!order || order.customerUserId !== userId) throw createHttpError(404, 'Order not found')
  return { ...order, organizationId: order.inventoryTargetOrganizationId ?? order.shop?.inventoryOrganizationId ?? null }
}

type OrderTarget = Awaited<ReturnType<typeof loadCustomerOrderTarget>>

async function callForOrder<T>(
  order: OrderTarget,
  path: string,
  options: Parameters<typeof callInventoryOrder>[3] = {},
): Promise<T> {
  if (!order.inventorySalesOrderId || !order.organizationId) {
    throw createHttpError(409, "The shop doesn't have this order yet. Please try again in a moment.", { code: 'NOT_READY' })
  }
  try {
    return await callInventoryOrder<T>(order.organizationId, order.id, path, options)
  } catch (error) {
    // The apps word their message from the code (CHAT_CLOSED, ALREADY_REPORTED).
    const code = getInventoryUpstreamErrors(error)?.code
    if (typeof code === 'string') (error as HttpError).details = { code }
    throw error
  }
}

export { callForOrder, loadCustomerOrderTarget }
export type { OrderTarget }
