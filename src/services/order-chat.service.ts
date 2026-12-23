/**
 * The customer's side of the chats about an order. NearCart-Inventory keeps them and all their
 * rules (modules/order-chat there), since shop and driver live there. This checks that the order is
 * the customer's, passes the call on, and alerts the customer when someone writes to them.
 */
import prisma from '../lib/prisma'
import { callForOrder, loadCustomerOrderTarget, type OrderTarget } from './inventory-order-proxy.service'
import { sendPushToCustomer } from './push-notification.service'

const CUSTOMER_SHOP = 'CUSTOMER_SHOP'

/** Only what is read here; everything else goes to the app as it came. */
interface ChatView {
  room: string
  kind: string
  name: string
}

/** The customer knows the shop by its NearCart name. */
const withShopName = (chat: ChatView, order: OrderTarget) => (chat.kind === CUSTOMER_SHOP ? { ...chat, name: order.shopName } : chat)

async function listOrderChats(orderId: string, userId: string) {
  const order = await loadCustomerOrderTarget(orderId, userId)
  if (!order.inventorySalesOrderId) return { items: [] }
  const { items } = await callForOrder<{ items: ChatView[] }>(order, 'chats')
  return { items: items.map((chat) => withShopName(chat, order)) }
}

async function readOrderChat(orderId: string, userId: string, room: string, query: { after?: number; before?: number }) {
  const order = await loadCustomerOrderTarget(orderId, userId)
  const page = await callForOrder<{ chat: ChatView }>(order, `chats/${encodeURIComponent(room)}/messages`, { query })
  return { ...page, chat: withShopName(page.chat, order) }
}

async function sendOrderChatMessage(orderId: string, userId: string, room: string, body: { clientMessageId: string; text: string }) {
  const order = await loadCustomerOrderTarget(orderId, userId)
  return { item: await callForOrder<unknown>(order, `chats/${encodeURIComponent(room)}/messages`, { method: 'POST', body }) }
}

async function markOrderChatRead(orderId: string, userId: string, room: string, body: { seq: number }) {
  const order = await loadCustomerOrderTarget(orderId, userId)
  return callForOrder<{ readSeq: number }>(order, `chats/${encodeURIComponent(room)}/read`, { method: 'POST', body })
}

export async function reportOrderChatMessage(orderId: string, userId: string, room: string, messageId: string, body: { reason: string }) {
  const order = await loadCustomerOrderTarget(orderId, userId)
  return { item: await callForOrder<{ id: string }>(order, `chats/${encodeURIComponent(room)}/messages/${encodeURIComponent(messageId)}/report`, { method: 'POST', body }) }
}

/** Keep the notification preview generic for devices that show it on the lock screen. */
async function notifyCustomerOfChatMessage(
  externalOrderId: string,
  chat: { room: string; senderName: string | null } | null | undefined,
) {
  const order = await prisma.order.findUnique({
    where: { id: externalOrderId },
    select: { id: true, customerUserId: true },
  })
  if (!order?.customerUserId || !chat) return
  await sendPushToCustomer(order.customerUserId, {
    title: 'New order message',
    body: 'Open NearCart to read and reply.',
    data: { orderId: order.id, eventType: 'CHAT_MESSAGE', chatRoom: chat.room },
    channelId: 'order_alert',
  })
}

export { listOrderChats, markOrderChatRead, notifyCustomerOfChatMessage, readOrderChat, sendOrderChatMessage }
