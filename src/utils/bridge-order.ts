import { createHash } from 'node:crypto'

import type { Order } from '@prisma/client'

type AddressParts = Pick<
  Order,
  'deliveryAddressLine1' | 'deliveryAddressLine2' | 'area' | 'city' | 'pincode' | 'landmark'
>

/** The address as one line, as the shop and the driver read it. */
export function deliveryAddressLine(order: AddressParts): string {
  return [
    order.deliveryAddressLine1,
    order.deliveryAddressLine2,
    order.area,
    order.city,
    order.pincode,
    order.landmark && `Landmark: ${order.landmark}`,
  ].filter(Boolean).join(', ')
}

/** Tells shops "the same account again" without telling them which account. */
export function customerAccountKey(customerUserId: string): string {
  return createHash('sha256').update(`customer:${customerUserId}`).digest('hex')
}
