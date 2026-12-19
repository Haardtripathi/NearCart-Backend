/**
 * "Get help" with an order, the customer's side. What can be asked, the reports and who answers
 * them live in NearCart-Inventory (modules/order-help there); this passes the customer through,
 * makes sure the photos are their own, and alerts them when there is an answer.
 */
import prisma from '../lib/prisma'
import { callForOrder, loadCustomerOrderTarget, type OrderTarget } from './inventory-order-proxy.service'
import { assertOwnPhotos } from './photo-items.service'
import { sendPushToCustomer } from './push-notification.service'

interface CaseView {
  order: { shopName: string }
}

/** The customer knows the shop, and the order, by what NearCart shows. */
const forCustomer = (item: CaseView, order: OrderTarget) => ({
  ...item,
  order: { ...item.order, id: order.id, shopName: order.shopName },
})

async function getOrderHelp(orderId: string, userId: string) {
  const order = await loadCustomerOrderTarget(orderId, userId)
  // The shop doesn't have the order yet: nothing to ask about, and no reason for an error screen.
  if (!order.inventorySalesOrderId) return { orderNumber: null, answers: [], topics: [], items: [], cases: [] }
  const help = await callForOrder<{ cases: CaseView[] }>(order, 'help')
  return { ...help, cases: help.cases.map((item) => forCustomer(item, order)) }
}

async function openOrderCase(orderId: string, userId: string, body: { photos: string[] }) {
  const order = await loadCustomerOrderTarget(orderId, userId)
  assertOwnPhotos(userId, body.photos)
  return { item: forCustomer(await callForOrder<CaseView>(order, 'help/cases', { method: 'POST', body }), order) }
}

async function actOnOrderCase(
  orderId: string,
  userId: string,
  caseId: string,
  action: 'messages' | 'accept' | 'ask-nearcart',
  body: object = {},
) {
  const order = await loadCustomerOrderTarget(orderId, userId)
  const path = `help/cases/${encodeURIComponent(caseId)}/${action}`
  return { item: forCustomer(await callForOrder<CaseView>(order, path, { method: 'POST', body }), order) }
}

async function notifyCustomerOfCaseUpdate(
  externalOrderId: string,
  orderCase: { id: string; fromShop: boolean } | null | undefined,
) {
  const order = await prisma.order.findUnique({
    where: { id: externalOrderId },
    select: { id: true, orderNumber: true, shopName: true, customerUserId: true },
  })
  if (!order?.customerUserId || !orderCase) return
  await sendPushToCustomer(order.customerUserId, {
    title: `${orderCase.fromShop ? order.shopName : 'NearCart'} answered your report`,
    body: `Order ${order.orderNumber}. Tap to read it.`,
    data: { orderId: order.id, eventType: 'CASE_UPDATE', caseId: orderCase.id },
    channelId: 'order_alert',
  })
}

export { actOnOrderCase, getOrderHelp, notifyCustomerOfCaseUpdate, openOrderCase }
