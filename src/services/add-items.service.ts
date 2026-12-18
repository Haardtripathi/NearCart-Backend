/**
 * "Add more items": for one minute after checkout the customer can reopen the order, once, to add
 * what they forgot. NearCart-Inventory owns the state (the shop is told to wait, and its copy of
 * the order is the one that gets packed); this mirrors the added lines onto our order.
 */
import env from '../config/env'
import prisma from '../lib/prisma'

interface AddedLine {
  /** Our own OrderItem id: an existing line that grows, or the id of the new one. */
  itemId: string
  inventoryProductId: string
  inventoryVariantId: string | null
  quantity: number
  unitPrice: number
  display?: {
    name?: string | null
    brand?: string | null
    size?: string | null
    unitLabel?: string | null
    image?: string | null
    mrp?: number | null
  }
}

interface BridgeAddItems {
  state: 'OPEN' | 'ADDED' | 'CLOSED'
  until: string
  requestId?: string
  lines?: AddedLine[]
  addedTotal?: number
}

/** What the customer's order screen shows; null = nothing to offer. */
type AddItemsView =
  | { state: 'AVAILABLE' | 'ADDING'; secondsLeft: number }
  | { state: 'ADDED'; addedTotal: number }
  | null

function asBridgeAddItems(value: unknown): BridgeAddItems | null {
  const candidate = value as Partial<BridgeAddItems> | null | undefined
  return candidate && typeof candidate === 'object' && candidate.state && candidate.until
    ? (candidate as BridgeAddItems)
    : null
}

const auditId = (requestId: string) => `add_items_${requestId}`

async function wasApplied(orderId: string, requestId: string): Promise<boolean> {
  const row = await prisma.auditLog.findUnique({ where: { id: auditId(requestId) }, select: { entityId: true } })
  return row?.entityId === orderId
}

/**
 * Puts the added lines on our order and raises the bill by their price (the delivery fee stays).
 * Runs on the reply to the add and on every later read of the shop's copy, so a lost reply is
 * repaired by the next one. The audit row with a fixed id is what makes it happen only once.
 * Returns true when something changed.
 */
async function applyAddedItems(orderId: string, value: unknown): Promise<boolean> {
  const info = asBridgeAddItems(value)
  if (info?.state !== 'ADDED' || !info.requestId || !info.lines?.length) return false
  const { requestId, lines } = info
  if (await wasApplied(orderId, requestId)) return false

  try {
    await prisma.$transaction(async (tx) => {
      await tx.auditLog.create({
        data: {
          id: auditId(requestId),
          actorType: 'CUSTOMER',
          action: 'ORDER_ITEMS_ADDED',
          entityType: 'Order',
          entityId: orderId,
          afterJson: JSON.stringify(lines),
        },
      })
      const existing = new Set(
        (await tx.orderItem.findMany({ where: { orderId }, select: { id: true } })).map((item) => item.id),
      )
      let added = 0

      for (const line of lines) {
        const lineTotal = line.quantity * line.unitPrice
        added += lineTotal

        if (existing.has(line.itemId)) {
          await tx.orderItem.update({
            where: { id: line.itemId },
            data: { quantity: { increment: line.quantity }, lineTotal: { increment: lineTotal } },
          })
          continue
        }
        await tx.orderItem.create({
          data: {
            id: line.itemId,
            orderId,
            storeProductId: line.inventoryProductId,
            inventoryProductId: line.inventoryProductId,
            inventoryVariantId: line.inventoryVariantId,
            name: line.display?.name ?? 'Catalog item',
            brand: line.display?.brand ?? null,
            size: line.display?.size ?? null,
            unitLabel: line.display?.unitLabel ?? null,
            image: line.display?.image ?? null,
            price: line.unitPrice,
            mrp: line.display?.mrp ?? null,
            quantity: line.quantity,
            lineTotal,
          },
        })
      }

      await tx.order.update({
        where: { id: orderId },
        data: { subtotal: { increment: added }, totalAmount: { increment: added } },
      })
    })
    return true
  } catch (error) {
    // Two reads at once: the other one wrote the audit row first and did the work.
    if (await wasApplied(orderId, requestId)) return true
    throw error
  }
}

/** `value` undefined = the shop's side could not be read just now, so nothing is offered. */
function buildAddItemsView(
  order: { status: string; placedAt: Date; inventorySalesOrderId: string | null; items: Array<{ photoStatus: string | null }> },
  value: unknown,
  hasOpenQuestion: boolean,
): AddItemsView {
  const info = asBridgeAddItems(value)
  if (info?.state === 'ADDED') return { state: 'ADDED', addedTotal: info.addedTotal ?? 0 }
  if (order.status !== 'PENDING_CONFIRMATION') return null

  const secondsUntil = (time: number) => Math.ceil((time - Date.now()) / 1000)

  if (info?.state === 'OPEN') {
    const secondsLeft = secondsUntil(new Date(info.until).getTime())
    return secondsLeft > 0 ? { state: 'ADDING', secondsLeft } : null
  }
  if (info || value === undefined || hasOpenQuestion || !order.inventorySalesOrderId) return null
  if (order.items.some((item) => item.photoStatus === 'PRICED')) return null

  const secondsLeft = secondsUntil(order.placedAt.getTime() + env.addItemsStartSeconds * 1000)
  return secondsLeft > 0 ? { state: 'AVAILABLE', secondsLeft } : null
}

export { applyAddedItems, buildAddItemsView, wasApplied, type AddedLine, type AddItemsView }
