/**
 * A shop that signs up in the Partner app gets its NearCart listing from here (owner's decision,
 * 2026-12-19). It starts PENDING: hidden from customers, waiting on the admin's approvals page.
 * Until this existed a new shop appeared nowhere on NearCart, not even to the admin.
 *
 * NearCart-Inventory calls this whenever the shop's Home screen finds no listing, or one older than
 * the shop's details — so it must be safe to repeat, also at the same moment.
 */
import { randomUUID } from 'node:crypto'

import { Prisma, type Shop } from '@prisma/client'

import { bumpShopDirectoryGeneration } from '../lib/cache'
import prisma from '../lib/prisma'
import { emailAdmins } from '../utils/admin-mail'
import { haversineDistanceKm } from '../utils/geo'
import { createHttpError } from '../utils/httpError'
import { hashPassword } from '../utils/password'
import { readPendingDetails, type PendingShopDetails } from '../utils/pending-shop-details'
import type { InternalShopListingInput } from '../validation/internal.validation'
import { mapShopTodayStatusItem } from './internal-shop-status.service'
import { generateUniqueShopSlug } from './shop-owner.service'

/** The owner signs in to the Partner app only; this account exists because a Shop needs one. */
const PARTNER_OWNER_EMAIL_DOMAIN = 'partner.nearcart.local'
/** Closer than this, the pin was only put in a better place. */
const MOVED_KM = 0.5

const partnerOwnerEmail = (organizationId: string) => `org-${organizationId.toLowerCase()}@${PARTNER_OWNER_EMAIL_DOMAIN}`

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
  const email = partnerOwnerEmail(input.organizationId)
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
  await emailAdmins(`New shop waiting: ${input.name}`, [
    `${input.name} (${input.category}) signed up and is waiting for your approval. Customers can't see it until then.`,
    `Owner: ${input.ownerName}, ${input.phone}`,
    `Address: ${[input.addressLine1, input.addressLine2, input.city, input.pincode].filter(Boolean).join(', ')}`,
    `On the map: https://www.google.com/maps?q=${input.latitude},${input.longitude}`,
    'Open Approvals in the NearCart admin pages to decide.',
  ])
}

async function emailAdminsAboutNewDetails(shop: Shop, { name, address }: PendingShopDetails): Promise<void> {
  await emailAdmins(`${shop.name} changed its details`, [
    `${shop.name} is on NearCart and wants to change this. Customers see the old details until you agree.`,
    ...(name ? [`New name: ${name}`] : []),
    ...(address
      ? [
          `New address: ${[address.addressLine1, address.addressLine2, address.city, address.pincode].filter(Boolean).join(', ')}`,
          `On the map: https://www.google.com/maps?q=${address.latitude},${address.longitude}`,
        ]
      : []),
    'Open Approvals in the NearCart admin pages to decide.',
  ])
}

async function saveInternalShopListing(input: InternalShopListingInput) {
  const contact = {
    phone: input.phone,
    email: input.email ?? null,
    fssaiNumber: input.fssaiNumber || null,
    gstin: input.gstin || null,
  }
  const address = {
    addressLine1: input.addressLine1,
    addressLine2: input.addressLine2 ?? null,
    city: input.city,
    pincode: input.pincode,
    latitude: input.latitude,
    longitude: input.longitude,
  }
  const listingSyncedAt = new Date()
  const details = {
    name: input.name,
    category: input.category,
    ...contact,
    ...address,
    logoImageUrl: input.logoImageUrl ?? null,
    listingSyncedAt,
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

  if (shop.inventoryBranchId !== input.branchId || shop.approvalStatus === 'REJECTED') {
    return { item: mapShopTodayStatusItem(shop) }
  }

  // While it waits, the admin must see the shop's latest details.
  if (shop.approvalStatus === 'PENDING') {
    return {
      item: mapShopTodayStatusItem(await prisma.shop.update({ where: { id: shop.id }, data: details })),
    }
  }

  // Approved: a new phone number, photo or a better pin must reach customers. But the admin approved
  // this shop at this place, so a new name or a real move waits for them.
  const moved =
    shop.latitude !== null &&
    shop.longitude !== null &&
    haversineDistanceKm(shop.latitude, shop.longitude, input.latitude, input.longitude) > MOVED_KM
  const waiting: PendingShopDetails = {
    ...(input.name === shop.name ? {} : { name: input.name }),
    ...(moved ? { address } : {}),
  }
  const nothingWaits = Object.keys(waiting).length === 0
  // The same request again keeps its answer: a refused name isn't asked about on every later edit.
  const isKnown = !nothingWaits && isSameRequest(shop, waiting)
  const updated = await prisma.shop.update({
    where: { id: shop.id },
    data: {
      ...contact,
      ...(moved ? {} : address),
      ...(input.logoImageUrl ? { logoImageUrl: input.logoImageUrl } : {}),
      ...(isKnown ? {} : { pendingDetails: nothingWaits ? Prisma.DbNull : { ...waiting } }),
      listingSyncedAt,
    },
  })
  bumpShopDirectoryGeneration()
  if (!nothingWaits && !isKnown) {
    void emailAdminsAboutNewDetails(shop, waiting).catch((error) =>
      console.warn(`[shop-listing] Could not email the admins about the new details of shop ${shop.id}`, error),
    )
  }
  return { item: mapShopTodayStatusItem(updated) }
}

function isSameRequest(shop: Shop, waiting: PendingShopDetails): boolean {
  const known = shop.pendingDetails as PendingShopDetails | null
  return JSON.stringify([known?.name, known?.address]) === JSON.stringify([waiting.name, waiting.address])
}

/** The admin's answer about a new name or a move. Null when nothing waits (any more). */
async function decidePendingDetails(shopId: string, approve: boolean): Promise<Shop | null> {
  const shop = await prisma.shop.findUnique({ where: { id: shopId } })
  if (!shop) throw createHttpError(404, 'Shop not found')
  const waiting = readPendingDetails(shop)
  if (!waiting) return null

  const updated = await prisma.shop.update({
    where: { id: shopId },
    data: approve
      ? { ...(waiting.name ? { name: waiting.name } : {}), ...waiting.address, pendingDetails: Prisma.DbNull }
      : { pendingDetails: { ...waiting, rejected: true } },
  })
  bumpShopDirectoryGeneration()
  return updated
}

/**
 * The only owner of a shop deletes their account. HIDDEN: customers can't see or order from it any
 * more. OPEN: the deletion didn't go through after all. GONE: the contact details go too; the row
 * stays, because past orders point to it.
 */
async function closeShopsOfOrganization(organizationId: string, state: 'HIDDEN' | 'OPEN' | 'GONE'): Promise<void> {
  const shops = await prisma.shop.findMany({ where: { inventoryOrganizationId: organizationId } })
  if (shops.length === 0) return
  const ids = shops.map((shop) => shop.id)

  if (state !== 'GONE') {
    await prisma.shop.updateMany({ where: { id: { in: ids } }, data: { isActive: state === 'OPEN' } })
    bumpShopDirectoryGeneration()
    return
  }

  await prisma.$transaction([
    prisma.shop.updateMany({
      where: { id: { in: ids } },
      data: { isActive: false, publicCatalogEnabled: false, phone: '', email: null, logoImageUrl: null, fssaiNumber: null, gstin: null, pendingDetails: Prisma.DbNull },
    }),
    // Closed while still waiting: nothing left for an admin to approve.
    prisma.shop.updateMany({ where: { id: { in: ids }, approvalStatus: 'PENDING' }, data: { approvalStatus: 'REJECTED' } }),
    prisma.user.updateMany({ where: { email: partnerOwnerEmail(organizationId) }, data: { fullName: 'Closed shop' } }),
  ])
  bumpShopDirectoryGeneration()
  void emailAdmins(`${shops[0]!.name} left NearCart`, [
    `The owner of ${shops.map((shop) => shop.name).join(', ')} deleted their account. Customers can't see the shop any more.`,
  ]).catch((error) => console.warn(`[shop-listing] Could not email the admins about closed shop ${ids[0]}`, error))
}

export { closeShopsOfOrganization, decidePendingDetails, saveInternalShopListing }
