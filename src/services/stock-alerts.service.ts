import prisma from '../lib/prisma'
import { createHttpError } from '../utils/httpError'
import { buildMeta } from '../utils/response'
import { getShopTodayStatus, isShopOpenNow } from '../utils/shop-availability'
import { checkInventoryAvailability } from './inventory-client.service'
import { getMappedPublicShop, PUBLIC_SHOP_WHERE } from './public-storefront.service'
import { sendPushToCustomer } from './push-notification.service'

/**
 * "Tell me when it's back": a customer taps it on a sold-out item, and gets one push once the shop
 * has it again and is open, so the tap leads to something they can order right away.
 */

const MAX_PER_CUSTOMER = 50
/** After this nobody is still waiting for that packet of biscuits. */
const MAX_AGE_DAYS = 60
const MAX_ALERTS_PER_RUN = 1000
/** Items per availability check. */
const ITEMS_PER_CHECK = 50

interface StockAlertInput {
  shopId: string
  productId: string
  variantId: string
}

/** The variants this customer waits for; the apps only need to know which buttons are on. */
async function listStockAlerts(userId: string) {
  const alerts = await prisma.stockAlert.findMany({ where: { userId }, select: { variantId: true } })
  return { item: { variantIds: alerts.map((alert) => alert.variantId) }, meta: buildMeta() }
}

async function addStockAlert(userId: string, input: StockAlertInput) {
  const shop = await getMappedPublicShop(input.shopId)
  const [stock, waiting] = await Promise.all([
    checkInventoryAvailability({
      organizationId: shop.inventoryOrganizationId!,
      branchId: shop.inventoryBranchId!,
      items: [{ productId: input.productId, variantId: input.variantId, quantity: 1 }],
    }),
    prisma.stockAlert.count({ where: { userId, variantId: { not: input.variantId } } }),
  ])
  const item = stock.items[0]

  if (!item || item.status === 'NOT_FOUND' || item.code === 'VARIANT_UNAVAILABLE') {
    throw createHttpError(404, 'The shop does not sell this item any more.')
  }
  if (item.availableQuantity > 0) {
    throw createHttpError(409, "It's back already. Refresh to add it to your cart.")
  }
  if (waiting >= MAX_PER_CUSTOMER) {
    throw createHttpError(400, `You are waiting for ${MAX_PER_CUSTOMER} items already. Take one back first.`)
  }

  const key = { userId, variantId: input.variantId }
  const where = { shopId: shop.id, productId: input.productId }
  await prisma.stockAlert.upsert({ where: { userId_variantId: key }, update: where, create: { ...key, ...where } })
  return { item: { variantId: input.variantId, isWaiting: true }, meta: buildMeta() }
}

async function removeStockAlert(userId: string, variantId: string) {
  await prisma.stockAlert.deleteMany({ where: { userId, variantId } })
  return { item: { variantId, isWaiting: false }, meta: buildMeta() }
}

function groupBy<T>(rows: T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const row of rows) groups.set(keyOf(row), [...(groups.get(keyOf(row)) ?? []), row])
  return groups
}

function joinNames([first, ...rest]: string[]): string {
  if (rest.length === 0) return `${first} is`
  if (rest.length === 1) return `${first} and ${rest[0]} are`
  return `${first} and ${rest.length} more items are`
}

/** Returns how many customers got a push. */
async function sendStockAlerts(now: Date = new Date()): Promise<number> {
  await prisma.stockAlert.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - MAX_AGE_DAYS * 86_400_000) } } })
  const alerts = await prisma.stockAlert.findMany({
    // Mapped to a live branch; the others wait until the shop is back on NearCart.
    where: { shop: { ...PUBLIC_SHOP_WHERE, inventoryOrganizationId: { not: null }, inventoryBranchId: { not: null } } },
    orderBy: { createdAt: 'asc' },
    take: MAX_ALERTS_PER_RUN,
    include: { shop: true },
  })

  let sent = 0

  for (const waiting of groupBy(alerts, (alert) => alert.shopId).values()) {
    const { shop } = waiting[0]
    if (getShopTodayStatus(shop, now) !== 'OPEN' || isShopOpenNow(shop, now) === false) continue

    try {
      sent += await tellCustomers(shop, waiting)
    } catch (error) {
      // The next run tries this shop again.
      console.warn(`[stock-alerts] Could not check ${shop.id}`, error instanceof Error ? error.message : error)
    }
  }

  return sent
}

type AlertWithShop = Awaited<ReturnType<typeof prisma.stockAlert.findMany<{ include: { shop: true } }>>>[number]

async function tellCustomers(shop: AlertWithShop['shop'], waiting: AlertWithShop[]): Promise<number> {
  const items = [...new Map(waiting.map(({ variantId, productId }) => [variantId, { productId, variantId, quantity: 1 }])).values()]
  const nameOfVariantInStock = new Map<string, string>()

  for (let start = 0; start < items.length; start += ITEMS_PER_CHECK) {
    const stock = await checkInventoryAvailability({
      organizationId: shop.inventoryOrganizationId!,
      branchId: shop.inventoryBranchId!,
      items: items.slice(start, start + ITEMS_PER_CHECK),
    })
    for (const item of stock.items) {
      if (item.status === 'VALID' && item.availableQuantity > 0 && item.variantId) {
        nameOfVariantInStock.set(item.variantId, item.product?.name ?? 'Your item')
      }
    }
  }

  const back = waiting.filter((alert) => nameOfVariantInStock.has(alert.variantId))
  let sent = 0

  for (const [userId, own] of groupBy(back, (alert) => alert.userId)) {
    // Deleted first, so nobody is told twice, also when two runs overlap.
    const { count } = await prisma.stockAlert.deleteMany({ where: { id: { in: own.map((alert) => alert.id) } } })
    if (count === 0) continue
    await sendPushToCustomer(userId, {
      title: 'Back in stock',
      body: `${joinNames(own.map((alert) => nameOfVariantInStock.get(alert.variantId)!))} back at ${shop.name}.`,
      data: { eventType: 'STOCK_BACK', shopSlug: shop.slug, shopName: shop.name },
    })
    sent += 1
  }

  return sent
}

export { addStockAlert, listStockAlerts, removeStockAlert, sendStockAlerts }
