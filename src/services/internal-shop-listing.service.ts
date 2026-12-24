/**
 * A shop that signs up in the Partner app gets its NearCart listing from here (owner's decision,
 * 2026-12-19). It starts PENDING: hidden from customers, waiting on the admin's approvals page.
 * Until this existed a new shop appeared nowhere on NearCart, not even to the admin.
 *
 * NearCart-Inventory calls this whenever the shop's Home screen finds no listing, or a waiting one
 * older than the branch details — so it must be safe to repeat, also at the same moment.
 */
import { randomUUID } from 'node:crypto'

import { sendMail } from '../config/mailer'
import prisma from '../lib/prisma'
import { hashPassword } from '../utils/password'
import type { InternalShopListingInput } from '../validation/internal.validation'
import { mapShopTodayStatusItem } from './internal-shop-status.service'
import { generateUniqueShopSlug } from './shop-owner.service'

/** The owner signs in to the Partner app only; this account exists because a Shop needs one. */
const PARTNER_OWNER_EMAIL_DOMAIN = 'partner.nearcart.local'

async function createOrFind<T>(find: () => Promise<T | null>, create: () => Promise<T>): Promise<T> {
  const existing = await find()
  if (existing) return existing

  try {
    return await create()
  } catch (error) {
    // Two calls at once (the app and the website both open): the other one created it.
    const winner = await find()
    if (winner) return winner
    throw error
  }
}

async function findOrCreateOwnerProfileId(input: InternalShopListingInput): Promise<string> {
  const email = `org-${input.organizationId.toLowerCase()}@${PARTNER_OWNER_EMAIL_DOMAIN}`
  const find = () => prisma.shopOwnerProfile.findFirst({ where: { user: { email } } })

  const profile = await createOrFind(find, async () =>
    prisma.shopOwnerProfile.create({
      data: {
        businessName: input.businessName,
        user: {
          create: {
            fullName: input.ownerName,
            email,
            passwordHash: await hashPassword(randomUUID()),
            role: 'SHOP_OWNER',
            isActive: false,
          },
        },
      },
    }),
  )

  return profile.id
}

/** The shop waits, hidden from customers, until an admin looks at it: tell them it is there. */
async function emailAdminsAboutWaitingShop(input: InternalShopListingInput): Promise<void> {
  const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true }, select: { email: true } })
  const lines = [
    `${input.name} (${input.category}) signed up and is waiting for your approval. Customers can't see it until then.`,
    `Owner: ${input.ownerName}, ${input.phone}`,
    `Address: ${[input.addressLine1, input.addressLine2, input.city, input.pincode].filter(Boolean).join(', ')}`,
    `On the map: https://www.google.com/maps?q=${input.latitude},${input.longitude}`,
    'Open Approvals in the NearCart admin pages to decide.',
  ]
  const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  for (const admin of admins) {
    await sendMail({
      to: admin.email,
      subject: `New shop waiting: ${input.name}`,
      text: lines.join('\n\n'),
      html: lines.map((line) => `<p>${escape(line)}</p>`).join(''),
    })
  }
}

async function saveInternalShopListing(input: InternalShopListingInput) {
  const details = {
    name: input.name,
    category: input.category,
    phone: input.phone,
    email: input.email ?? null,
    addressLine1: input.addressLine1,
    addressLine2: input.addressLine2 ?? null,
    city: input.city,
    pincode: input.pincode,
    latitude: input.latitude,
    longitude: input.longitude,
    logoImageUrl: input.logoImageUrl ?? null,
  }
  const linked = {
    inventoryOrganizationId: input.organizationId,
    OR: [{ inventoryBranchId: input.branchId }, { inventoryBranchId: null }],
  }

  let isNew = false
  const shop = await createOrFind(
    () => prisma.shop.findFirst({ where: linked, orderBy: { createdAt: 'asc' } }),
    async () => {
      const ownerProfileId = await findOrCreateOwnerProfileId(input)
      const created = await prisma.shop.create({
        data: {
          ...details,
          // One id per branch, so two calls at once cannot list the same shop twice.
          id: `inv-${input.branchId}`,
          ownerProfileId,
          slug: await generateUniqueShopSlug(input.name),
          inventoryOrganizationId: input.organizationId,
          inventoryBranchId: input.branchId,
          publicCatalogEnabled: true,
          approvalStatus: 'PENDING',
          memberships: { create: { ownerProfileId, role: 'OWNER' } },
        },
      })
      isNew = true
      return created
    },
  )
  if (isNew) {
    void emailAdminsAboutWaitingShop(input).catch((error) =>
      console.warn(`[shop-listing] Could not email the admins about shop ${shop.id}`, error),
    )
  }

  // While it waits, the admin must see the shop's latest details. After the decision the listing
  // is the admin's: a later edit in the Partner app must not change an approved shop by itself.
  if (shop.approvalStatus === 'PENDING' && shop.inventoryBranchId === input.branchId) {
    return {
      item: mapShopTodayStatusItem(await prisma.shop.update({ where: { id: shop.id }, data: details })),
    }
  }

  return { item: mapShopTodayStatusItem(shop) }
}

export { saveInternalShopListing }
