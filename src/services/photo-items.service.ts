/**
 * Photo items: things a customer adds to their cart by photographing them. They are ordinary
 * `OrderItem` rows (`photoStatus` set, no catalog product) that start with no price. The shop
 * prices them in NearCart-Inventory, the customer accepts or removes each one, and only accepted
 * lines count towards the bill. The shop's copy is authoritative; this mirrors it.
 */
import env from '../config/env'
import prisma from '../lib/prisma'
import { createHttpError } from '../utils/httpError'

const PHOTO_STORE_PRODUCT_ID = 'photo'
const DEFAULT_PHOTO_ITEM_NAME = 'Item from your photo'

interface PhotoItemInput {
  note?: string | null
  quantity: number
  photos: string[]
}

interface BridgePhotoLine {
  lineId: string
  unitPrice: number | null
  quantity: number
  status: 'WAITING' | 'PRICED' | 'UNAVAILABLE' | 'ACCEPTED' | 'DECLINED'
}

interface BridgePhotoItems {
  state: 'AWAITING_SHOP' | 'AWAITING_CUSTOMER' | 'ANSWERED'
  lines: BridgePhotoLine[]
}

/** Only photos this customer uploaded through us may be attached to an order. */
function assertOwnPhotoUrls(customerUserId: string, items: PhotoItemInput[]): void {
  assertOwnPhotos(customerUserId, items.flatMap((item) => item.photos))
}

function assertOwnPhotos(customerUserId: string, urls: string[], issueOrderId?: string): string[] {
  const scoped: string[] = []
  for (const url of urls) {
    if (issueOrderId && isOwnPhotoUrl(customerUserId, url, issueOrderId)) {
      scoped.push(url)
    } else if (!isOwnPhotoUrl(customerUserId, url)) {
      throw createHttpError(400, 'One of the photos could not be used. Please add it again.', {
        code: 'INVALID_ORDER_PHOTO',
      })
    }
  }
  return scoped
}

// Matched against the parsed path, start to end: looking for the folder name anywhere in the string
// would accept it in a query string, after `..`, or inside a Cloudinary "fetch another site" link.
function isOwnPhotoUrl(customerUserId: string, value: string, issueOrderId?: string): boolean {
  let url: URL

  try {
    url = new URL(value)
  } catch {
    return false
  }

  if (url.href !== value || url.origin !== 'https://res.cloudinary.com' || url.search || url.hash || url.username) {
    return false
  }

  const [root, cloud, type, delivery, ...rest] = url.pathname.split('/')
  if (root !== '' || cloud !== env.cloudinaryCloudName || type !== 'image') return false
  if (delivery !== 'upload' && !(issueOrderId && delivery === 'authenticated')) return false
  if (/^v\d+$/.test(rest[0] ?? '')) rest.shift()

  const folder = [
    ...env.cloudinaryUploadFolder.split('/').filter(Boolean),
    issueOrderId ? 'issue-photos' : 'order-photos',
  ]
  const [owner, ...tail] = rest.slice(folder.length)
  if (owner?.toLowerCase() !== customerUserId.toLowerCase()) return false
  if (issueOrderId && tail.shift()?.toLowerCase() !== issueOrderId.toLowerCase()) return false
  const [file, ...extra] = tail
  return (
    extra.length === 0 &&
    folder.every((segment, index) => rest[index] === segment) &&
    /^[\w.-]+$/.test(file ?? '')
  )
}

function photoOrderItemCreates(items: PhotoItemInput[]) {
  return items.map((item) => ({
    storeProductId: PHOTO_STORE_PRODUCT_ID,
    name: item.note?.trim() || DEFAULT_PHOTO_ITEM_NAME,
    image: item.photos[0],
    price: 0,
    quantity: item.quantity,
    lineTotal: 0,
    photoUrls: JSON.stringify(item.photos),
    photoStatus: 'WAITING',
  }))
}

function parsePhotoUrls(value: string | null | undefined): string[] {
  if (!value) return []

  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((url): url is string => typeof url === 'string') : []
  } catch {
    return []
  }
}

/** The photo lines of an order, as the bridge wants them (`lineId` = our OrderItem id). */
function toBridgePhotoItems(
  items: Array<{ id: string; name: string; quantity: number; photoUrls: string | null }>,
) {
  return items
    .filter((item) => item.photoUrls)
    .map((item) => ({
      lineId: item.id,
      note: item.name === DEFAULT_PHOTO_ITEM_NAME ? null : item.name,
      quantity: item.quantity,
      photos: parsePhotoUrls(item.photoUrls),
    }))
}

function asBridgePhotoItems(value: unknown): BridgePhotoItems | null {
  const candidate = value as BridgePhotoItems | null | undefined

  if (!candidate || typeof candidate !== 'object' || !Array.isArray(candidate.lines)) {
    return null
  }

  return candidate
}

/**
 * Mirrors the shop's photo lines onto this order and re-derives the bill. Safe to call any number
 * of times with the same data. Returns true when something changed.
 */
async function applyPhotoLines(orderId: string, value: unknown): Promise<boolean> {
  const photoItems = asBridgePhotoItems(value)
  if (!photoItems) return false

  return prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({ where: { id: orderId }, include: { items: true } })
    if (!order) return false

    const lines = new Map(photoItems.lines.map((line) => [line.lineId, line]))
    let changed = false
    let subtotal = 0

    for (const item of order.items) {
      const line = item.photoStatus ? lines.get(item.id) : undefined

      if (!line) {
        subtotal += item.lineTotal
        continue
      }

      // The answered states never go back to an earlier one (a late, stale read must not undo it).
      const answered = item.photoStatus === 'ACCEPTED' || item.photoStatus === 'DECLINED'
      const status = answered && (line.status === 'WAITING' || line.status === 'PRICED') ? item.photoStatus! : line.status
      const price = status === 'PRICED' || status === 'ACCEPTED' ? (line.unitPrice ?? item.price) : 0
      const lineTotal = status === 'ACCEPTED' ? price * item.quantity : 0
      subtotal += lineTotal

      if (status !== item.photoStatus || price !== item.price || lineTotal !== item.lineTotal) {
        changed = true
        await tx.orderItem.update({ where: { id: item.id }, data: { photoStatus: status, price, lineTotal } })
      }
    }

    if (changed) {
      await tx.order.update({
        where: { id: orderId },
        data: {
          subtotal,
          totalAmount: Math.max(
            0,
            subtotal + order.deliveryFee + order.weatherSurchargeFee + order.platformFee - order.discountAmount,
          ),
        },
      })
    }

    return changed
  })
}

export {
  assertOwnPhotos,
  applyPhotoLines,
  assertOwnPhotoUrls,
  parsePhotoUrls,
  photoOrderItemCreates,
  toBridgePhotoItems,
}
export type { BridgePhotoItems, PhotoItemInput }
