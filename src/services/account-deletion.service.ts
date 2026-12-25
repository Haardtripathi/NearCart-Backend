import { randomUUID } from 'node:crypto'
import type { OrderStatus } from '@prisma/client'

import prisma from '../lib/prisma'
import { createHttpError } from '../utils/httpError'
import { hashPassword, verifyPassword } from '../utils/password'
import { buildMeta } from '../utils/response'

const OPEN_STATUSES: OrderStatus[] = ['PENDING_CONFIRMATION', 'ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP', 'OUT_FOR_DELIVERY']

/**
 * The customer deletes their own account (Google Play asks for this in the app). Sign-in details,
 * phone, addresses, favourites and everything used to send messages go at once. The row itself stays
 * without a name, because past orders and reviews point to it; the orders keep the name and address
 * they were delivered to, which the shops need for their accounts.
 */
async function deleteCustomerAccount(userId: string, password: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { passwordHash: true } })
  // Not 401: the apps read that as "signed out".
  if (!(await verifyPassword(password, user.passwordHash))) {
    throw createHttpError(403, 'That password is not right.')
  }
  if (await prisma.order.count({ where: { customerUserId: userId, status: { in: OPEN_STATUSES } } })) {
    throw createHttpError(409, 'You have an order on the way. You can delete your account once it has arrived or been cancelled.')
  }

  await prisma.$transaction([
    prisma.user.update({
      where: { id: userId },
      data: {
        fullName: 'NearCart customer',
        // Frees the real address and number for a new account.
        email: `deleted-${userId}@deleted.invalid`,
        phone: null,
        passwordHash: await hashPassword(randomUUID()),
        isActive: false,
        isVerified: false,
      },
    }),
    prisma.address.deleteMany({ where: { userId } }),
    prisma.deviceToken.deleteMany({ where: { ownerId: userId } }),
    prisma.favoriteShop.deleteMany({ where: { userId } }),
    prisma.stockAlert.deleteMany({ where: { userId } }),
    prisma.searchMiss.deleteMany({ where: { userId } }),
    prisma.areaRequest.deleteMany({ where: { userId } }),
    prisma.orderHelpDraft.deleteMany({ where: { userId } }),
    prisma.refreshToken.deleteMany({ where: { userId } }),
  ])

  return { item: { isDeleted: true }, meta: buildMeta() }
}

export { deleteCustomerAccount }
