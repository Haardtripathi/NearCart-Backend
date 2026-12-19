/**
 * The customer's side of the chats about an order. NearCart-Inventory keeps them and all their
 * rules (modules/order-chat there), since shop and driver live there. This checks that the order is
 * the customer's, passes the call on, and alerts the customer when someone writes to them.
 */
import prisma from '../lib/prisma'
import type { HttpError } from '../types/http'
import { createHttpError } from '../utils/httpError'
import { callInventoryOrderChat, getInventoryUpstreamErrors } from './inventory-client.service'
import { sendPushToCustomer } from './push-notification.service'

const CUSTOMER_SHOP = 'CUSTOMER_SHOP'

/** Only what is read here; everything else goes to the app as it came. */
interface ChatView {
  room: string
  kind: string
  name: string
}

async function loadTarget(orderId: string, userId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      customerUserId: true,
      shopName: true,
      inventorySalesOrderId: true,
      inventoryTargetOrganizationId: true,
      shop: { select: { inventoryOrganizationId: true } },
    },
  })
  if (!order || order.customerUserId !== userId) throw createHttpError(404, 'Order not found')
  return { ...order, organizationId: order.inventoryTargetOrganizationId ?? order.shop?.inventoryOrganizationId ?? null }
}

type Target = Awaited<ReturnType<typeof loadTarget>>

async function call<T>(order: Target, path: string, options: Parameters<typeof callInventoryOrderChat>[3] = {}): Promise<T> {
  if (!order.inventorySalesOrderId || !order.organizationId) {
    throw createHttpError(409, "The shop doesn't have this order yet. Please try again in a moment.", { code: 'NOT_READY' })
  }
  try {
    return await callInventoryOrderChat<T>(order.organizationId, order.id, path, options)
  } catch (error) {
    // The apps word their message from the code (CHAT_CLOSED, TOO_MANY_MESSAGES).
    const code = getInventoryUpstreamErrors(error)?.code
    if (typeof code === 'string') (error as HttpError).details = { code }
    throw error
  }
}

/** The customer knows the shop by its NearCart name. */
const withShopName = (chat: ChatView, order: Target) => (chat.kind === CUSTOMER_SHOP ? { ...chat, name: order.shopName } : chat)

async function listOrderChats(orderId: string, userId: string) {
  const order = await loadTarget(orderId, userId)
  if (!order.inventorySalesOrderId) return { items: [] }
  const { items } = await call<{ items: ChatView[] }>(order, '')
  return { items: items.map((chat) => withShopName(chat, order)) }
}

async function readOrderChat(orderId: string, userId: string, room: string, query: { after?: number; before?: number }) {
  const order = await loadTarget(orderId, userId)
  const page = await call<{ chat: ChatView }>(order, `/${encodeURIComponent(room)}/messages`, { query })
  return { ...page, chat: withShopName(page.chat, order) }
}

async function sendOrderChatMessage(orderId: string, userId: string, room: string, body: { clientMessageId: string; text: string }) {
  const order = await loadTarget(orderId, userId)
  return { item: await call<unknown>(order, `/${encodeURIComponent(room)}/messages`, { method: 'POST', body }) }
}

async function markOrderChatRead(orderId: string, userId: string, room: string, body: { seq: number }) {
  const order = await loadTarget(orderId, userId)
  return call<{ readSeq: number }>(order, `/${encodeURIComponent(room)}/read`, { method: 'POST', body })
}

/** NearCart-Inventory reports a message from the shop or the driver. Says who, never what: it
 *  shows on a locked phone. */
async function notifyCustomerOfChatMessage(
  externalOrderId: string,
  chat: { room: string; senderName: string | null } | null | undefined,
) {
  const order = await prisma.order.findUnique({
    where: { id: externalOrderId },
    select: { id: true, orderNumber: true, shopName: true, customerUserId: true },
  })
  if (!order?.customerUserId || !chat) return
  await sendPushToCustomer(order.customerUserId, {
    title: `New message from ${chat.senderName ?? order.shopName}`,
    body: `Order ${order.orderNumber}. Tap to read and answer.`,
    data: { orderId: order.id, eventType: 'CHAT_MESSAGE', chatRoom: chat.room },
    channelId: 'order_alert',
  })
}

export { listOrderChats, markOrderChatRead, notifyCustomerOfChatMessage, readOrderChat, sendOrderChatMessage }
