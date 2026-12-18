/** The three things a customer can do with "Add more items". See add-items.service.ts. */
import { randomUUID } from 'node:crypto'

import env from '../config/env'
import prisma from '../lib/prisma'
import { createHttpError } from '../utils/httpError'
import type { OrderAddItemsInput } from '../validation/orders.validation'
import { applyAddedItems, wasApplied, type AddedLine } from './add-items.service'
import {
  getInventoryUpstreamErrors,
  updateInventoryAddItems,
  type InventoryAddItemsAction,
} from './inventory-client.service'
import { assertOrderAccessible, getOrderById, reconcileOrderWithInventory } from './orders.service'
import { getAuthoritativeCheckoutSnapshot } from './public-storefront.service'

type AccessContext = Parameters<typeof getOrderById>[1]

/** The tap itself travels for a moment; someone who pressed at 0:01 shouldn't be refused. */
const START_GRACE_MS = 5_000

const MESSAGES: Record<string, string> = {
  SHOP_STARTED: 'The shop has already answered this order, so items can no longer be added.',
  ALREADY_USED: 'You can add items to an order only once.',
  TIME_UP: 'Time is up for adding items. Your order is with the shop as you placed it.',
  WAITING_FOR_CUSTOMER: 'The shop has a question about this order. Please answer it first.',
  PRICE_CHANGED: 'A price just changed. Please check the items and try again.',
}

const refuse = (code: string) => createHttpError(409, MESSAGES[code] ?? MESSAGES.SHOP_STARTED!, { code })

async function loadOrder(orderId: string, accessContext: AccessContext) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: true, shop: true, review: true },
  })
  if (!order) throw createHttpError(404, 'Order not found')
  assertOrderAccessible(order, accessContext)
  return order
}

type LoadedOrder = Awaited<ReturnType<typeof loadOrder>>

async function tellShop(order: LoadedOrder, action: InventoryAddItemsAction) {
  const organizationId = order.inventoryTargetOrganizationId ?? order.shop?.inventoryOrganizationId
  if (!order.inventorySalesOrderId || !organizationId) {
    // Not with the shop yet (the push is still being retried): there is nothing to hold there.
    throw createHttpError(409, 'Items cannot be added to this order right now.', { code: 'NOT_READY' })
  }
  try {
    return await updateInventoryAddItems({ organizationId, externalOrderId: order.id, action })
  } catch (error) {
    const code = getInventoryUpstreamErrors(error)?.code
    if (typeof code === 'string') throw refuse(code)
    console.warn(
      `[NearKart] Add items (${action.action}) failed for order ${order.orderNumber}:`,
      error instanceof Error ? error.message : error,
    )
    throw createHttpError(503, "We couldn't reach the shop just now. Please try again.", { code: 'SHOP_UNAVAILABLE' })
  }
}

async function startAddItems(orderId: string, accessContext: AccessContext) {
  const order = await loadOrder(orderId, accessContext)
  if (order.status !== 'PENDING_CONFIRMATION') throw refuse('SHOP_STARTED')
  const late = Date.now() > order.placedAt.getTime() + env.addItemsStartSeconds * 1000 + START_GRACE_MS
  // Already adding (the same tap again, or the app reopened): not a new start, so the minute is over.
  if (late && (await getOrderById(orderId, accessContext)).addItems?.state !== 'ADDING') throw refuse('TIME_UP')
  await tellShop(order, { action: 'start' })
  return getOrderById(orderId, accessContext)
}

async function cancelAddItems(orderId: string, accessContext: AccessContext) {
  await tellShop(await loadOrder(orderId, accessContext), { action: 'cancel' })
  return getOrderById(orderId, accessContext)
}

async function addOrderItems(orderId: string, accessContext: AccessContext, input: OrderAddItemsInput) {
  // Reading the shop's copy first also answers a retry of an add whose reply was lost.
  const { order } = await reconcileOrderWithInventory(await loadOrder(orderId, accessContext))
  if (await wasApplied(order.id, input.requestId)) return getOrderById(orderId, accessContext)
  if (order.status !== 'PENDING_CONFIRMATION') throw refuse('SHOP_STARTED')

  const isSame = (a: { productId: string; variantId: string | null }, b: { productId: string; variantId: string | null }) =>
    a.productId === b.productId && (a.variantId === b.variantId || !a.variantId || !b.variantId)
  const ordered = order.items
    .filter((item) => !item.photoStatus && item.inventoryProductId)
    .map((item) => ({ ...item, productId: item.inventoryProductId!, variantId: item.inventoryVariantId }))

  const wanted: Array<{ productId: string; variantId: string | null; quantity: number; expectedPrice?: number }> = []
  for (const item of input.items) {
    const next = { ...item, variantId: item.variantId || null }
    const same = wanted.find((other) => isSame(other, next))
    if (same) same.quantity += next.quantity
    else wanted.push(next)
  }
  const alreadyOrdered = wanted.map((item) =>
    ordered.filter((other) => isSame(other, item)).reduce((sum, other) => sum + other.quantity, 0),
  )

  // Stock has to cover what is already on the order as well, not just the extra ones.
  const snapshot = await getAuthoritativeCheckoutSnapshot({
    shopId: order.shopId,
    latitude: order.latitude,
    longitude: order.longitude,
    items: wanted.map((item, index) => ({ ...item, quantity: item.quantity + alreadyOrdered[index]! })),
  })

  const lines: AddedLine[] = snapshot.appliedItems.map((item, index) => {
    const price = item.price ?? 0
    const variantId = item.variantId ?? null
    const sameLine = ordered.find(
      (other) => other.price === price && isSame(other, { productId: item.productId, variantId }),
    )
    return {
      itemId: sameLine?.id ?? randomUUID(),
      inventoryProductId: item.productId,
      inventoryVariantId: variantId,
      quantity: wanted[index]!.quantity,
      unitPrice: price,
      display: {
        name: item.name ?? null,
        brand: item.brand?.name ?? null,
        size: item.packSize ?? null,
        unitLabel: item.unitLabel ?? null,
        image: item.image ?? null,
        mrp: item.mrp ?? null,
      },
    }
  })

  const reply = await tellShop(order, { action: 'add', requestId: input.requestId, lines })
  await applyAddedItems(order.id, reply.addItems)
  return getOrderById(orderId, accessContext)
}

export { addOrderItems, cancelAddItems, startAddItems }
