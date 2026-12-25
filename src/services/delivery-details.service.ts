import type { OrderStatus } from '@prisma/client'

import prisma from '../lib/prisma'
import { deliveryAddressLine } from '../utils/bridge-order'
import { createHttpError } from '../utils/httpError'
import { normalizeOptionalString } from '../utils/user'
import type { DeliveryDetailsInput } from '../validation/orders.validation'
import { writeAuditLog } from './audit.service'
import { updateInventoryDeliveryDetails } from './inventory-client.service'

const FINISHED: OrderStatus[] = ['DELIVERED', 'REJECTED', 'CANCELLED']

/**
 * The customer notices a wrong flat, landmark, phone or note while the order runs. The shop's side
 * hears it first: it tells the driver. The same correction goes to the other shops of the same
 * trip, and to the saved address when that still says what the order said.
 */
export async function updateOrderDeliveryDetails(orderId: string, customerUserId: string, input: DeliveryDetailsInput): Promise<void> {
  const order = await prisma.order.findFirst({ where: { id: orderId, customerUserId } })
  if (!order) throw createHttpError(404, 'Order not found')
  if (FINISHED.includes(order.status)) {
    throw createHttpError(409, 'This order is already finished, so its address can\'t be changed.', { code: 'ORDER_FINISHED' })
  }

  const address = {
    deliveryAddressLine1: input.deliveryAddressLine1,
    deliveryAddressLine2: normalizeOptionalString(input.deliveryAddressLine2),
    landmark: normalizeOptionalString(input.landmark),
  }
  const contact = { customerPhone: input.customerPhone, notes: normalizeOptionalString(input.notes) }

  const orders = order.checkoutGroupId
    ? await prisma.order.findMany({
        where: { customerUserId, checkoutGroupId: order.checkoutGroupId, status: { notIn: FINISHED } },
        include: { shop: { select: { inventoryOrganizationId: true } } },
      })
    : [{ ...order, shop: null }]

  for (const each of orders) {
    // Each shop keeps its own note.
    const notes = each.id === order.id ? contact.notes : each.notes
    const organizationId = each.shop?.inventoryOrganizationId ?? each.inventoryTargetOrganizationId
    if (each.inventorySalesOrderId && organizationId) {
      await updateInventoryDeliveryDetails({
        organizationId,
        externalOrderId: each.id,
        addressLine: deliveryAddressLine({ ...each, ...address }),
        phone: contact.customerPhone,
        notes,
      }).catch((error: { status?: number }) => {
        if (error.status === 409) {
          throw createHttpError(409, 'This order has just changed. Please open it again.', { code: 'ORDER_CHANGED' })
        }
        throw createHttpError(503, "We couldn't reach the shop just now. Please try again, or call the shop or the driver.", { code: 'SHOP_UNAVAILABLE' })
      })
    }
    await prisma.order.update({ where: { id: each.id }, data: { ...address, customerPhone: contact.customerPhone, notes } })
  }

  if (order.deliveryAddressId) {
    await prisma.address.updateMany({
      where: {
        id: order.deliveryAddressId,
        userId: customerUserId,
        line1: order.deliveryAddressLine1,
        line2: order.deliveryAddressLine2,
        landmark: order.landmark,
      },
      data: { line1: address.deliveryAddressLine1, line2: address.deliveryAddressLine2, landmark: address.landmark },
    })
  }

  await writeAuditLog({
    actorId: customerUserId,
    actorType: 'CUSTOMER',
    action: 'ORDER_DELIVERY_DETAILS',
    entityType: 'Order',
    entityId: order.id,
    before: { address: deliveryAddressLine(order), phone: order.customerPhone, notes: order.notes },
    after: { address: deliveryAddressLine({ ...order, ...address }), phone: contact.customerPhone, notes: contact.notes },
  })
}
