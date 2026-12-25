import { createHash, randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import type { Order, OrderStatus, Shop, UserRole } from '@prisma/client'

import prisma from '../lib/prisma'
import { kvDel, kvSetNx } from '../lib/kvStore'
import { writeAuditLog } from './audit.service'
import { assertCustomerTakesOrders, REJECTION_REASON_AUDIT_ACTION } from './customer-no-show.service'
import { resolveCouponForCheckout, recordCouponRedemption } from './coupon.service'
import { getDeliveryEtaMinutes } from './delivery-eta.service'
import {
  // awardLoyaltyPointsForOrder, — LOYALTY DISABLED 2026-09-26 (owner)
  getLoyaltyRedemptionForOrder,
  recordLoyaltyRedemption,
  resolveLoyaltyRedemptionForCheckout,
} from './loyalty.service'
import { applyAddedItems, buildAddItemsView } from './add-items.service'
import { getAuthoritativeCheckoutSnapshot } from './public-storefront.service'
import {
  applyPhotoLines,
  assertOwnPhotoUrls,
  photoOrderItemCreates,
  toBridgePhotoItems,
  type BridgePhotoItems,
} from './photo-items.service'
import { assertOrdersNotPaused } from './service-notices.service'
import { sendPushToCustomer } from './push-notification.service'
import {
  cancelSalesOrderInInventory,
  getInventorySalesOrderStatus,
  getInventoryUpstreamErrors,
  pushSalesOrderToInventory,
  respondToInventoryPartialFulfilment,
  respondToInventoryPhotoItems,
} from './inventory-client.service'
import type {
  InventoryPartialFulfilment,
  InventoryTakenOff,
  InventoryRoadView,
  InventorySalesOrderStatusResponse,
  PushSalesOrderPayment,
} from './inventory-client.service'
import { createHttpError } from '../utils/httpError'
import { customerAccountKey, deliveryAddressLine } from '../utils/bridge-order'
import { assertWithinServiceArea } from '../utils/geo'
import { mapOrder } from '../utils/serializers'
import { SHOP_HOURS_SELECT, assertDeliverySlot, assertShopIsOpenToday, deliveryWindowText, getShopTodayStatus, shopAnswersAt } from '../utils/shop-availability'
import { normalizeOptionalString } from '../utils/user'
import type { CheckoutPayloadInput } from '../validation/orders.validation'

interface CreateOrderOptions {
  customerUserId: string
}

interface OrderAccessContext {
  userId: string
  role: UserRole
  shopOwnerProfileId?: string | null
}

/**
 * NearCart-Inventory `SalesOrderStatus` -> NearCart `OrderStatus` mapping.
 *
 *   DRAFT / PENDING     -> PENDING_CONFIRMATION
 *   CONFIRMED           -> ACCEPTED
 *   READY               -> READY_FOR_PICKUP
 *   OUT_FOR_DELIVERY    -> OUT_FOR_DELIVERY
 *   DELIVERED           -> DELIVERED
 *   REJECTED            -> REJECTED
 *   CANCELLED           -> CANCELLED
 *   RETURNED            -> CANCELLED (the driver couldn't hand it over and took
 *                          it back to the shop: nothing received, nothing due)
 *
 * Unknown/unrecognized values fall back to `null` (no local status change)
 * rather than guessing, so an unexpected value from the bridge never
 * silently corrupts local order state.
 */
function mapInventorySalesOrderStatus(
  inventoryStatus: string,
): OrderStatus | null {
  switch (inventoryStatus) {
    case 'DRAFT':
    case 'PENDING':
      return 'PENDING_CONFIRMATION'
    case 'CONFIRMED':
      return 'ACCEPTED'
    case 'READY':
      return 'READY_FOR_PICKUP'
    case 'OUT_FOR_DELIVERY':
      return 'OUT_FOR_DELIVERY'
    case 'DELIVERED':
      return 'DELIVERED'
    case 'REJECTED':
      return 'REJECTED'
    case 'CANCELLED':
    case 'RETURNED':
      return 'CANCELLED'
    default:
      return null
  }
}

/**
 * Critical bug found via live adversarial testing 2026-08-08: this used to compute the next
 * sequence number as `COUNT(today's orders) + 1`. That's only correct as long as the sequence
 * has zero gaps — and a gap is exactly what the order-number race below (see
 * `isOrderNumberConflict`'s doc comment) produces the moment a losing transaction's number gets
 * "spent" without a row ever landing for it (the losing attempt's computed number was never
 * inserted, but once ANY other transaction goes on to claim a higher number, the count of rows
 * permanently undercounts relative to the highest number actually in use). Once that happens,
 * `COUNT + 1` recomputes the SAME already-taken number on every subsequent attempt forever —
 * confirmed live: after a handful of concurrent test checkouts produced one such gap, EVERY
 * following checkout attempt failed with the exact same `UNIQUE constraint failed:
 * Order.orderNumber` error, including purely sequential, non-concurrent ones, because the count
 * never moves even though the true highest order number keeps climbing. This wasn't a rare edge
 * case — it reproduced on the very first bit of concurrent checkout traffic and then wedged
 * checkout for the rest of the day.
 *
 * Fix: derive the next number from `MAX(today's order numbers) + 1` instead of a count. This is
 * self-healing regardless of how many gaps already exist — it always continues from the true
 * highest number in use, so a gap can never cause a permanent collision again. (True same-instant
 * collisions between two transactions computing the same "next" number at once can still happen
 * — that's what `createOrderTransactionWithRetry`'s retry-with-backoff above is for — but that's
 * now a genuine one-off race, not a self-reinforcing stuck state.)
 */
async function createOrderNumber(
  transaction: Prisma.TransactionClient,
  placedAt: Date,
): Promise<string> {
  // The day in India: in UTC, orders before 05:30 carried yesterday's date.
  const datePrefix = placedAt.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).replaceAll('-', '')
  const orderNumberPrefix = `NC-${datePrefix}-`

  // The MAX is computed in SQLite rather than by pulling every one of today's order numbers over
  // the wire and reducing them in JS — checkout paid that transfer on every single order, so its
  // cost grew with the day's own order count. The range predicate (rather than a LIKE) lets the
  // unique index on `orderNumber` answer it as a bounded index scan.
  //
  // `CAST(... AS INTEGER)` keeps the original NUMERIC comparison, which a lexicographic MAX on
  // the string would not: the suffix is zero-padded to 4 digits, so past 9999 orders in one day
  // '10000' sorts BELOW '9999' as text and the sequence would silently restart into collisions.
  // A non-numeric suffix casts to 0 in SQLite, matching the old reduce's "ignore anything
  // unparseable, floor at 0" behaviour.
  const suffixStartIndex = orderNumberPrefix.length + 1
  // Highest code point, so the range covers every order number carrying today's prefix.
  const upperBound = `${orderNumberPrefix}\uffff`
  const rows = await transaction.$queryRaw<Array<{ maxSequence: number | bigint | null }>>`
    SELECT MAX(CAST(SUBSTR("orderNumber", ${suffixStartIndex}) AS INTEGER)) AS "maxSequence"
    FROM "Order"
    WHERE "orderNumber" >= ${orderNumberPrefix} AND "orderNumber" < ${upperBound}
  `

  const rawMaxSequence = Number(rows[0]?.maxSequence ?? 0)
  const highestSequence =
    Number.isFinite(rawMaxSequence) && rawMaxSequence > 0 ? Math.trunc(rawMaxSequence) : 0

  return `${orderNumberPrefix}${String(highestSequence + 1).padStart(4, '0')}`
}

async function resolveCustomerAddress(
  customerUserId: string,
  addressId: string | null,
) {
  if (!addressId) {
    return null
  }

  const address = await prisma.address.findFirst({
    where: {
      id: addressId,
      userId: customerUserId,
    },
  })

  if (!address) {
    throw createHttpError(404, 'Saved address not found')
  }

  return address
}

/**
 * Bug found via live end-to-end testing 2026-07-27: `CheckoutPage.tsx`'s "verify your email
 * before ordering" gate is UI-only — a curl'd `POST /orders` with a valid access token from an
 * unverified account went through to a real, inventory-synced order, 201 Created, no server-side
 * check anywhere in this function. Client-side gates are a UX nicety, never the actual
 * enforcement boundary; this closes that gap at the one place that actually matters.
 */
async function assertCustomerIsVerified(customerUserId: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: customerUserId },
    select: { isVerified: true },
  })

  if (!user?.isVerified) {
    throw createHttpError(
      403,
      'Please verify your email before placing an order.',
      { code: 'EMAIL_NOT_VERIFIED' },
    )
  }
}

// `assertShopIsOpenToday` moved to `../utils/shop-availability.ts` (imported above) so both
// this file's `createOrder` and `public-storefront.service.ts`'s `validatePublicCart` can share
// one implementation without a circular import between the two service modules — see that
// file's doc comment for the full rationale. Behavior is unchanged, only the location moved.

const MAX_ORDER_NUMBER_ATTEMPTS = 8

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * Bug found via live testing 2026-08-08 alongside the `isOrderNumberConflict` detection gap
 * above: even once conflicts are correctly detected, firing 4+ genuinely concurrent checkouts
 * (different customers, same shop, same instant) made EVERY one of them exhaust all retry
 * attempts and still fail — confirmed by instrumenting the retry loop live. Root cause: retrying
 * immediately with no delay keeps the competing requests in lockstep. Each round, all of them
 * recount at roughly the same moment (similar network latency to the DB), so a loser from round 1
 * doesn't just risk re-colliding with the original winner — it can just as easily re-collide with
 * one of the OTHER losers, who read the exact same stale count it did. Nothing about immediate
 * retry breaks that symmetry, so a big enough herd can stay synchronized for every attempt.
 * Full-jitter backoff (a random delay, capped and growing with attempt number, before recounting)
 * is the standard fix for exactly this shape of problem — it de-synchronizes the herd so
 * transactions naturally spread out across the retry window instead of re-bunching every round.
 */
function orderNumberRetryBackoffMs(attempt: number): number {
  const capMs = Math.min(25 * 2 ** (attempt - 1), 400)
  return Math.floor(Math.random() * capMs)
}

/**
 * `createOrderNumber` picks the next order number by counting today's existing orders, then
 * this same transaction inserts a row using that number — a classic count-then-insert race.
 * `Order.orderNumber` is `@unique` in the schema, so two checkouts landing in the same window
 * (ordinary concurrent traffic, not a rare corner case) can both count N existing orders, both
 * compute "...-000{N+1}", and one of the two transactions fails with a unique-constraint
 * violation that — left unhandled — surfaces as an opaque 500 to a customer whose order was
 * otherwise perfectly valid. Detects exactly that conflict (and only that one, not any other
 * unique-constraint failure the transaction might legitimately raise, e.g. a coupon race) so it
 * can be retried.
 */
/**
 * Bug found via live concurrent-checkout testing 2026-08-08: two customers racing this exact
 * order-number window produced a raw, unhandled `DriverAdapterError` (from
 * `@prisma/driver-adapter-utils`, thrown by `@prisma/adapter-libsql`) that surfaced straight to
 * the client as a 500 with the literal SQLite message ("SQLITE_CONSTRAINT: ... UNIQUE constraint
 * failed: Order.orderNumber") — for an order that was otherwise perfectly valid, exactly the
 * failure mode this whole retry mechanism exists to prevent. The `PrismaClientKnownRequestError`
 * / P2002 shape this function originally only checked for is what a unique-constraint violation
 * looks like when Prisma's error-translation layer gets to wrap it; empirically (confirmed via
 * the server log while reproducing this), a violation raised *inside* an interactive
 * `$transaction()` callback on this Prisma 7 + adapter-libsql combination sometimes bypasses that
 * translation entirely and comes through as the driver adapter's own untranslated error class
 * instead. Rather than importing `@prisma/driver-adapter-utils` just for an `instanceof` check
 * (an indirect dependency, not declared in this app's own package.json), this matches on the
 * error's own message text — which is present on both shapes and is the one part of this that's
 * stable across however Prisma chooses to wrap/not-wrap the underlying driver error next.
 */
function isOrderNumberUniqueConstraintMessage(message: string): boolean {
  return /unique constraint failed/i.test(message) && message.includes('orderNumber')
}

function isOrderNumberConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    // Prisma's P2002 `meta` shape is adapter-dependent, confirmed by triggering a real duplicate
    // insert against this app's actual `@prisma/adapter-libsql` setup while verifying this fix:
    // the field list is NOT under `meta.target` here (that's the vanilla-driver shape) — it's
    // nested under `meta.driverAdapterError.cause.constraint.fields`. Checking `target` alone
    // would silently never match on this adapter and this whole retry-on-conflict fix would be a
    // no-op. Both shapes are checked so this keeps working if the adapter/driver ever changes.
    const meta = error.meta as
      | { target?: unknown; driverAdapterError?: { cause?: { constraint?: { fields?: unknown } } } }
      | undefined

    const targetFields = Array.isArray(meta?.target) ? (meta?.target as unknown[]) : []
    const driverAdapterFields = Array.isArray(meta?.driverAdapterError?.cause?.constraint?.fields)
      ? (meta?.driverAdapterError?.cause?.constraint?.fields as unknown[])
      : []

    if ([...targetFields, ...driverAdapterFields].includes('orderNumber')) {
      return true
    }

    if (typeof error.message === 'string' && isOrderNumberUniqueConstraintMessage(error.message)) {
      return true
    }

    return false
  }

  // Fallback for the raw (untranslated) driver-adapter error shape described above — walk the
  // error's own message and, defensively, one level of `cause` (in case a future Prisma version
  // wraps it differently again), matching on text rather than a specific error class.
  if (error instanceof Error) {
    if (isOrderNumberUniqueConstraintMessage(error.message)) {
      return true
    }

    const cause = (error as { cause?: unknown }).cause

    if (
      cause &&
      typeof cause === 'object' &&
      'message' in cause &&
      typeof (cause as { message: unknown }).message === 'string' &&
      isOrderNumberUniqueConstraintMessage((cause as { message: string }).message)
    ) {
      return true
    }
  }

  return false
}

/**
 * Runs `createOrder`'s transaction, retrying from scratch (fresh order-number count included)
 * whenever it fails solely because of the order-number race described above. Safe to retry
 * blindly on that one conflict — nothing inside the transaction is committed until it succeeds,
 * so every side effect (coupon resolution, item rows) is cleanly redone. Any other error
 * (validation failure, coupon conflict, genuine DB problem) is rethrown immediately without
 * retrying.
 */
async function createOrderTransactionWithRetry(
  run: (transaction: Prisma.TransactionClient) => Promise<OrderWithItems>,
): Promise<OrderWithItems> {
  for (let attempt = 1; attempt <= MAX_ORDER_NUMBER_ATTEMPTS; attempt += 1) {
    try {
      return await prisma.$transaction(run)
    } catch (error) {
      if (isOrderNumberConflict(error) && attempt < MAX_ORDER_NUMBER_ATTEMPTS) {
        await sleep(orderNumberRetryBackoffMs(attempt))
        continue
      }

      throw error
    }
  }

  // Unreachable: the loop above always either returns or throws.
  throw new Error('Failed to create order after exhausting order-number retry attempts')
}

const CHECKOUT_LOCK_TTL_SECONDS = 15
const CHECKOUT_HANDOFF_WINDOW_MS = 10 * 60 * 1000

function checkoutLockKey(customerUserId: string): string {
  return `checkout-lock:${customerUserId}`
}

// The lock avoids duplicate work while a checkout is running. The persisted
// request ID also makes a retry safe after the lock has been released.
async function findCheckoutOrder(customerUserId: string, shopId: string, checkoutRequestId: string) {
  const shop = await prisma.shop.findFirst({
    where: { OR: [{ id: shopId }, { slug: shopId }] },
    select: { id: true },
  })
  if (!shop) return null
  return prisma.order.findUnique({
    where: {
      customerUserId_shopRecordId_checkoutRequestId: {
        customerUserId,
        shopRecordId: shop.id,
        checkoutRequestId,
      },
    },
    include: { items: true },
  })
}

async function getCheckoutRequest(customerUserId: string, shopId: string, checkoutRequestId: string) {
  const order = await findCheckoutOrder(customerUserId, shopId, checkoutRequestId)
  if (!order) return null
  // Returned whatever its status, unlike `createOrder`'s replay: the client has to tell a placed
  // order from one that was cancelled, by the customer or by anyone else.
  const loyaltyRedemption = await getLoyaltyRedemptionForOrder(order.id)
  return { ...mapOrder(order), loyaltyRedemption }
}

async function createOrder(
  payload: CheckoutPayloadInput,
  options: CreateOrderOptions,
) {
  // ONLINE PAYMENT DISABLED 2026-09-26 (owner): no payment gateway exists, so an ONLINE order was
  // created with nothing collected and stayed unpaid; PAY_ON_PICKUP made no sense for
  // delivery-only orders. Old app builds still offer both — tell them plainly. Remove to undo.
  if (payload.paymentMethod !== 'COD') {
    throw createHttpError(400, 'Only cash on delivery is available right now. Please choose Cash on delivery.', {
      code: 'PAYMENT_METHOD_UNAVAILABLE',
    })
  }

  const checkoutRequestId = payload.checkoutRequestId ?? payload.checkoutGroupId ?? null
  const findExisting = () => checkoutRequestId
    ? findCheckoutOrder(options.customerUserId, payload.shopId, checkoutRequestId)
    : null
  const existing = await findExisting()
  if (existing) return checkoutResult(existing)

  const lockAcquired = await kvSetNx(
    checkoutLockKey(options.customerUserId),
    '1',
    CHECKOUT_LOCK_TTL_SECONDS,
  )

  if (!lockAcquired) {
    throw createHttpError(
      409,
      "Your previous order is still being placed. Please wait a moment — check your orders before trying again.",
      { code: 'CHECKOUT_IN_PROGRESS' },
    )
  }

  try {
    const replay = await findExisting()
    if (replay) return checkoutResult(replay)
    return await createOrderLocked(payload, options, checkoutRequestId)
  } catch (error) {
    const replay = await findExisting()
    if (replay) return checkoutResult(replay)
    throw error
  } finally {
    await kvDel(checkoutLockKey(options.customerUserId))
  }
}

const CHECKOUT_GROUP_WINDOW_MS = 15 * 60 * 1000

/**
 * The id tying together the shops priced as ONE trip (each shop is its own POST /orders).
 * New clients generate one and send it with every shop's call. For older clients it is derived:
 * this customer's most recent grouped order, placed in the last 15 minutes to the same drop point,
 * from a shop in this same basket, lends its id; otherwise a fresh one is minted. Runs under the
 * per-customer checkout lock, so a basket's calls are sequential and can't race each other.
 * The caller supplies the priced cluster, not the whole basket. Separately priced trips must
 * not wait for each other's shops. Null for a standalone trip.
 */
async function resolveCheckoutGroupId(input: {
  customerUserId: string
  clientGroupId: string | null
  basketShopIds: string[] | null
  latitude: number | null
  longitude: number | null
  placedAt: Date
}): Promise<string | null> {
  const basket = [...new Set((input.basketShopIds ?? []).map((id) => id.trim()).filter(Boolean))]
  if (basket.length < 2) {
    return null
  }
  if (input.clientGroupId) {
    // Hash the full identity to fit the bridge's 64-character limit without truncating away
    // distinguishing client characters. A checkout can contain multiple separately priced trips.
    return createHash('sha256').update(JSON.stringify([
      input.customerUserId, input.clientGroupId, [...basket].sort(), input.latitude, input.longitude,
    ])).digest('hex')
  }

  const recent = await prisma.order.findFirst({
    where: {
      customerUserId: input.customerUserId,
      checkoutGroupId: { not: null },
      placedAt: { gte: new Date(input.placedAt.getTime() - CHECKOUT_GROUP_WINDOW_MS) },
      OR: [{ shopRecordId: { in: basket } }, { shopId: { in: basket } }],
      latitude: input.latitude,
      longitude: input.longitude,
    },
    orderBy: { placedAt: 'desc' },
    select: { checkoutGroupId: true },
  })

  return recent?.checkoutGroupId ?? `${input.customerUserId.slice(-8)}-${randomUUID()}`
}

/**
 * Product decision 2026-12-09: every order needs a pinned delivery location. A saved address
 * without coordinates used to skip the service-radius check entirely (`assertWithinServiceArea`
 * cannot measure a distance it doesn't have), so it could order from any shop in the city — and
 * the driver had no pin to ride to. A saved address must carry its own pin (the device's location
 * is no stand-in for it); an ad-hoc address must send one.
 */
function assertDeliveryLocationKnown(
  customerAddress: { id: string; label: string | null; latitude: number | null; longitude: number | null } | null,
  latitude: number | null,
  longitude: number | null,
): void {
  if (customerAddress && (customerAddress.latitude == null || customerAddress.longitude == null)) {
    throw createHttpError(
      400,
      `Your saved address${customerAddress.label ? ` "${customerAddress.label}"` : ''} has no map pin. Edit it and set the pin on the map so we can check the shop delivers there.`,
      { code: 'ADDRESS_LOCATION_REQUIRED', addressId: customerAddress.id },
    )
  }

  if (latitude == null || longitude == null) {
    throw createHttpError(
      400,
      'Please set your delivery location on the map so we can check the shop delivers there.',
      { code: 'DELIVERY_LOCATION_REQUIRED' },
    )
  }
}

async function createOrderLocked(
  payload: CheckoutPayloadInput,
  options: CreateOrderOptions,
  checkoutRequestId: string | null,
) {
  await assertCustomerIsVerified(options.customerUserId)
  await assertCustomerTakesOrders(options.customerUserId)

  const placedAt = new Date()
  const customerAddress = await resolveCustomerAddress(
    options.customerUserId,
    normalizeOptionalString(payload.addressId),
  )

  // Resolved before `getAuthoritativeCheckoutSnapshot` (not after, as before) so checkout's
  // delivery-fee distance calculation runs on the literal same coordinates as
  // `POST /public/cart/validate` — a second, divergent resolution here previously left checkout
  // silently unable to compute a distance-based fee even after cart-preview could. See the
  // 2026-08-09 price-drift bug fix for why single-sourcing this matters.
  const effectiveLatitude = customerAddress?.latitude ?? payload.latitude ?? null
  const effectiveLongitude =
    customerAddress?.longitude ?? payload.longitude ?? null

  assertDeliveryLocationKnown(customerAddress, effectiveLatitude, effectiveLongitude)

  const photoItems = payload.photoItems ?? []
  assertOwnPhotoUrls(options.customerUserId, photoItems)

  const checkoutSnapshot = await getAuthoritativeCheckoutSnapshot({
    shopId: payload.shopId,
    items: payload.items,
    latitude: effectiveLatitude,
    longitude: effectiveLongitude,
    // Multi-shop basket: this order's delivery fee is its share of ONE route covering every
    // nearby shop in the basket, re-derived server-side from these ids (never from any
    // client-supplied amount). Absent = exactly today's single-shop pricing.
    //
    // KNOWN, ACCEPTED EDGE — deliberately NOT compensated for: each shop's order is created
    // independently, so if one order in a clustered basket fails (or is later cancelled, or is
    // cut down by the shop's partial-fulfilment proposal), the orders that DID succeed keep the
    // shared cluster price for a trip that ends up carrying less than it was priced for. That
    // always favours the customer, and the difference is the same bounded subsidy clustering
    // already accepts. Item-level reductions never move the delivery fee either way — the driver
    // still makes the same ride (see `applyPartialFulfilmentToOrder`, which recomputes the total
    // from the stored `deliveryFee` rather than re-deriving it).
    basketShopIds: payload.basketShopIds ?? null,
    deliverySpeed: payload.deliverySpeed ?? null,
    deliverFrom: payload.deliverFrom ?? null,
  })
  const { shop } = checkoutSnapshot

  const checkoutGroupId = await resolveCheckoutGroupId({
    customerUserId: options.customerUserId,
    clientGroupId: payload.checkoutGroupId ?? null,
    basketShopIds: checkoutSnapshot.summary.deliveryCluster?.shopIds ?? null,
    latitude: effectiveLatitude,
    longitude: effectiveLongitude,
    placedAt,
  })

  const slot = payload.deliverFrom ? assertDeliverySlot(shop, payload.deliverFrom, placedAt) : null
  if (!slot) assertShopIsOpenToday(shop)

  // Photo items have no price yet, so the minimum can't be judged for an order that has them.
  if (
    photoItems.length === 0 &&
    shop.minimumOrderAmount > 0 &&
    checkoutSnapshot.summary.subtotal < shop.minimumOrderAmount
  ) {
    throw createHttpError(
      400,
      `Minimum order amount for ${shop.name} is ${shop.minimumOrderAmount}.`,
      {
        minimumOrderAmount: shop.minimumOrderAmount,
        subtotal: checkoutSnapshot.summary.subtotal,
      },
    )
  }

  assertWithinServiceArea(shop, effectiveLatitude, effectiveLongitude)
  await assertOrdersNotPaused([shop, { latitude: effectiveLatitude, longitude: effectiveLongitude }], slot?.from)

  // COUPONS DISABLED 2026-09-26 (owner): coupons are off — any code an (old) client still sends
  // is ignored, so no discount is applied and no redemption is recorded. Uncomment to bring back:
  // const normalizedCouponCode = normalizeOptionalString(payload.couponCode)
  const normalizedCouponCode: string | null = null

  const createdOrder = await createOrderTransactionWithRetry(async (transaction) => {
    const orderNumber = await createOrderNumber(transaction, placedAt)

    // Coupon resolution happens inside this same transaction, before the order row exists —
    // `resolveCouponForCheckout` only validates + computes the discount (it can't create the
    // `CouponRedemption` yet, since that has a required unique `orderId` FK). See
    // `recordCouponRedemption` below, called once the order row is created.
    let discountAmount = 0
    let resolvedCoupon: Awaited<ReturnType<typeof resolveCouponForCheckout>>['coupon'] | null = null

    if (normalizedCouponCode) {
      const resolution = await resolveCouponForCheckout(transaction, {
        userId: options.customerUserId,
        code: normalizedCouponCode,
        subtotal: checkoutSnapshot.summary.subtotal,
        preDiscountTotal: checkoutSnapshot.summary.totalAmount,
      })
      discountAmount = resolution.discountAmount
      resolvedCoupon = resolution.coupon
    }

    // New feature: loyalty-points redemption, resolved the same two-step way as the coupon
    // above it (resolve against a pre-order snapshot here, record against the real order once it
    // exists — see `recordLoyaltyRedemption` below). Stacks with a coupon rather than being
    // mutually exclusive with one; `resolveLoyaltyRedemptionForCheckout` clamps to whatever's
    // actually usable (balance + per-order cap) rather than erroring, so this is always safe to
    // call even when the request is stale or the customer has no points at all (resolves to 0).
    const loyaltyResolution = await resolveLoyaltyRedemptionForCheckout(transaction, {
      customerUserId: options.customerUserId,
      // LOYALTY DISABLED 2026-09-26 (owner): rewards are off — never redeem, whatever the client
      // sends. Restore `payload.useLoyaltyPoints ?? 0` to bring redemption back.
      requestedPoints: 0,
      subtotal: checkoutSnapshot.summary.subtotal,
    })
    const loyaltyDiscountAmount = loyaltyResolution.discountAmount

    const order = await transaction.order.create({
      data: {
        orderNumber,
        customerUserId: options.customerUserId,
        shopId: shop.slug,
        shopRecordId: shop.id,
        shopName: shop.name,
        status: 'PENDING_CONFIRMATION',
        inventorySyncStatus: 'PENDING',
        inventoryTargetOrganizationId: shop.inventoryOrganizationId,
        inventoryTargetBranchId: shop.inventoryBranchId,
        checkoutRequestId,
        paymentStatus: 'PENDING',
        customerName: payload.customerName.trim(),
        customerPhone: payload.customerPhone.trim(),
        customerEmail: normalizeOptionalString(payload.customerEmail),
        deliveryAddressId: customerAddress?.id ?? null,
        deliveryAddressLabel: customerAddress?.label ?? null,
        deliveryAddressLine1:
          customerAddress?.line1 ?? payload.deliveryAddressLine1.trim(),
        deliveryAddressLine2:
          customerAddress?.line2 ??
          normalizeOptionalString(payload.deliveryAddressLine2),
        city: customerAddress?.city ?? payload.city.trim(),
        area: customerAddress?.area ?? normalizeOptionalString(payload.area),
        pincode: customerAddress?.pincode ?? payload.pincode.trim(),
        landmark:
          customerAddress?.landmark ?? normalizeOptionalString(payload.landmark),
        latitude: effectiveLatitude,
        longitude: effectiveLongitude,
        notes: normalizeOptionalString(payload.notes),
        ifMissing: payload.ifMissing === 'SEND_REST' ? 'SEND_REST' : null,
        paysWith: payload.paysWith ?? null,
        deliverFrom: slot?.from ?? null,
        deliverUntil: slot?.until ?? null,
        paymentMethod: payload.paymentMethod,
        subtotal: checkoutSnapshot.summary.subtotal,
        deliveryFee: checkoutSnapshot.summary.deliveryFee,
        checkoutGroupId,
        // One shared trip with other shops of this checkout — NearCart-Inventory keeps these on
        // one driver and won't let a shop hand its part to its own driver.
        combinedDelivery: checkoutGroupId != null && checkoutSnapshot.summary.deliveryCluster != null,
        deliverySpeed: checkoutSnapshot.summary.deliverySpeed,
        saverDiscount:
          checkoutSnapshot.summary.deliverySpeed === 'SAVER' ? checkoutSnapshot.summary.saverDiscount : 0,
        weatherSurchargeFee: checkoutSnapshot.summary.weatherSurchargeFee,
        weatherCondition: checkoutSnapshot.summary.weatherCondition,
        platformFee: 0,
        couponCode: resolvedCoupon?.code ?? null,
        // Combined coupon + loyalty-points discount — `Order` has no separate column for the
        // loyalty portion (avoids a schema change for this), but it stays fully attributable via
        // the `LoyaltyLedgerEntry` row `recordLoyaltyRedemption` writes below (queried back out by
        // `getLoyaltyRedemptionForOrder` for the order-detail view / this response).
        discountAmount: discountAmount + loyaltyDiscountAmount,
        totalAmount: Math.max(
          0,
          checkoutSnapshot.summary.totalAmount - discountAmount - loyaltyDiscountAmount,
        ),
        createdAt: placedAt,
        placedAt,
        items: {
          create: [...checkoutSnapshot.appliedItems.map((item) => ({
            storeProductId: item.productId,
            inventoryProductId: item.productId,
            inventoryVariantId: item.variantId ?? null,
            name: item.name ?? 'Catalog item',
            brand: item.brand?.name ?? null,
            size: item.packSize ?? null,
            unitLabel: item.unitLabel ?? null,
            image: item.image ?? null,
            price: item.price ?? 0,
            mrp: item.mrp ?? null,
            quantity: item.quantity,
            lineTotal: (item.price ?? 0) * item.quantity,
          })), ...photoOrderItemCreates(photoItems)],
        },
      },
      include: {
        items: true,
      },
    })

    if (resolvedCoupon) {
      await recordCouponRedemption(transaction, {
        couponId: resolvedCoupon.id,
        userId: options.customerUserId,
        orderId: order.id,
        discountAmount,
        usageLimit: resolvedCoupon.usageLimit,
      })
    }

    if (loyaltyResolution.pointsToRedeem > 0) {
      await recordLoyaltyRedemption(transaction, {
        customerUserId: options.customerUserId,
        orderId: order.id,
        pointsToRedeem: loyaltyResolution.pointsToRedeem,
      })
    }

    return order
  })

  await writeAuditLog({
    actorId: options.customerUserId,
    actorType: 'CUSTOMER',
    action: 'ORDER_CREATE',
    entityType: 'Order',
    entityId: createdOrder.id,
    before: null,
    after: {
      status: createdOrder.status,
      orderNumber: createdOrder.orderNumber,
      shopId: createdOrder.shopId,
      totalAmount: createdOrder.totalAmount,
    },
  })

  const orderWithSyncState = await syncOrderToInventoryBridge(
    createdOrder,
    shop,
  )

  return checkoutResult(orderWithSyncState)
}

/** What NearCart-Inventory answers for a customer the shop has blocked. */
const SHOP_BLOCKED_CUSTOMER = "doesn't take orders from this customer"

async function checkoutResult(order: OrderWithItems) {
  if (order.status === 'CANCELLED') {
    throw createHttpError(
      409,
      // The shop took this customer off its list: trying again won't help, another shop will.
      order.inventorySyncError?.includes(SHOP_BLOCKED_CUSTOMER)
        ? `${order.shopName} can't take orders from you. Please order from another shop.`
        : `${order.shopName} couldn't accept this order. Please review your cart and try again.`,
      { code: 'SHOP_REFUSED_ORDER', orderId: order.id },
    )
  }

  const loyaltyRedemption = await getLoyaltyRedemptionForOrder(order.id)
  return { ...mapOrder(order), loyaltyRedemption }
}

type OrderWithItems = Prisma.OrderGetPayload<{ include: { items: true } }>
type OrderWithRelations = Prisma.OrderGetPayload<{
  include: { items: true; shop: true; review: true }
}>

/**
 * Pushes a just-created Order into the NearCart-Inventory marketplace
 * bridge as a `SalesOrder` (source=APP). Failures here are logged and
 * recorded on the order (`inventorySyncStatus: 'FAILED'`) but never thrown
 * — a customer's order must exist locally regardless of whether the shop's
 * back-office system could be reached at that instant. The `FAILED` flag is
 * what a retry job (not implemented here) would poll for.
 */
/**
 * The money facts pushed to NearCart-Inventory alongside a SalesOrder (`payment` on the bridge
 * payload). Inventory's own `SalesOrder.total` is goods value only, so this block is the ONLY way
 * the shop (Partner app) and the driver learn what the customer actually owes — before it existed
 * a 360 + 74 delivery fee COD order told the driver to collect 360, and an order's payment method
 * never reached either app at all. Every amount is whole rupees straight off the `Order` row (its
 * money columns are `Int` rupees, the same unit as the `items[].unitPrice` sent next to this), so
 * the figures here are byte-identical to what the customer saw at checkout:
 *   amountPayable (= Order.totalAmount)
 *     = itemTotal + deliveryFee + weatherSurchargeFee + platformFee - discountTotal, floored at 0.
 * `platformFee` has no line of its own in the contract, so it is folded into `deliveryFee` to keep
 * that identity true for the shop's bill summary (it is always 0 today — see `createOrder`).
 * Exported for tests.
 */
function buildInventoryPaymentPayload(
  order: Pick<
    OrderWithItems,
    | 'paymentMethod'
    | 'paymentStatus'
    | 'subtotal'
    | 'deliveryFee'
    | 'weatherSurchargeFee'
    | 'platformFee'
    | 'discountAmount'
    | 'couponCode'
    | 'totalAmount'
  >,
  loyaltyDiscount?: number | null,
): PushSalesOrderPayment {
  return {
    method: order.paymentMethod,
    status: order.paymentStatus,
    itemTotal: order.subtotal,
    deliveryFee: order.deliveryFee + order.platformFee,
    ...(order.weatherSurchargeFee > 0
      ? { weatherSurchargeFee: order.weatherSurchargeFee }
      : {}),
    discountTotal: order.discountAmount,
    ...(loyaltyDiscount && loyaltyDiscount > 0 ? { loyaltyDiscount } : {}),
    ...(order.couponCode ? { couponCode: order.couponCode } : {}),
    amountPayable: order.totalAmount,
    currency: 'INR',
  }
}

async function syncOrderToInventoryBridge(
  createdOrder: OrderWithItems,
  shop: Pick<Shop, 'inventoryOrganizationId' | 'inventoryBranchId' | keyof typeof SHOP_HOURS_SELECT>,
): Promise<OrderWithItems> {
  if (!shop.inventoryOrganizationId || !shop.inventoryBranchId) {
    // Should not happen in practice — checkout requires a mapped shop (see
    // `getMappedPublicShop`) — but guarded defensively in case that
    // invariant ever changes.
    return createdOrder
  }

  // Loyalty-points portion of `Order.discountAmount` (there is no column for it — see
  // `createOrder`), purely informational for the shop's bill summary. Looked up here rather than
  // passed in so the retry sweep (`reconcileFailedInventorySyncs`), which only has the Order row,
  // sends exactly the same payload as the checkout-time push. Never allowed to fail the push: the
  // amount the driver collects (`amountPayable`) doesn't depend on it.
  let loyaltyDiscount: number | null = null

  try {
    loyaltyDiscount =
      (await getLoyaltyRedemptionForOrder(createdOrder.id))?.discountAmount ?? null
  } catch (error) {
    console.warn(
      `[NearKart] Could not read the loyalty redemption for order ${createdOrder.orderNumber} — pushing its payment block without the loyalty breakdown`,
      error,
    )
  }

  try {
    const result = await pushSalesOrderToInventory({
      organizationId: shop.inventoryOrganizationId,
      branchId: shop.inventoryBranchId,
      externalOrderId: createdOrder.id,
      externalOrderNumber: createdOrder.orderNumber,
      handoffExpiresAt: new Date(createdOrder.placedAt.getTime() + CHECKOUT_HANDOFF_WINDOW_MS).toISOString(),
      customer: {
        name: createdOrder.customerName,
        phone: createdOrder.customerPhone,
        addressLine: deliveryAddressLine(createdOrder),
        latitude: createdOrder.latitude,
        longitude: createdOrder.longitude,
        ...(createdOrder.customerUserId && { key: customerAccountKey(createdOrder.customerUserId) }),
      },
      wishes: createdOrder.ifMissing || createdOrder.paysWith
        ? { ifMissing: createdOrder.ifMissing === 'SEND_REST' ? 'SEND_REST' : 'ASK', paysWith: createdOrder.paysWith }
        : undefined,
      items: createdOrder.items.filter((item) => !item.photoUrls).map((item) => ({
        inventoryProductId: item.inventoryProductId ?? item.storeProductId,
        inventoryVariantId: item.inventoryVariantId ?? null,
        quantity: item.quantity,
        unitPrice: item.price,
      })),
      photoItems: toBridgePhotoItems(createdOrder.items),
      notes: createdOrder.notes ?? undefined,
      payment: buildInventoryPaymentPayload(createdOrder, loyaltyDiscount),
      delivery: {
        checkoutGroupId: createdOrder.checkoutGroupId,
        // A contact phone and a map pin can be shared by several households. Tie repeat
        // orders to the signed-in account and the actual address, including flat details.
        ...(createdOrder.customerUserId && {
          dispatchRecipientKey: createHash('sha256').update(JSON.stringify([
            createdOrder.customerUserId,
            ...[
              createdOrder.deliveryAddressLine1, createdOrder.deliveryAddressLine2,
              createdOrder.area, createdOrder.city, createdOrder.pincode,
            ].map((part) => part?.trim().toLowerCase().replace(/\s+/g, ' ') ?? ''),
            createdOrder.latitude,
            createdOrder.longitude,
          ])).digest('hex'),
        }),
        combinedDelivery: createdOrder.combinedDelivery,
        deliverySpeed: createdOrder.deliverySpeed,
        ...(createdOrder.deliverFrom && createdOrder.deliverUntil && {
          deliverFrom: createdOrder.deliverFrom.toISOString(),
          deliverUntil: createdOrder.deliverUntil.toISOString(),
          // Nobody at the shop sees it before then, so its time to answer starts there.
          shopAnswersAt: shopAnswersAt(shop)?.toISOString(),
        }),
      },
    })

    return await prisma.order.update({
      where: { id: createdOrder.id },
      data: {
        inventorySalesOrderId: result.salesOrderId,
        inventorySalesOrderNumber: result.orderNumber,
        inventorySyncStatus: 'SYNCED',
        inventorySyncError: null,
        inventoryLastSyncedAt: new Date(),
      },
      include: { items: true },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    const status = (error as { status?: number }).status

    // A definitive refusal (the shop's side validated the order and said no — e.g. its branch
    // stopped accepting orders, or an item vanished from its catalog between the availability
    // check and this push) used to be recorded exactly like a timeout: `FAILED`, retried every 5
    // minutes forever with the same answer, while the customer's order sat at
    // PENDING_CONFIRMATION indefinitely — no SalesOrder exists, so the shop's confirmation-deadline
    // auto-cancel can never reach it either. A 4xx is an answer, not an outage: close the order.
    if (status === 400 || status === 404 || status === 409 || status === 422) {
      console.error(
        `[NearKart] The inventory bridge refused order ${createdOrder.orderNumber} (${status}); cancelling it:`,
        message,
      )

      const refused = await prisma.order.updateMany({
        where: { id: createdOrder.id, status: 'PENDING_CONFIRMATION' },
        data: {
          status: 'CANCELLED',
          inventorySyncStatus: 'NOT_APPLICABLE',
          inventorySyncError: `Refused by the shop's system: ${message}`.slice(0, 500),
          inventoryLastSyncedAt: new Date(),
        },
      })

      if (refused.count > 0) {
        return prisma.order.findUniqueOrThrow({
          where: { id: createdOrder.id },
          include: { items: true },
        })
      }
    }

    console.error(
      `[NearKart] Failed to push order ${createdOrder.orderNumber} into the inventory bridge (order was still created locally):`,
      message,
    )

    await prisma.order.updateMany({
      where: { id: createdOrder.id, status: 'PENDING_CONFIRMATION', inventorySalesOrderId: null },
      data: {
        inventorySyncStatus: 'FAILED',
        inventorySyncError: message.slice(0, 500),
        inventoryLastSyncedAt: new Date(),
      },
    })
    return prisma.order.findUniqueOrThrow({ where: { id: createdOrder.id }, include: { items: true } })
  }
}

/** Recovers recent unacknowledged checkout handoffs and legacy cancellation retries. */
async function reconcileFailedInventorySyncs(): Promise<{
  pushed: number
  pushFailed: number
  cancelled: number
  cancelFailed: number
}> {
  let pushed = 0
  let pushFailed = 0
  let cancelled = 0
  let cancelFailed = 0

  // Case A: the initial checkout-time push never succeeded — no SalesOrder exists on the
  // Inventory side yet. Scoped to `status: 'PENDING_CONFIRMATION'` specifically: if the customer
  // has since cancelled locally (nothing else can move a never-synced order out of
  // PENDING_CONFIRMATION), pushing it now would create a SalesOrder for an order the customer no
  // longer wants — the cancel-retry branch below is what should run for that case instead.
  let pendingPushRetries: Array<OrderWithItems & { shop: Shop | null }>

  try {
    pendingPushRetries = await prisma.order.findMany({
      where: {
        inventorySyncStatus: { in: ['PENDING', 'FAILED'] },
        inventorySalesOrderId: null,
        status: 'PENDING_CONFIRMATION',
      },
      include: { items: true, shop: true },
    })
  } catch (error) {
    // A DB error here must never crash the process — this job runs unattended on a schedule,
    // forever (same reasoning as NearCart-Inventory's order-confirmation-sweep).
    console.warn(
      '[NearKart] [inventory-sync-retry] Failed to query orders pending an initial-push retry — skipping this tick',
      error,
    )
    pendingPushRetries = []
  }

  for (const order of pendingPushRetries) {
    const shop = order.shop
    const organizationId = order.inventoryTargetOrganizationId ?? shop?.inventoryOrganizationId
    const branchId = order.inventoryTargetBranchId ?? shop?.inventoryBranchId
    const canSend = shop && organizationId && branchId &&
      shop.inventoryOrganizationId === organizationId && shop.inventoryBranchId === branchId &&
      shop.isActive && shop.publicCatalogEnabled && shop.approvalStatus === 'APPROVED' &&
      shop.deliveryEnabled && (order.deliverFrom || getShopTodayStatus(shop) === 'OPEN') &&
      Date.now() - order.placedAt.getTime() < CHECKOUT_HANDOFF_WINDOW_MS

    try {
      if (!canSend) {
        if (!organizationId) {
          // There is no bridge destination on legacy rows that were never mapped.
          await expireUndeliveredCheckout(order)
          continue
        }
        try {
          await cancelSalesOrderInInventory({
            organizationId,
            externalOrderId: order.id,
            preventCreation: true,
            onlyIfMissing: true,
          })
          await expireUndeliveredCheckout(order)
        } catch (error) {
          if ((error as { status?: number }).status !== 409) throw error
          // An earlier send reached the shop. Record that status instead of expiring it.
          const current = await prisma.order.findUniqueOrThrow({
            where: { id: order.id },
            include: { items: true, shop: true, review: true },
          })
          await applyRefusedCancelStatus(current, error)
        }
        continue
      }
      const result = await syncOrderToInventoryBridge(order, shop)

      if (result.inventorySyncStatus === 'SYNCED') {
        pushed += 1
      } else if (result.status === 'CANCELLED') {
        // Definitively refused by the shop's system — the customer must hear about it, otherwise
        // the order just silently flips to cancelled in their history.
        pushFailed += 1

        if (order.customerUserId) {
          await sendPushToCustomer(order.customerUserId, {
            title: 'Order cancelled',
            body: `${order.shopName} couldn't accept your order, so it has been cancelled. Nothing will be charged.`,
            data: { orderId: order.id, eventType: 'CANCELLED' },
            channelId: 'order_alert',
          }).catch(() => undefined)
        }
      } else {
        pushFailed += 1
      }
    } catch (error) {
      // syncOrderToInventoryBridge already catches its own failures internally and never throws
      // — this is defense in depth only, matching the same posture as Inventory's sweep.
      pushFailed += 1
      console.warn(
        `[NearKart] [inventory-sync-retry] Unexpected error retrying push for order ${order.orderNumber}`,
        error,
      )
    }
  }

  // Case B: the order was cancelled locally, but the matching cancel on the Inventory-side
  // SalesOrder failed and was never retried — the shop's dashboard is left showing a still-open
  // order the customer believes (and NearCart shows) is cancelled.
  let cancelRetries: Array<OrderWithItems & { shop: Shop | null }>

  try {
    cancelRetries = await prisma.order.findMany({
      where: {
        inventorySyncStatus: 'FAILED',
        status: 'CANCELLED',
        // No `inventorySalesOrderId: { not: null }` filter any more: a checkout push that FAILED
        // here can still have created the SalesOrder (see `cancelOrder`), and those are exactly
        // the orders whose cancel most needs retrying. A 404 below settles the rest.
      },
      include: { items: true, shop: true },
    })
  } catch (error) {
    console.warn(
      '[NearKart] [inventory-sync-retry] Failed to query orders pending a cancel retry — skipping this tick',
      error,
    )
    cancelRetries = []
  }

  for (const order of cancelRetries) {
    const organizationId = order.inventoryTargetOrganizationId ?? order.shop?.inventoryOrganizationId
    if (!organizationId) continue

    try {
      const result = await cancelSalesOrderInInventory({
        organizationId,
        externalOrderId: order.id,
        reason: 'SYNC_RETRY',
        preventCreation: true,
      })
      await prisma.order.updateMany({
        where: { id: order.id, status: 'CANCELLED', inventorySyncStatus: 'FAILED' },
        data: {
          inventorySyncStatus: result.salesOrderId === null ? 'NOT_APPLICABLE' : 'SYNCED',
          inventorySyncError: null,
          inventoryLastSyncedAt: new Date(),
        },
      })
      cancelled += 1
    } catch (error) {
      const upstream = getInventoryUpstreamErrors(error)
      const mapped = typeof upstream?.status === 'string' ? mapInventorySalesOrderStatus(upstream.status) : null
      if (mapped === 'OUT_FOR_DELIVERY' || mapped === 'DELIVERED') {
        const snapshot = await getInventorySalesOrderStatus(order.id).catch(() => null)
        const actualStatus = snapshot ? mapInventorySalesOrderStatus(snapshot.status) : null
        const recoveredStatus = actualStatus === 'DELIVERED' ? actualStatus : mapped
        // Older versions marked cancellations final even when the shop didn't receive them.
        // Once a driver has picked up, restore the real fulfillment state and bill.
        await prisma.order.updateMany({
          where: { id: order.id, status: 'CANCELLED', inventorySyncStatus: 'FAILED' },
          data: {
            status: recoveredStatus,
            ...(recoveredStatus === 'DELIVERED' && {
              deliveredAt: snapshot?.deliveredAt ? new Date(snapshot.deliveredAt) : order.deliveredAt,
              ...deliveryPhotoData(snapshot),
              paymentStatus: order.paymentMethod === 'COD' || order.paymentMethod === 'PAY_ON_PICKUP' ? 'PAID' : order.paymentStatus,
            }),
            inventorySalesOrderId: typeof upstream?.salesOrderId === 'string' ? upstream.salesOrderId : order.inventorySalesOrderId,
            inventorySyncStatus: 'SYNCED',
            inventorySyncError: null,
            inventoryLastSyncedAt: new Date(),
          },
        })
        continue
      }

      const message = error instanceof Error ? error.message : 'Unknown error'

      cancelFailed += 1

      await prisma.order
        .update({
          where: { id: order.id },
          data: {
            inventorySyncError: `Cancel retry failed: ${message}`.slice(0, 500),
            inventoryLastSyncedAt: new Date(),
          },
        })
        .catch((updateError) => {
          console.warn(
            `[NearKart] [inventory-sync-retry] Failed to record cancel-retry failure for order ${order.orderNumber}`,
            updateError,
          )
        })

      console.warn(
        `[NearKart] [inventory-sync-retry] Retry of inventory cancel failed for order ${order.orderNumber}`,
        message,
      )
    }
  }

  if (pushed || pushFailed || cancelled || cancelFailed) {
    console.log(
      `[NearKart] [inventory-sync-retry] push: ${pushed} succeeded / ${pushFailed} still failing; cancel: ${cancelled} succeeded / ${cancelFailed} still failing.`,
    )
  }

  return { pushed, pushFailed, cancelled, cancelFailed }
}

async function expireUndeliveredCheckout(order: OrderWithItems): Promise<void> {
  const result = await prisma.order.updateMany({
    where: { id: order.id, status: 'PENDING_CONFIRMATION', inventorySalesOrderId: null },
    data: {
      status: 'CANCELLED',
      inventorySyncStatus: 'NOT_APPLICABLE',
      inventorySyncError: 'The order could not reach the shop while it was available.',
      inventoryLastSyncedAt: new Date(),
    },
  })
  if (result.count && order.customerUserId) {
    await sendPushToCustomer(order.customerUserId, {
      title: 'Order cancelled',
      body: `Your order could not reach ${order.shopName}. You can try placing it again when the shop is open.`,
      data: { orderId: order.id, eventType: 'CANCELLED' },
      channelId: 'order_alert',
    }).catch(() => undefined)
  }
}

const TERMINAL_ORDER_STATUSES = new Set<OrderStatus>([
  'DELIVERED',
  'REJECTED',
  'CANCELLED',
])

/**
 * Ordinal position of each non-terminal status in the happy-path lifecycle. Used by
 * `isForwardOrderStatusTransition` to make status writes monotonic — see that function for why.
 * Terminal statuses (DELIVERED/REJECTED/CANCELLED) are deliberately absent: they're always a
 * legitimate destination regardless of rank (see below), and both callers already refuse to
 * touch an order whose *current* status is terminal (`TERMINAL_ORDER_STATUSES` checks at the top
 * of each function), so this map is never consulted to decide whether to *leave* one.
 */
const ORDER_STATUS_RANK: Partial<Record<OrderStatus, number>> = {
  PENDING_CONFIRMATION: 0,
  ACCEPTED: 1,
  PREPARING: 2,
  READY_FOR_PICKUP: 3,
  OUT_FOR_DELIVERY: 4,
}

/**
 * Bridged orders are advanced from two independent, racing sources: a GET-time poll
 * (`refreshOrderStatusFromInventory`) and a push webhook (`applyInventoryOrderEvent`), both
 * reading/reacting to the same underlying Inventory-side SalesOrder. When they disagree — a
 * stale poll read landing after a faster webhook already advanced the order, a retried webhook,
 * replication lag — the loser must not be allowed to regress `status` backwards, because status
 * writes also set stage-specific timestamp fields (`acceptedAt`/`deliveredAt`) that are never
 * cleared on a later write. Applying a stale "PENDING" read after a genuine "CONFIRMED" webhook
 * had already landed used to revert `status` to PENDING_CONFIRMATION while leaving `acceptedAt`
 * populated — an inconsistent `{status:"PENDING_CONFIRMATION", acceptedAt:"<timestamp>"}` row.
 *
 * Fix: only forward movement (or a move into a terminal state, which always wins) is ever
 * applied; a disagreeing read that would move status backwards is treated as stale and dropped.
 * This is also the right behavior independent of the timestamp issue — the Inventory-side
 * SalesOrder is the source of truth and its status only moves forward too, so a "backwards" read
 * here is by construction a stale one, not a legitimate un-confirm.
 */
function isForwardOrderStatusTransition(current: OrderStatus, next: OrderStatus): boolean {
  if (current === next) {
    return false
  }

  if (!(next in ORDER_STATUS_RANK)) {
    // `next` is terminal (DELIVERED/REJECTED/CANCELLED) — always a legitimate destination.
    return true
  }

  const currentRank = ORDER_STATUS_RANK[current]
  const nextRank = ORDER_STATUS_RANK[next]

  if (currentRank === undefined || nextRank === undefined) {
    // `current` is terminal, which can't happen here (both callers bail out before reaching this
    // check whenever `current` is terminal) — fall back to "not forward" rather than throwing if
    // that invariant is ever violated elsewhere.
    return false
  }

  return nextRank > currentRank
}

/**
 * Called on `GET /orders/:orderId` — if this order was bridged into
 * NearCart-Inventory, polls its current SalesOrder status and applies any
 * change locally (see `mapInventorySalesOrderStatus` for the mapping).
 * Never throws: a sync hiccup should degrade to "show the last known local
 * status" rather than fail the customer's order-detail view.
 *
 * Also returns the shop's live partial-fulfilment proposal ("I can only supply 3 of your 5
 * items"), which is read off this same poll rather than through an endpoint of its own — it is
 * the shop, not this app, that owns that state, and nothing about it is stored locally. Same
 * fail-soft contract as the status half: an unreachable bridge yields `null` (order renders
 * without the proposal) instead of an error.
 */
/* Driver acceptance + the shop's rejection reason (2026-12-10). Neither has an Order column and
 * adding one needs hand-applied DDL on the live Turso DB, so both are kept as AuditLog rows on the
 * order (indexed by entityType+entityId) — the same storage trick shop-open-reminder uses. */
const DRIVER_ACCEPTED_AUDIT_ACTION = 'ORDER_DRIVER_ACCEPTED'

function parseAuditJson(value: string | null): Record<string, unknown> | null {
  if (!value) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

async function recordDriverAccepted(
  orderId: string,
  driverName: string | null,
  acceptedAt: string | null | undefined,
): Promise<void> {
  await writeAuditLog({
    actorId: null,
    actorType: 'INVENTORY',
    action: DRIVER_ACCEPTED_AUDIT_ACTION,
    entityType: 'Order',
    entityId: orderId,
    after: { driverName, acceptedAt: acceptedAt ?? new Date().toISOString() },
  })
}

/**
 * When the order's CURRENT driver accepted, or null while the offer is unanswered (or there is no
 * driver). A row only counts if it was written after the current assignment and names the current
 * driver — an accept by a driver who later declined must not carry over to their replacement.
 */
async function findDriverAcceptedAt(
  order: Pick<Order, 'id' | 'driverName' | 'driverAssignedAt'>,
): Promise<Date | null> {
  if (!order.driverName) {
    return null
  }

  const rows = await prisma.auditLog.findMany({
    where: {
      entityType: 'Order',
      entityId: order.id,
      action: DRIVER_ACCEPTED_AUDIT_ACTION,
      ...(order.driverAssignedAt ? { createdAt: { gte: order.driverAssignedAt } } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: 5,
  })

  for (const row of rows) {
    const after = parseAuditJson(row.afterJson)
    if (after?.driverName && after.driverName !== order.driverName) {
      continue
    }
    const acceptedAt = typeof after?.acceptedAt === 'string' ? new Date(after.acceptedAt) : null
    return acceptedAt && !Number.isNaN(acceptedAt.getTime()) ? acceptedAt : row.createdAt
  }

  return null
}

async function recordRejectionReason(orderId: string, reason: string, failureCode?: string): Promise<void> {
  await writeAuditLog({
    actorId: null,
    actorType: 'INVENTORY',
    action: REJECTION_REASON_AUDIT_ACTION,
    entityType: 'Order',
    entityId: orderId,
    after: { reason: reason.trim().slice(0, 1000), ...(failureCode && { failureCode }) },
  })
}

/** Why the shop rejected this order, or why the driver couldn't deliver it; otherwise null. */
async function findRejectionReason(order: Pick<Order, 'id' | 'status'>): Promise<string | null> {
  if (order.status !== 'REJECTED' && order.status !== 'CANCELLED') {
    return null
  }

  const row = await prisma.auditLog.findFirst({
    where: { entityType: 'Order', entityId: order.id, action: REJECTION_REASON_AUDIT_ACTION },
    orderBy: { createdAt: 'desc' },
  })
  const reason = parseAuditJson(row?.afterJson ?? null)?.reason
  return typeof reason === 'string' && reason.trim() ? reason : null
}

/** The photo columns to write: only what the shop's side sent, so a stored photo is never blanked. */
function deliveryPhotoData(
  source: { deliveryProofPhotoUrl?: string | null; deliveryProofPhotoUrls?: string[] | null } | null,
) {
  const firstPhoto = source?.deliveryProofPhotoUrls?.[0] ?? source?.deliveryProofPhotoUrl
  return {
    ...(firstPhoto && { deliveryProofPhotoUrl: firstPhoto }),
    ...(source?.deliveryProofPhotoUrls?.length && { deliveryProofPhotoUrls: source.deliveryProofPhotoUrls }),
  }
}

async function refreshOrderStatusFromInventory(
  order: OrderWithRelations,
): Promise<{
  order: OrderWithRelations
  partialFulfilment: InventoryPartialFulfilment | null
  takenOff?: InventoryTakenOff | null
  deliveryEtaMinutes?: number | null
  noDriverCancelAt?: string | null
  notPackedCancelAt?: string | null
  road?: InventoryRoadView | null
  addItems?: unknown
}> {
  if (!order.inventorySalesOrderId || TERMINAL_ORDER_STATUSES.has(order.status)) {
    return { order, partialFulfilment: null }
  }

  try {
    const bridgeStatus = await getInventorySalesOrderStatus(order.id)
    return {
      ...(await applyInventoryStatusSnapshot(order, bridgeStatus)),
      deliveryEtaMinutes: bridgeStatus.deliveryEtaMinutes ?? null,
      noDriverCancelAt: bridgeStatus.noDriverCancelAt ?? null,
      notPackedCancelAt: bridgeStatus.notPackedCancelAt ?? null,
      road: bridgeStatus.road ?? null,
      takenOff: bridgeStatus.takenOff ?? null,
      addItems: bridgeStatus.addItems,
    }
  } catch (error) {
    console.warn(
      `[NearKart] Failed to refresh order ${order.orderNumber} status from the inventory bridge:`,
      error instanceof Error ? error.message : error,
    )

    return { order, partialFulfilment: null }
  }
}

/**
 * The shop's proposal as the customer should see it. An OPEN proposal (still awaiting the
 * customer, or the shop's second confirmation) on an order that is no longer pending has nothing
 * left to answer — the shop rejected/cancelled it first — so it is dropped rather than leaving the
 * order on "waiting for your approval" (audit 2026-12-09). Settled proposals are history and stay.
 */
function visiblePartialFulfilment(
  status: OrderStatus,
  proposal: InventoryPartialFulfilment | null | undefined,
): InventoryPartialFulfilment | null {
  if (!proposal) {
    return null
  }

  const open = proposal.state === 'AWAITING_CUSTOMER' || proposal.state === 'CUSTOMER_ACCEPTED'
  return open && status !== 'PENDING_CONFIRMATION' ? null : proposal
}

/**
 * Applies one read of the shop's SalesOrder (the by-external poll, or just the `status` a refused
 * cancel reported) to this app's copy: forward-only status moves, timestamps, proof photo, COD
 * settlement and driver fields. Split out of `refreshOrderStatusFromInventory` so callers that
 * already hold a snapshot don't pay a second round trip. May throw on a DB error — callers that
 * must never fail wrap it.
 */
async function applyInventoryStatusSnapshot(
  order: OrderWithRelations,
  bridgeStatus: Pick<InventorySalesOrderStatusResponse, 'status'> &
    Partial<InventorySalesOrderStatusResponse>,
): Promise<{ order: OrderWithRelations; partialFulfilment: InventoryPartialFulfilment | null }> {
  if (TERMINAL_ORDER_STATUSES.has(order.status)) {
    return { order, partialFulfilment: null }
  }

  // Shop prices for photo items (or their answer), or items the customer added, that this side
  // hasn't mirrored yet.
  const photosChanged = await applyPhotoLines(order.id, bridgeStatus.photoItems)
  if ((await applyAddedItems(order.id, bridgeStatus.addItems)) || photosChanged) {
    order = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { items: true, shop: true, review: true },
    })
  }

  const mappedStatus = mapInventorySalesOrderStatus(bridgeStatus.status)
  const hasForwardStatusMove =
    Boolean(mappedStatus) && isForwardOrderStatusTransition(order.status, mappedStatus!)

  const updateData: Prisma.OrderUpdateInput = {}

  if (hasForwardStatusMove) {
    updateData.status = mappedStatus!
    updateData.inventorySyncStatus = 'SYNCED'
    updateData.inventorySyncError = null
    updateData.inventoryLastSyncedAt = new Date()

    if (mappedStatus === 'ACCEPTED' && !order.acceptedAt) {
      updateData.acceptedAt = bridgeStatus.confirmedAt
        ? new Date(bridgeStatus.confirmedAt)
        : new Date()
    }

    if (mappedStatus === 'DELIVERED' && !order.deliveredAt) {
      updateData.deliveredAt = bridgeStatus.deliveredAt
        ? new Date(bridgeStatus.deliveredAt)
        : new Date()
    }

    // Delivery-proof photo, if the bridge response carries one — defensive read, since the
    // sibling NearCart-Inventory repo's poll-status endpoint may not send this field yet (it's
    // being added there separately). Only ever set when a value is actually present, so an
    // older/not-yet-updated bridge response never overwrites an already-stored photo with
    // nothing.
    Object.assign(updateData, deliveryPhotoData(bridgeStatus))

    // Cash/pay-on-pickup orders are settled the moment the driver hands over the goods —
    // there's no separate "mark paid" step anywhere in this codebase (confirmed by grep:
    // nothing else ever writes PaymentStatus.PAID), so without this every COD order stays
    // PENDING forever, even after delivery. ONLINE is deliberately left untouched: there's no
    // payment-gateway integration here to confirm money actually moved, so PENDING is the
    // honest state for it.
    if (
      mappedStatus === 'DELIVERED' &&
      order.paymentStatus === 'PENDING' &&
      (order.paymentMethod === 'COD' || order.paymentMethod === 'PAY_ON_PICKUP')
    ) {
      updateData.paymentStatus = 'PAID'
    }
  }

  // Assigned-driver identity/contact — deliberately evaluated independently of
  // `hasForwardStatusMove` above. Driver (re)assignment does not always coincide with a status
  // change (e.g. a decline-and-reassign while the order stays READY), and this poll is the only
  // fallback for driver info at all — the DRIVER_ASSIGNED/DRIVER_UNASSIGNED push webhook
  // (`applyInventoryOrderEvent`) is fire-and-forget with no retry on the Inventory side, so a
  // dropped webhook used to mean the customer's driver fields never updated (or never cleared)
  // for the rest of that delivery, full stop — polling couldn't help because the field wasn't
  // even in the response. `bridgeStatus.assignedDriver === undefined` means an older bridge
  // deployment that doesn't select this relation yet — no signal either way, existing fields
  // are left untouched.
  if (bridgeStatus.assignedDriver !== undefined) {
    if (bridgeStatus.assignedDriver) {
      const driverInfoChanged =
        order.driverName !== bridgeStatus.assignedDriver.fullName ||
        order.driverPhone !== bridgeStatus.assignedDriver.phone ||
        order.driverVehicleType !== bridgeStatus.assignedDriver.vehicleType

      if (driverInfoChanged) {
        updateData.driverName = bridgeStatus.assignedDriver.fullName
        updateData.driverPhone = bridgeStatus.assignedDriver.phone
        updateData.driverVehicleType = bridgeStatus.assignedDriver.vehicleType

      }

      // A new assignment can arrive without an intervening unassigned read, even for the same driver.
      if (bridgeStatus.driverAssignedAt) {
        const assignedAt = new Date(bridgeStatus.driverAssignedAt)
        if (Number.isFinite(assignedAt.getTime()) && assignedAt.getTime() !== order.driverAssignedAt?.getTime()) {
          updateData.driverAssignedAt = assignedAt
        }
      } else if (driverInfoChanged) {
        updateData.driverAssignedAt = new Date()
      }
    } else if (order.driverName || order.driverPhone || order.driverVehicleType || order.driverAssignedAt) {
      // The bridge explicitly reports no driver currently assigned (e.g. a decline with no
      // immediate replacement) — clear stale identity/contact info rather than leaving the
      // customer looking at a driver who is no longer delivering their order.
      updateData.driverName = null
      updateData.driverPhone = null
      updateData.driverVehicleType = null
      updateData.driverAssignedAt = null
    }
  }

  // Lost-webhook fallbacks for the two facts kept in AuditLog (see recordDriverAccepted).
  if (
    hasForwardStatusMove &&
    (mappedStatus === 'REJECTED' || bridgeStatus.status === 'RETURNED') &&
    bridgeStatus.rejectionReason?.trim()
  ) {
    await recordRejectionReason(order.id, bridgeStatus.rejectionReason)
  }

  const driverAfterPoll =
    updateData.driverName !== undefined ? (updateData.driverName as string | null) : order.driverName
  if (bridgeStatus.driverAcceptedAt && driverAfterPoll) {
    const assignedAfterPoll =
      updateData.driverAssignedAt !== undefined ? (updateData.driverAssignedAt as Date | null) : order.driverAssignedAt
    const known = await findDriverAcceptedAt({
      id: order.id,
      driverName: driverAfterPoll,
      driverAssignedAt: assignedAfterPoll,
    })
    if (!known) {
      await recordDriverAccepted(order.id, driverAfterPoll, bridgeStatus.driverAcceptedAt)
    }
  }

  if (Object.keys(updateData).length === 0) {
    return { order, partialFulfilment: visiblePartialFulfilment(order.status, bridgeStatus.partialFulfilment) }
  }

  // A successful poll that only changed driver fields (no forward status move) still counts as
  // a successful sync — record it the same way the status-move branch above does, so
  // `inventoryLastSyncedAt`/`inventorySyncStatus` stay meaningful regardless of which fields
  // actually changed.
  if (!hasForwardStatusMove) {
    updateData.inventorySyncStatus = 'SYNCED'
    updateData.inventorySyncError = null
    updateData.inventoryLastSyncedAt = new Date()
  }

  const updatedOrder = await prisma.order.update({
    where: { id: order.id },
    data: updateData,
    include: { items: true, shop: true, review: true },
  })

  // LOYALTY DISABLED 2026-09-26 (owner): delivered orders no longer earn points.
  // if (mappedStatus === 'DELIVERED' && hasForwardStatusMove) {
  //   await awardLoyaltyPointsForOrder(updatedOrder)
  // }

  return {
    order: updatedOrder,
    partialFulfilment: visiblePartialFulfilment(updatedOrder.status, bridgeStatus.partialFulfilment),
  }
}

/**
 * Shared ownership check for both `getOrderById` and `cancelOrder` — an
 * ADMIN can access any order, a CUSTOMER only their own, a SHOP_OWNER only
 * orders placed at a shop they own. Returns 404 (not 403) on a denied
 * access the same way the original `getOrderById` did, so this never
 * reveals that an order id exists to someone who shouldn't see it.
 */
function assertOrderAccessible(
  order: OrderWithRelations,
  accessContext: OrderAccessContext,
): void {
  const canAccessOrder =
    accessContext.role === 'ADMIN' ||
    (accessContext.role === 'CUSTOMER' &&
      order.customerUserId === accessContext.userId) ||
    (accessContext.role === 'SHOP_OWNER' &&
      Boolean(accessContext.shopOwnerProfileId) &&
      order.shop?.ownerProfileId === accessContext.shopOwnerProfileId)

  if (!canAccessOrder) {
    throw createHttpError(404, 'Order not found')
  }
}

const ACTIVE_TRACKING_STATUSES = new Set<OrderStatus>([
  'ACCEPTED',
  'PREPARING',
  'READY_FOR_PICKUP',
  'OUT_FOR_DELIVERY',
])

/** Use the driver's remaining route once packed, and the shop estimate during preparation. */
async function buildOrderTracking(order: OrderWithRelations, deliveryEtaMinutes: number | null, road: InventoryRoadView | null) {
  if (!ACTIVE_TRACKING_STATUSES.has(order.status) || !order.shop) {
    return null
  }

  const { shop } = order

  let etaMinutes = deliveryEtaMinutes != null && Number.isFinite(deliveryEtaMinutes) && deliveryEtaMinutes > 0
    ? deliveryEtaMinutes
    : null
  if (order.status === 'ACCEPTED' || order.status === 'PREPARING') {
    try {
      const eta = await getDeliveryEtaMinutes({
        shop,
        customerLatitude: order.latitude,
        customerLongitude: order.longitude,
        mode: 'full',
      })
      // The shop asked for more time to pack.
      const extra = road?.delay ? Math.max(0, Math.ceil((Date.parse(road.delay.until) - Date.now()) / 60_000)) : 0
      etaMinutes = eta.etaMinutes + extra
    } catch (error) {
      console.warn(`[NearKart] Failed to estimate prep and delivery for order ${order.orderNumber}:`, error)
    }
  }

  return {
    shop: {
      id: shop.id,
      name: shop.name,
      phone: shop.phone,
      latitude: shop.latitude,
      longitude: shop.longitude,
    },
    deliveryEtaMinutes: etaMinutes,
  }
}

/**
 * Brings one order in line with the shop's side: polls its SalesOrder (status, driver, proof
 * photo — see `refreshOrderStatusFromInventory`) and, if the customer's approval of a reduced
 * order landed over there but this app never applied it (lost response, failed local write,
 * dropped webhook), settles that too. A no-op once applied. Never throws — shared by the order
 * detail and the orders-list reconcile.
 */
async function reconcileOrderWithInventory(
  order: OrderWithRelations,
): Promise<{
  order: OrderWithRelations
  partialFulfilment: InventoryPartialFulfilment | null
  takenOff: InventoryTakenOff | null
  deliveryEtaMinutes: number | null
  noDriverCancelAt: string | null
  notPackedCancelAt: string | null
  road: InventoryRoadView | null
  addItems: unknown
}> {
  const { order: polledOrder, partialFulfilment, takenOff = null, deliveryEtaMinutes = null, noDriverCancelAt = null, notPackedCancelAt = null, road = null, addItems } = await refreshOrderStatusFromInventory(order)
  let refreshedOrder = polledOrder

  if (partialFulfilment && isAcceptedPartialFulfilmentState(partialFulfilment.state)) {
    try {
      refreshedOrder = (await settleAcceptedPartialFulfilmentLocally(polledOrder, partialFulfilment)).order
    } catch (error) {
      console.warn(
        `[NearKart] Could not settle the accepted partial fulfilment for order ${polledOrder.orderNumber}:`,
        error instanceof Error ? error.message : error,
      )
    }
  }

  if (takenOff) refreshedOrder = (await settleTakenOff(refreshedOrder.id, takenOff)) ?? refreshedOrder

  return { order: refreshedOrder, partialFulfilment, takenOff, deliveryEtaMinutes, noDriverCancelAt, notPackedCancelAt, road, addItems }
}

/**
 * The customer's other orders that come with this one: one driver brings them together and asks
 * for the cash of all of them at the door, so the customer has to know that sum, not only this
 * bill. Only for the customer: a shop must not see what was bought elsewhere.
 */
async function findSameTripOrders(order: Order, accessContext: OrderAccessContext) {
  if (accessContext.role !== 'CUSTOMER' || !order.combinedDelivery || !order.checkoutGroupId) return null

  const others = await prisma.order.findMany({
    where: {
      checkoutGroupId: order.checkoutGroupId,
      customerUserId: order.customerUserId,
      combinedDelivery: true,
      id: { not: order.id },
      status: { notIn: ['REJECTED', 'CANCELLED'] },
    },
    select: { id: true, orderNumber: true, shopName: true, status: true, totalAmount: true, paymentMethod: true, paymentStatus: true, driverPhone: true },
    orderBy: { placedAt: 'asc' },
  })
  // A shop that packed much later can end up with a driver of its own.
  const together = others.filter((other) => !order.driverPhone || !other.driverPhone || other.driverPhone === order.driverPhone)
  if (together.length === 0) return null

  const owed = [order, ...together].filter(
    (each) => each.paymentMethod === 'COD' && each.paymentStatus !== 'PAID' && !TERMINAL_ORDER_STATUSES.has(each.status),
  )
  return {
    orders: together.map(({ id, orderNumber, shopName, status, totalAmount }) => ({ id, orderNumber, shopName, status, totalAmount })),
    // Null once there is nothing to add up: paid, delivered, or only one of them still to come.
    cashToPay: owed.length > 1 ? Math.round(owed.reduce((sum, each) => sum + each.totalAmount, 0) * 100) / 100 : null,
    ordersToPay: owed.length,
  }
}

async function getOrderById(orderId: string, accessContext: OrderAccessContext) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      items: true,
      shop: true,
      review: true,
    },
  })

  if (!order) {
    throw createHttpError(404, 'Order not found')
  }

  assertOrderAccessible(order, accessContext)

  const { order: refreshedOrder, partialFulfilment: liveProposal, takenOff, deliveryEtaMinutes, noDriverCancelAt, notPackedCancelAt, road, addItems } = await reconcileOrderWithInventory(order)
  let partialFulfilment = liveProposal
  if (!partialFulfilment && order.status === 'CANCELLED' && order.inventorySalesOrderId) {
    // Terminal orders skip status reconciliation, but a closed proposal explains the cancellation.
    try {
      const snapshot = await getInventorySalesOrderStatus(order.id)
      const proposal = snapshot.partialFulfilment
      if (snapshot.status === 'CANCELLED' && (proposal?.state === 'EXPIRED' || proposal?.state === 'DECLINED')) {
        partialFulfilment = proposal
      }
    } catch (error) {
      console.warn(
        `[NearKart] Could not read the cancellation details for order ${order.orderNumber}:`,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  // Waited too long for packing or for a driver: the customer may cancel for free. The shop's side
  // decides (and re-checks on the cancel itself); this only drives the button.
  const isDue = (at: string | null) => at !== null && new Date(at).getTime() <= Date.now()
  const waitedCancelReason =
    refreshedOrder.status === 'READY_FOR_PICKUP' && isDue(noDriverCancelAt)
      ? ('NO_DRIVER' as const)
      : refreshedOrder.status === 'ACCEPTED' && isDue(notPackedCancelAt)
        ? ('NOT_PACKED' as const)
        : takenOff?.customerMayCancel && (refreshedOrder.status === 'ACCEPTED' || refreshedOrder.status === 'READY_FOR_PICKUP')
          ? ('ITEMS_MISSING' as const)
          : null

  const tracking = await buildOrderTracking(refreshedOrder, deliveryEtaMinutes, road)
  const loyaltyRedemption = await getLoyaltyRedemptionForOrder(refreshedOrder.id)

  // `partialFulfilment` is read live from the shop's back office on every fetch and never
  // stored here — the shop owns it, and a stale local copy of "do you approve this?" would be
  // worse than none. Null when there is nothing to review, or when the bridge was unreachable.
  const [driverAcceptedAt, rejectionReason, sameTrip] = await Promise.all([
    findDriverAcceptedAt(refreshedOrder),
    findRejectionReason(refreshedOrder),
    findSameTripOrders(refreshedOrder, accessContext),
  ])

  return {
    ...mapOrder(refreshedOrder),
    ...(waitedCancelReason ? { isCancellable: true, cancelReason: waitedCancelReason } : {}),
    // null with a driverName = the offer is still waiting for the driver's yes ("Finding a
    // driver…"); a date = "<driver> is on the way". See findDriverAcceptedAt.
    driverAcceptedAt,
    rejectionReason,
    sameTrip,
    // One visit, one payment: the sum of all orders the driver brings.
    road: road?.payByUpi && sameTrip?.cashToPay ? { ...road, payByUpi: { ...road.payByUpi, amount: sameTrip.cashToPay } } : road,
    tracking,
    loyaltyRedemption,
    partialFulfilment,
    takenOff,
    // For the bill.
    seller: { fssaiNumber: refreshedOrder.shop?.fssaiNumber ?? null, gstin: refreshedOrder.shop?.gstin ?? null },
    addItems: buildAddItemsView(refreshedOrder, addItems, partialFulfilment?.state === 'AWAITING_CUSTOMER'),
  }
}

/**
 * After the bridge refused a customer cancel (409): applies the status it reported
 * (`upstreamErrors.status`, and the SalesOrder id when this side never learned it because the
 * checkout push "failed"), else re-polls. Never throws — the customer gets the 409 either way.
 */
async function applyRefusedCancelStatus(
  order: OrderWithRelations,
  error: unknown,
): Promise<OrderWithRelations> {
  try {
    const upstream = getInventoryUpstreamErrors(error)
    const reportedStatus = typeof upstream?.status === 'string' ? upstream.status : null
    let current = order

    if (!current.inventorySalesOrderId && typeof upstream?.salesOrderId === 'string') {
      current = await prisma.order.update({
        where: { id: current.id },
        data: { inventorySalesOrderId: upstream.salesOrderId, inventorySyncStatus: 'SYNCED', inventorySyncError: null },
        include: { items: true, shop: true, review: true },
      })
    }

    if (reportedStatus) {
      const applied = await applyInventoryStatusSnapshot(current, { status: reportedStatus })

      if (applied.order.status !== 'PENDING_CONFIRMATION') {
        return applied.order
      }
    }

    return (await refreshOrderStatusFromInventory(current)).order
  } catch (applyError) {
    console.warn(
      `[NearKart] Could not record the shop's status for order ${order.orderNumber} after a refused cancel:`,
      applyError instanceof Error ? applyError.message : applyError,
    )
    return order
  }
}

/** Close a pending checkout only after Inventory acknowledges a cancellation
 * or confirms that it has blocked the order before handoff. */
async function cancelOrder(orderId: string, accessContext: OrderAccessContext) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      items: true,
      shop: true,
      review: true,
    },
  })

  if (!order) {
    throw createHttpError(404, 'Order not found')
  }

  assertOrderAccessible(order, accessContext)

  // Reconcile against the Inventory-side SalesOrder before deciding whether this order is still
  // cancellable. The local `status` column is only advanced by the (fire-and-forget, no-retry)
  // reverse webhook or by a customer's own GET /orders/:orderId poll — without this, a customer
  // could race a shop's just-issued confirm (webhook not yet landed / customer hasn't repolled)
  // and force-cancel an order the shop already committed to and deducted stock for.
  // `refreshOrderStatusFromInventory` never throws and only ever moves `status` forward, so this
  // is safe to call unconditionally here.
  const { order: reconciledOrder } = await refreshOrderStatusFromInventory(order)

  const reason: Record<string, string> = {
    CANCELLED: 'it has already been cancelled.',
    REJECTED: 'the shop has already rejected it.',
    DELIVERED: 'it has already been delivered.',
    ACCEPTED: 'it has already been accepted by the shop.',
    PREPARING: 'the shop has already started preparing it.',
    READY_FOR_PICKUP: 'it is packed and a driver is being arranged for it.',
    OUT_FOR_DELIVERY: 'it has already been picked up for delivery.',
  }

  // ACCEPTED and READY_FOR_PICKUP go through to the bridge too: the shop's side allows it only when
  // the order has waited long enough to be packed / for a driver, and answers 409 otherwise.
  if (
    reconciledOrder.status !== 'PENDING_CONFIRMATION' &&
    !(
      (reconciledOrder.status === 'ACCEPTED' || reconciledOrder.status === 'READY_FOR_PICKUP') &&
      reconciledOrder.inventorySalesOrderId
    )
  ) {
    // The old message hardcoded "it has already been accepted by the shop" for every non-
    // cancellable status, including CANCELLED/REJECTED/DELIVERED/OUT_FOR_DELIVERY — actively
    // misleading for e.g. a customer double-tapping cancel on an order that was already
    // cancelled/rejected, or trying to cancel one that's already out for delivery. Every status
    // in `OrderStatus` that reaches this branch (i.e. anything other than
    // `PENDING_CONFIRMATION`) is covered explicitly; the fallback still derives a message from
    // the order's actual current status rather than a fixed phrase, so any future enum value
    // added here degrades gracefully instead of silently going back to a wrong hardcoded string.

    // Same code + true status as the bridge-refusal path below: which of the two paths answers
    // depends only on whether the shop's webhook has landed yet, so clients must get one shape.
    throw createHttpError(
      409,
      `Order can no longer be cancelled — ${
        reason[reconciledOrder.status] ??
        `it is already ${reconciledOrder.status.replace(/_/g, ' ').toLowerCase()}.`
      }`,
      { code: 'ORDER_NOT_CANCELLABLE', status: reconciledOrder.status },
    )
  }

  const beforeSnapshot = { status: reconciledOrder.status }

  // Bug fixed 2026-12-09: the Inventory-side cancel used to run only for orders whose checkout
  // push had come back SYNCED. A push that FAILED from this side's point of view can still have
  // created the SalesOrder (the 8s client timeout fires while Inventory is mid-write — and
  // Inventory dedupes on externalOrderId, which is exactly why the retry sweep is safe). A
  // customer who cancelled such an order got "cancelled" here while the shop's SalesOrder stayed
  // PENDING; the shop could confirm it and a driver could deliver it, and since the retry sweep
  // only re-pushes PENDING_CONFIRMATION orders and only re-cancels ones with a known
  // `inventorySalesOrderId`, nothing ever closed it. Now every linked, possibly-bridged order is
  // cancelled by externalOrderId; a 404 simply means the push never landed.
  //
  // The bridge goes FIRST so that a 409 (the shop rejected it / it was auto-cancelled at the same
  // instant) is shown to the customer as what really happened rather than overwritten with
  // CANCELLED. A bridge-initiated cancel is never echoed back as a webhook (see Inventory's
  // cancelSalesOrder), so no "the shop cancelled your order" push can race this.
  const mayHaveSalesOrder =
    Boolean(reconciledOrder.inventorySalesOrderId) ||
      reconciledOrder.inventorySyncStatus === 'SYNCED' ||
      reconciledOrder.inventorySyncStatus === 'FAILED' ||
      reconciledOrder.inventorySyncStatus === 'PENDING'

  let syncUpdate: Prisma.OrderUpdateInput = {}

  if (mayHaveSalesOrder) {
    const organizationId = reconciledOrder.inventoryTargetOrganizationId ?? reconciledOrder.shop?.inventoryOrganizationId
    try {
      if (!organizationId) throw new Error('Inventory organization is unavailable')
      const cancelled = await cancelSalesOrderInInventory({
        organizationId,
        externalOrderId: reconciledOrder.id,
        preventCreation: true,
        reason: 'CUSTOMER',
      })

      syncUpdate = {
        inventorySyncStatus: cancelled.salesOrderId === null ? 'NOT_APPLICABLE' : 'SYNCED',
        ...(cancelled.salesOrderId ? { inventorySalesOrderId: cancelled.salesOrderId } : {}),
        inventorySyncError: null,
        inventoryLastSyncedAt: new Date(),
      }
    } catch (error) {
      const status = (error as { status?: number }).status
      if (status === 409) {
        // The shop's side has moved on: it confirmed the order (customers may cancel only while
        // it is pending — the bridge refuses anything later, audit 2026-12-09) or already closed
        // it. The refusal carries the real status; apply it so the customer sees the truth here
        // and everywhere else, then fall back to a poll if it didn't.
        const latest = await applyRefusedCancelStatus(reconciledOrder, error)

        throw createHttpError(
          409,
          latest.status === 'PENDING_CONFIRMATION'
            ? 'The shop has just updated this order, so it could not be cancelled. Please refresh and check its status.'
            : `Order can no longer be cancelled — ${
                reason[latest.status] ??
                `it is already ${latest.status.replace(/_/g, ' ').toLowerCase()}.`
              }`,
          { code: 'ORDER_NOT_CANCELLABLE', status: latest.status },
        )
      }

      throw createHttpError(
        503,
        "We couldn't confirm the cancellation with the shop. Check the order status or try cancelling again in a moment.",
        { code: 'ORDER_CANCELLATION_UNCONFIRMED' },
      )
    }
  }

  const finalOrder = await prisma.order.update({
    where: { id: reconciledOrder.id },
    data: { status: 'CANCELLED', ...syncUpdate },
    include: { items: true, shop: true, review: true },
  })

  await writeAuditLog({
    actorId: accessContext.userId,
    actorType: accessContext.role,
    action: 'ORDER_CANCEL',
    entityType: 'Order',
    entityId: order.id,
    before: beforeSnapshot,
    after: { status: finalOrder.status },
  })

  return mapOrder(finalOrder)
}

const INVENTORY_ORDER_EVENT_TYPES = [
  'CONFIRMED',
  'REJECTED',
  'READY',
  'DRIVER_ASSIGNED',
  'DRIVER_UNASSIGNED',
  // The assigned driver accepted the offer. No status change — it turns the customer's "Finding a
  // driver…" into "X is on the way" (2026-12-10; the driver's name used to show as soon as an
  // offer went out, accepted or not).
  'DRIVER_ACCEPTED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'AUTO_CANCELLED',
  'CANCELLED',
  // Shop-side partial fulfilment. PARTIAL_PROPOSED carries NO status change at all (the order
  // stays PENDING on both sides while the customer decides) — it exists purely to notify the
  // customer that there is something to review.
  'PARTIAL_PROPOSED',
  'PARTIAL_ACCEPTED',
  'PARTIAL_DECLINED',
  'PARTIAL_EXPIRED',
  // The shop accepted, then found something missing while packing. The order is already smaller.
  'ITEMS_TAKEN_OFF',
  // The shop priced the photo items: the customer has to accept or remove them.
  'PHOTO_ITEMS_PRICED',
  'PHOTO_PRICES_EXPIRED',
  // The driver couldn't hand the order over and is taking it back to the shop.
  'DELIVERY_FAILED',
  // From the road, none with a status change: at the customer's door, running late, and the shop
  // was closed when the driver came for the order.
  'DRIVER_AT_DOOR',
  'DRIVER_DELAYED',
  'PICKUP_FAILED',
] as const

type InventoryOrderEventType = (typeof INVENTORY_ORDER_EVENT_TYPES)[number]

interface InventoryOrderEventInput {
  externalOrderId: string
  status: string
  eventType: InventoryOrderEventType
  assignedDriver?: { fullName: string; phone: string; vehicleType: string } | null
  // Sent on every PARTIAL_* event so the customer push can name what actually changed without a
  // second round trip back over the bridge.
  partialFulfilment?: InventoryPartialFulfilment | null
  /** ITEMS_TAKEN_OFF: everything missing so far, and the names of what went this time. */
  takenOff?: InventoryTakenOff | null
  takenOffNow?: string[]
  /** PHOTO_ITEMS_PRICED: the shop's prices. */
  photoItems?: BridgePhotoItems | null
  // Delivery-proof photo (Cloudinary URL), present on a DELIVERED event once the sibling
  // NearCart-Inventory repo sends it. Optional — see `orderEventSchema` in
  // `internal.controller.ts`.
  deliveryProofPhotoUrl?: string | null
  deliveryProofPhotoUrls?: string[] | null
  deliveredAt?: string
  /** DRIVER_AT_DOOR, DRIVER_DELAYED. */
  road?: { driverName: string; amountToCollect?: number; minutes?: number; reason?: string } | null
  /** DRIVER_ACCEPTED: when the driver accepted (ISO). */
  driverAcceptedAt?: string | null
  /** REJECTED: the shop's reason. DELIVERY_FAILED: the driver's. Shown on the customer's order. */
  rejectionReason?: string | null
  /** DELIVERY_FAILED: the driver's reason as a code. */
  failureCode?: string
}

const DELAY_REASON_COPY: Record<string, string> = {
  TRAFFIC: 'heavy traffic',
  RAIN: 'rain',
  VEHICLE: 'a vehicle problem',
  SHOP: 'a long wait at a shop',
}

/** `{shop}` becomes the shop's name: a basket from several shops is several orders, and "your order
 *  is ready" didn't say which. */
const ORDER_EVENT_NOTIFICATION_COPY: Record<
  InventoryOrderEventType,
  { title: string; body: string }
> = {
  CONFIRMED: { title: 'Order confirmed', body: '{shop} is getting your order ready.' },
  REJECTED: { title: 'Order declined', body: "{shop} couldn't take your order." },
  READY: { title: 'Order ready', body: 'Your order from {shop} is packed and waiting for a delivery partner.' },
  // Sent when an offer goes out — the driver has not said yes yet, so don't promise anyone.
  DRIVER_ASSIGNED: {
    title: 'Finding a delivery partner',
    body: "We're finding a delivery partner for your order.",
  },
  DRIVER_ACCEPTED: {
    title: 'Delivery partner on the way',
    body: 'Your delivery partner is going to {shop} to collect your order.',
  },
  DRIVER_UNASSIGNED: {
    title: 'Finding a new delivery partner',
    body: "Your delivery partner couldn't make it. We're finding another one for your order from {shop}.",
  },
  OUT_FOR_DELIVERY: {
    title: 'Out for delivery',
    body: 'Your order from {shop} is on its way!',
  },
  DELIVERED: { title: 'Order delivered', body: 'Your order from {shop} has been delivered. Enjoy!' },
  AUTO_CANCELLED: {
    title: 'Order cancelled',
    body: "{shop} didn't confirm your order in time, so it was cancelled.",
  },
  CANCELLED: {
    title: 'Order cancelled',
    body: '{shop} has cancelled your order.',
  },
  // Overwritten per-order in `applyInventoryOrderEvent` with the shop's name and the real item
  // counts — this generic wording is only a fallback for a payload with no proposal attached.
  PARTIAL_PROPOSED: {
    title: 'Your order needs your approval',
    body: 'The shop cannot supply everything you ordered — tap to review the updated order.',
  },
  // NOT "confirmed": the customer's approval hands the revised order back to the shop, which
  // still has to confirm it before anything is committed (a walk-in can take the stock while the
  // customer is deciding). Telling them "confirmed" here would be a promise we cannot keep.
  PARTIAL_ACCEPTED: {
    title: 'Sent to the shop',
    body: "Thanks! We've sent your approval to the shop — you'll hear back once they confirm.",
  },
  PARTIAL_DECLINED: {
    title: 'Order cancelled',
    body: 'You declined the updated order, so it has been cancelled. Nothing will be charged.',
  },
  PARTIAL_EXPIRED: {
    title: 'Order cancelled',
    body: "The updated order wasn't approved in time, so it has been cancelled. Nothing will be charged.",
  },
  ITEMS_TAKEN_OFF: { title: '{shop} is missing something', body: 'Your order got smaller. Tap to see it.' },
  PHOTO_ITEMS_PRICED: {
    title: 'Prices are in — please check',
    body: 'The shop priced your photo items. Tap to accept or remove them.',
  },
  PHOTO_PRICES_EXPIRED: {
    title: 'Order cancelled',
    body: "The prices for your photo items weren't accepted in time, so the order has been cancelled. Nothing will be charged.",
  },
  DELIVERY_FAILED: {
    title: "Your order couldn't be delivered",
    body: 'It is going back to {shop} and the order has been cancelled.',
  },
  DRIVER_AT_DOOR: { title: "Your order is at your door", body: 'Please come and take your order from {shop}.' },
  DRIVER_DELAYED: { title: 'Your order is running late', body: 'Your order from {shop} will take a little longer.' },
  PICKUP_FAILED: {
    title: '{shop} was closed',
    body: "Your delivery partner couldn't collect your order. We've told the shop. You can wait, or cancel for free.",
  },
}

/**
 * "Chandkheda Daily Mart can only supply 3 of your 5 items — tap to review." Built from the
 * proposal itself so the customer knows what they are being asked about before opening the app.
 * Falls back to the generic copy above when the event carries no proposal (an Inventory
 * deployment mid-rollout, or a malformed payload).
 */
function buildPartialProposedNotificationBody(
  shopName: string,
  totalItemCount: number,
  partialFulfilment: InventoryPartialFulfilment | null | undefined,
): string | null {
  if (!partialFulfilment || totalItemCount <= 0) {
    return null
  }

  const [offer, ...moreOffers] = partialFulfilment.replacements ?? []
  if (offer) {
    const more = moreOffers.length > 0 ? ` and ${moreOffers.length} more` : ''
    return `${shopName} is short of ${offer.forName}. It offers ${offer.name} instead${more}. Tap to choose.`
  }

  const removedCount = partialFulfilment.removedItems.length
  const reducedCount = partialFulfilment.reducedItems.length
  const keptCount = Math.max(0, totalItemCount - removedCount)

  if (removedCount > 0 && reducedCount > 0) {
    return `${shopName} can only partly fill your order (${keptCount} of ${totalItemCount} items, some in smaller quantities) — tap to review.`
  }

  if (removedCount > 0) {
    return `${shopName} can only supply ${keptCount} of your ${totalItemCount} items — tap to review.`
  }

  if (reducedCount > 0) {
    return `${shopName} has less stock than you ordered for ${reducedCount} item${reducedCount === 1 ? '' : 's'} — tap to review.`
  }

  return null
}

/**
 * Receiver side of the reverse notification webhook (see middleware/internalService.ts +
 * routes/internal.routes.ts) — NearCart-Inventory calls this whenever a bridged SalesOrder
 * (source: APP) changes status, since the customer/device-token relationship lives here, not
 * there. Replaces the old poll-only refreshOrderStatusFromInventory as the primary way
 * Order.status advances for bridged orders; that function stays in place as a fallback for
 * orders whose webhook call was missed (network blip, etc).
 */
async function applyInventoryOrderEvent(input: InventoryOrderEventInput): Promise<void> {
  const order = await prisma.order.findUnique({ where: { id: input.externalOrderId } })

  if (!order) {
    return
  }

  // Guard against a duplicate/out-of-order webhook call regressing an order that has already
  // reached a terminal state — e.g. a delayed CONFIRMED event arriving after a faster
  // AUTO_CANCELLED/DELIVERED call already landed. Once terminal, nothing coming through this
  // webhook should move the order (or notify the customer about it) again.
  if (TERMINAL_ORDER_STATUSES.has(order.status)) {
    if (order.status === 'CANCELLED' && input.eventType === 'DELIVERY_FAILED' && input.rejectionReason && input.failureCode) {
      // The poll knows the reason, but not whose fault it was (see customer-no-show.service).
      await recordRejectionReason(order.id, input.rejectionReason, input.failureCode)
    }
    // A status poll can finish the order before the webhook carrying its proof arrives.
    // Fill missing evidence without replaying payment, rewards, or notifications.
    if (order.status === 'DELIVERED' && input.status === 'DELIVERED' && input.eventType === 'DELIVERED') {
      const proof = deliveryPhotoData(input)
      if (proof.deliveryProofPhotoUrl) {
        await prisma.order.updateMany({
          where: {
            id: order.id,
            status: 'DELIVERED',
            deliveryProofPhotoUrl: null,
            deliveryProofPhotoUrls: { equals: Prisma.DbNull },
          },
          data: proof,
        })
      }
    }
    return
  }

  await applyPhotoLines(order.id, input.photoItems)

  const mappedStatus = mapInventorySalesOrderStatus(input.status)

  if (mappedStatus && isForwardOrderStatusTransition(order.status, mappedStatus)) {
    const updateData: Prisma.OrderUpdateInput = {
      status: mappedStatus,
      inventorySyncStatus: 'SYNCED',
      inventorySyncError: null,
      inventoryLastSyncedAt: new Date(),
    }

    if (mappedStatus === 'ACCEPTED' && !order.acceptedAt) {
      updateData.acceptedAt = new Date()
    }

    if (mappedStatus === 'DELIVERED' && !order.deliveredAt) {
      updateData.deliveredAt = input.deliveredAt ? new Date(input.deliveredAt) : new Date()
    }

    // Delivery-proof photo, when the DELIVERED event carries one. Optional field — see
    // `InventoryOrderEventInput` — so an event without it (older sibling-repo deploy, or a
    // driver who didn't capture a photo) simply leaves this untouched rather than nulling out
    // anything already stored.
    if (mappedStatus === 'DELIVERED') Object.assign(updateData, deliveryPhotoData(input))

    // See the matching comment in refreshOrderStatusFromInventory — COD/PAY_ON_PICKUP orders are
    // settled at handover and nothing else in this codebase ever writes PaymentStatus.PAID.
    if (
      mappedStatus === 'DELIVERED' &&
      order.paymentStatus === 'PENDING' &&
      (order.paymentMethod === 'COD' || order.paymentMethod === 'PAY_ON_PICKUP')
    ) {
      updateData.paymentStatus = 'PAID'
    }

    // Persist the assigned driver's identity/contact fields the first time this webhook fires
    // for this order — previously `input.assignedDriver` was only read to build the push
    // notification body below and then discarded, so an order-detail fetch could never show who
    // was delivering it. Written once (not re-written on later events for the same order) since
    // a driver reassignment mid-delivery isn't a case this webhook's `eventType` enum models.
    if (input.eventType === 'DRIVER_ASSIGNED' && input.assignedDriver) {
      updateData.driverName = input.assignedDriver.fullName
      updateData.driverPhone = input.assignedDriver.phone
      updateData.driverVehicleType = input.assignedDriver.vehicleType
      updateData.driverAssignedAt = new Date()
    }

    // A DRIVER_UNASSIGNED that also carries a forward status (the order's READY webhook was
    // missed, so READY arrives first on the unassign) used to land here and only move the status
    // — the `else if` that clears the driver below never ran, leaving the customer looking at a
    // driver who had just declined their order.
    if (input.eventType === 'DRIVER_UNASSIGNED' || input.eventType === 'PICKUP_FAILED') {
      updateData.driverName = null
      updateData.driverPhone = null
      updateData.driverVehicleType = null
      updateData.driverAssignedAt = null
    }

    await prisma.order.update({ where: { id: order.id }, data: updateData })

    // LOYALTY DISABLED 2026-09-26 (owner): delivered orders no longer earn points.
    // if (mappedStatus === 'DELIVERED') {
    //   await awardLoyaltyPointsForOrder(order)
    // }
  } else if (input.eventType === 'DRIVER_ASSIGNED' && input.assignedDriver) {
    // DRIVER_ASSIGNED doesn't map to a NearCart OrderStatus change on its own (mappedStatus is
    // null for it — see `mapInventorySalesOrderStatus`), so the branch above never runs for this
    // event type. Still needs its own write so the driver fields land at all.
    await prisma.order.update({
      where: { id: order.id },
      data: {
        driverName: input.assignedDriver.fullName,
        driverPhone: input.assignedDriver.phone,
        driverVehicleType: input.assignedDriver.vehicleType,
        driverAssignedAt: new Date(),
      },
    })
  } else if (input.eventType === 'DRIVER_UNASSIGNED' || input.eventType === 'PICKUP_FAILED') {
    // Fired when a driver declines an order and no replacement is immediately found (see
    // NearCart-Inventory's declineDriverOrder). Before this branch existed, nothing ever told
    // NearCart about an unassignment — a customer would keep seeing the declining driver's stale
    // name/phone on their order (a real "who's bringing my order" trust problem) until either a
    // new driver happened to get assigned later or the order reached a terminal state. Clearing
    // these here is the honest state: no driver is currently assigned.
    await prisma.order.update({
      where: { id: order.id },
      data: {
        driverName: null,
        driverPhone: null,
        driverVehicleType: null,
        driverAssignedAt: null,
      },
    })
  }

  // CONFIRMED (after a revised order) and PARTIAL_ACCEPTED carry the accepted proposal so this
  // side can settle its own line items/bill in the same beat — previously the payload was read
  // only for push wording and discarded. Idempotent, and never allowed to fail the webhook.
  const acceptedProposal = asUsablePartialFulfilment(input.partialFulfilment)

  if (
    (input.eventType === 'CONFIRMED' || input.eventType === 'PARTIAL_ACCEPTED') &&
    acceptedProposal &&
    isAcceptedPartialFulfilmentState(acceptedProposal.state)
  ) {
    try {
      const fullOrder = await prisma.order.findUnique({
        where: { id: order.id },
        include: { items: true, shop: true, review: true },
      })

      if (fullOrder) {
        await settleAcceptedPartialFulfilmentLocally(fullOrder, acceptedProposal)
      }
    } catch (error) {
      console.warn(
        `[NearKart] Could not settle the accepted partial fulfilment for order ${order.orderNumber} from a ${input.eventType} event:`,
        error instanceof Error ? error.message : error,
      )
    }
  }

  if (input.eventType === 'ITEMS_TAKEN_OFF') await settleTakenOff(order.id, input.takenOff)

  if ((input.eventType === 'REJECTED' || input.eventType === 'DELIVERY_FAILED') && input.rejectionReason?.trim()) {
    await recordRejectionReason(order.id, input.rejectionReason, input.failureCode)
  }

  if (input.eventType === 'DRIVER_ACCEPTED') {
    // The accept can beat a lost DRIVER_ASSIGNED: take the driver's identity from it too.
    if (input.assignedDriver && input.assignedDriver.fullName !== order.driverName) {
      await prisma.order.update({
        where: { id: order.id },
        data: {
          driverName: input.assignedDriver.fullName,
          driverPhone: input.assignedDriver.phone,
          driverVehicleType: input.assignedDriver.vehicleType,
          driverAssignedAt: new Date(),
        },
      })
    }
    await recordDriverAccepted(order.id, input.assignedDriver?.fullName ?? order.driverName, input.driverAcceptedAt)
  }

  // `customerUserId` is nullable (SetNull if the owning User is ever deleted) — there's no
  // device to notify in that case, but the status update above must still happen regardless.
  // Previously this whole function bailed out before the status update whenever
  // `customerUserId` was null, silently dropping the order out of sync with Inventory forever.
  if (!order.customerUserId) {
    return
  }

  let copy = ORDER_EVENT_NOTIFICATION_COPY[input.eventType]
  let body = copy.body

  if (input.eventType === 'DRIVER_ASSIGNED') {
    // An offer, not a yes: no push. The customer hears once the driver accepts (DRIVER_ACCEPTED);
    // before 2026-12-10 they were told "X has been assigned" for every offer, including ones the
    // driver then declined or let lapse.
    return
  } else if (input.eventType === 'DRIVER_ACCEPTED') {
    if (!input.assignedDriver) {
      return
    }
    body = `${input.assignedDriver.fullName} is going to {shop} to collect your order.`
  } else if (input.eventType === 'DRIVER_AT_DOOR') {
    const { driverName, amountToCollect = 0 } = input.road ?? {}
    copy = { title: driverName ? `${driverName} is at your door` : copy.title, body: copy.body }
    if (amountToCollect > 0) body = `Please keep ₹${amountToCollect} ready and take your order from {shop}.`
  } else if (input.eventType === 'DRIVER_DELAYED' && input.road?.minutes && input.road.reason === 'PACKING') {
    copy = { title: 'The shop needs a little longer', body: copy.body }
    body = `{shop} is busy and needs about ${input.road.minutes} more minutes to pack your order.`
  } else if (input.eventType === 'DRIVER_DELAYED' && input.road?.minutes) {
    const why = DELAY_REASON_COPY[input.road.reason ?? '']
    body = `About ${input.road.minutes} minutes later${why ? ` because of ${why}` : ''}. ${input.road.driverName} is still bringing it.`
  } else if (input.eventType === 'REJECTED' && input.rejectionReason?.trim()) {
    body = `{shop} couldn't take your order: ${input.rejectionReason.trim()}`
  } else if (input.eventType === 'DELIVERY_FAILED' && input.rejectionReason?.trim()) {
    body = `Reason: ${input.rejectionReason.trim()}. ${copy.body}`
  } else if (input.eventType === 'PHOTO_ITEMS_PRICED') {
    const lines = input.photoItems?.lines ?? []
    const priced = lines.filter((line) => line.status === 'PRICED')
    if (priced.length === 0) {
      copy = {
        title: 'About your photo items',
        body: `${order.shopName} doesn't have the items in your photos. The rest of your order continues.`,
      }
    } else {
      const amount = priced.reduce((sum, line) => sum + (line.unitPrice ?? 0) * line.quantity, 0)
      copy = {
        title: copy.title,
        body: `${order.shopName} priced your photo item${priced.length === 1 ? '' : 's'}: ₹${amount}. Tap to accept or remove.`,
      }
    }
    body = copy.body
  } else if (input.eventType === 'CONFIRMED' && order.ifMissing === 'SEND_REST' && acceptedProposal?.replacements?.some(({ accepted }) => !accepted)) {
    // Often without an answer: they were asked about something else, the time ran out, and the
    // rest goes out as they wished at checkout.
    body = buildSendRestBody(acceptedProposal)
  } else if (input.eventType === 'ITEMS_TAKEN_OFF' && input.takenOff) {
    body = buildTakenOffBody(input.takenOff, input.takenOffNow)
  } else if (input.eventType === 'PARTIAL_PROPOSED' && (await acceptInAdvance(order, input.partialFulfilment))) {
    copy = {
      title: `${order.shopName} sends the rest`,
      body: buildSendRestBody(input.partialFulfilment as InventoryPartialFulfilment),
    }
    body = copy.body
  } else if (input.eventType === 'PARTIAL_PROPOSED') {
    // Item count is only needed for this one event type, so it is fetched here rather than
    // widening the order read at the top of this function for every event.
    // Photo items the shop didn't have, or the customer took out, are no longer in the order.
    const totalItemCount = await prisma.orderItem.count({
      where: { orderId: order.id, OR: [{ photoStatus: null }, { photoStatus: { notIn: ['UNAVAILABLE', 'DECLINED'] } }] },
    })
    body =
      buildPartialProposedNotificationBody(order.shopName, totalItemCount, input.partialFulfilment) ??
      copy.body
  }

  if (order.deliverFrom && order.deliverUntil && order.deliverFrom > new Date()) {
    const when = deliveryWindowText({ from: order.deliverFrom, until: order.deliverUntil })
    if (input.eventType === 'CONFIRMED') body = `{shop} said yes. It comes ${when}.`
    if (input.eventType === 'READY') body = `Your order from {shop} is packed. It comes ${when}.`
  }

  await sendPushToCustomer(order.customerUserId, {
    title: copy.title.replace('{shop}', () => order.shopName),
    body: body.replace('{shop}', () => order.shopName),
    data: { orderId: order.id, eventType: input.eventType },
    channelId: 'order_alert',
  })
}


/**
 * "If something is missing, send the rest": the customer said yes at checkout, so nobody waits for
 * an answer. Only while at least half of the order is left; for less than that we ask after all.
 */
async function acceptInAdvance(
  order: Pick<Order, 'id' | 'orderNumber' | 'ifMissing' | 'customerUserId'>,
  value: unknown,
): Promise<boolean> {
  const proposal = asUsablePartialFulfilment(value)
  if (order.ifMissing !== 'SEND_REST' || !order.customerUserId || !proposal) return false
  // They agreed to get less, not to get something else.
  if (proposal.replacements?.length) return false
  if (!(proposal.proposedTotal * 2 >= proposal.originalTotal)) return false

  try {
    const answered = await respondToPartialFulfilment(
      order.id,
      { userId: order.customerUserId, role: 'CUSTOMER' },
      { accepted: true, agreedInAdvance: true },
    )
    return !('responseIgnored' in answered)
  } catch (error) {
    console.warn(
      `[NearKart] Could not accept the smaller order ${order.orderNumber} for its customer; asking them instead:`,
      error instanceof Error ? error.message : error,
    )
    return false
  }
}

function joinNames(names: string[]): string {
  return names.length > 2 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : names.join(' and ')
}

function buildTakenOffBody(takenOff: InventoryTakenOff, now: string[] | undefined): string {
  const missing = joinNames(now?.length ? now : takenOff.items.map((item) => item.name))
  return [
    `While packing, the shop found it doesn't have enough: ${missing}.`,
    takenOff.amountPayable != null ? `You pay ₹${takenOff.amountPayable} now.` : '',
    takenOff.customerMayCancel ? "You can cancel if you don't want the rest." : '',
  ].filter(Boolean).join(' ')
}

/** Brings this app's items and bill in line with what the shop took out. Never throws. */
async function settleTakenOff(orderId: string, takenOff: InventoryTakenOff | null | undefined): Promise<OrderWithRelations | null> {
  if (!Array.isArray(takenOff?.items)) return null

  try {
    const order = await prisma.order.findUnique({ where: { id: orderId }, include: { items: true, shop: true, review: true } })
    if (!order) return null
    const entries = takenOff.items.map((item) => ({ ...item, quantity: item.fromQuantity, lineTotal: 0, reason: null }))
    const { order: settled } = await settleAcceptedPartialFulfilmentLocally(order, {
      state: 'ACCEPTED',
      proposedAt: takenOff.at,
      respondedAt: takenOff.at,
      expiresAt: takenOff.at,
      note: null,
      removedItems: entries.filter((item) => item.toQuantity === 0),
      reducedItems: entries.filter((item) => item.toQuantity > 0),
      originalTotal: takenOff.originalTotal,
      proposedTotal: takenOff.total,
      proposedAmountPayable: takenOff.amountPayable,
    })
    return settled
  } catch (error) {
    console.warn(`[NearKart] Could not take the missing items out of order ${orderId}:`, error instanceof Error ? error.message : error)
    return null
  }
}

function buildSendRestBody(proposal: InventoryPartialFulfilment): string {
  const missing = joinNames([...proposal.removedItems, ...proposal.reducedItems].map((item) => item.name))
  const total = proposal.proposedAmountPayable
  return `Not enough in the shop: ${missing}. As you asked, the rest is on its way.${total != null ? ` You pay ₹${total}.` : ''}`
}

/* ────────────────────────────────────────────────────────────────────────────────────────────
 * Shop-side PARTIAL FULFILMENT — the customer's half.
 *
 * The shop opened this order in its back office, found it could only supply some of it, and
 * proposed a reduced version instead of confirming or rejecting. The order is still
 * PENDING_CONFIRMATION on both sides and nothing has been committed: no stock has moved, no
 * money has changed, nothing has been cancelled. This is where the customer says yes or no.
 *
 * NearCart-Inventory owns the proposal and is the single source of truth for it — it is read
 * live on every fetch (see `refreshOrderStatusFromInventory`) and never stored here. What this
 * app DOES own is the customer's bill, which is why the coupon/loyalty re-check below happens
 * here and is pushed back across the bridge: the shop and the driver must be told to collect the
 * same figure the customer just approved.
 * ──────────────────────────────────────────────────────────────────────────────────────────── */

interface PartialFulfilmentDiscountAdjustment {
  type: 'COUPON' | 'LOYALTY'
  code?: string | null
  message: string
}

/**
 * Matches the shop's proposal entries (which carry INVENTORY catalog ids) onto this app's own
 * `OrderItem` rows. Variant ids are tried first and product ids second, because an order can
 * legitimately contain two variants of the same product — matching on product alone would then
 * reduce the wrong line. Each OrderItem can be claimed once.
 */
function matchProposalEntriesToOrderItems<
  TEntry extends { productId: string | null; variantId: string | null },
>(items: OrderWithRelations['items'], entries: TEntry[]): Map<string, TEntry> {
  const matched = new Map<string, TEntry>()
  const claimed = new Set<string>()

  for (const entry of entries) {
    if (!entry.variantId) {
      continue
    }

    const item = items.find(
      (candidate) => !claimed.has(candidate.id) && candidate.inventoryVariantId === entry.variantId,
    )

    if (item) {
      claimed.add(item.id)
      matched.set(item.id, entry)
    }
  }

  for (const entry of entries) {
    if (matched.size === entries.length) {
      break
    }

    if ([...matched.values()].includes(entry) || !entry.productId) {
      continue
    }

    const item = items.find(
      (candidate) =>
        !claimed.has(candidate.id) &&
        // Two sizes of one product: with both sizes known, the other one is not a match. Once the
        // missing size was gone, a second pass took the remaining one out as well.
        !(entry.variantId && candidate.inventoryVariantId) &&
        (candidate.inventoryProductId ?? candidate.storeProductId) === entry.productId,
    )

    if (item) {
      claimed.add(item.id)
      matched.set(item.id, entry)
    }
  }

  return matched
}

/**
 * Re-derives the customer's bill for the reduced basket, and drops any discount that no longer
 * legitimately applies. Two rules, both about never handing out money that wasn't earned:
 *
 *  - a coupon with a minimum spend the reduced subtotal no longer meets is removed outright, and
 *    the customer is told why (it would otherwise be a discount they didn't qualify for);
 *  - the combined discount is capped at the order's own pre-discount total, so a discount can
 *    never exceed what is left of the order.
 */
async function recomputeDiscountsForReducedOrder(
  order: OrderWithRelations,
  newSubtotal: number,
): Promise<{
  discountAmount: number
  couponCode: string | null
  couponDropped: boolean
  loyaltyDiscount: number
  totalAmount: number
  adjustments: PartialFulfilmentDiscountAdjustment[]
}> {
  const adjustments: PartialFulfilmentDiscountAdjustment[] = []
  // DELIBERATE: the stored `deliveryFee` is reused verbatim, never recomputed. Fewer items does
  // not mean a shorter ride — the driver still covers the same distance — and for an order priced
  // as part of a multi-shop cluster (see `delivery-pricing.service.ts`) re-deriving it here would
  // also need the rest of the basket, which no longer exists by this point. Same for
  // `weatherSurchargeFee`.
  const preDiscountTotal =
    newSubtotal + order.deliveryFee + order.weatherSurchargeFee + order.platformFee

  const loyaltyDiscount =
    (await getLoyaltyRedemptionForOrder(order.id))?.discountAmount ?? 0
  // `Order.discountAmount` is the combined coupon + loyalty figure (there is no separate column
  // — see `createOrder`), so the coupon's own share is whatever is left after loyalty.
  let couponDiscount = Math.max(0, order.discountAmount - loyaltyDiscount)
  let couponCode = order.couponCode ?? null
  let couponDropped = false

  if (couponCode && couponDiscount > 0) {
    const coupon = await prisma.coupon.findUnique({ where: { code: couponCode } })

    if (coupon && newSubtotal < coupon.minOrderAmount) {
      adjustments.push({
        type: 'COUPON',
        code: couponCode,
        message: `Coupon ${couponCode} no longer applies — the updated order is below its ₹${coupon.minOrderAmount} minimum, so the discount has been removed.`,
      })
      couponDiscount = 0
      couponCode = null
      couponDropped = true
    }
  }

  let discountAmount = couponDiscount + loyaltyDiscount

  if (discountAmount > preDiscountTotal) {
    adjustments.push({
      type: 'LOYALTY',
      message:
        'Your discount was larger than the updated order, so only part of it could be applied to this order.',
    })
    discountAmount = preDiscountTotal
  }

  return {
    discountAmount,
    couponCode,
    couponDropped,
    loyaltyDiscount: Math.min(loyaltyDiscount, discountAmount),
    totalAmount: Math.max(0, preDiscountTotal - discountAmount),
    adjustments,
  }
}

function isAcceptedPartialFulfilmentState(state: string): boolean {
  return state === 'CUSTOMER_ACCEPTED' || state === 'ACCEPTED'
}

/**
 * What applying a proposal to this order's CURRENT line items would change. Naturally
 * idempotent: once applied, the removed lines are gone (nothing left to match) and the reduced
 * lines already sit at `toQuantity`, so `needsApply` comes back false on a second pass.
 */
function planPartialFulfilmentForOrder(
  order: OrderWithRelations,
  proposal: InventoryPartialFulfilment,
) {
  const replacements = (proposal.replacements ?? []).filter((replacement) => replacement.accepted === true)
  const replacementVariantIds = new Set(replacements.map((replacement) => replacement.variantId))
  // On a second pass the replacements are in the order already. Another size of the missing item
  // has the same product id, so without this it would be taken for the missing item and removed.
  const ordered = order.items.filter((item) => !replacementVariantIds.has(item.inventoryVariantId ?? ''))
  const removedByItemId = matchProposalEntriesToOrderItems(ordered, proposal.removedItems ?? [])
  const reducedByItemId = matchProposalEntriesToOrderItems(ordered, proposal.reducedItems ?? [])
  const addedItems = replacements.filter(
    ({ variantId }) => !order.items.some((item) => item.inventoryVariantId === variantId),
  )

  const keptItems = order.items
    .filter((item) => !removedByItemId.has(item.id))
    .map((item) => {
      const reduced = reducedByItemId.get(item.id)
      const quantity = reduced ? reduced.toQuantity : item.quantity

      return {
        id: item.id,
        quantity,
        lineTotal: item.photoStatus && item.photoStatus !== 'ACCEPTED' ? 0 : item.price * quantity,
        changed: quantity !== item.quantity,
      }
    })

  return {
    removedItemIds: [...removedByItemId.keys()],
    keptItems,
    addedItems,
    newSubtotal: [...keptItems, ...addedItems].reduce((sum, item) => sum + item.lineTotal, 0),
    needsApply: removedByItemId.size > 0 || addedItems.length > 0 || keptItems.some((item) => item.changed),
  }
}

/**
 * Brings this app's copy of an order in line with a proposal the customer has accepted (state
 * CUSTOMER_ACCEPTED, or ACCEPTED once the shop confirmed it): drops/reduces the lines and
 * re-derives the bill. Safe to call any number of times — a second call finds nothing left to
 * change and returns the order untouched. Called from the customer's own answer, from a replayed
 * answer, from the CONFIRMED/PARTIAL_ACCEPTED webhooks (which carry the proposal precisely so this
 * side can settle in the same beat) and from the order-detail poll, so a lost response on any one
 * of those paths can no longer leave the customer's bill out of step with what the driver
 * collects.
 */
async function settleAcceptedPartialFulfilmentLocally(
  order: OrderWithRelations,
  proposal: InventoryPartialFulfilment,
): Promise<{ order: OrderWithRelations; adjustments: PartialFulfilmentDiscountAdjustment[] }> {
  if (order.status === 'CANCELLED' || order.status === 'REJECTED') {
    return { order, adjustments: [] }
  }

  const plan = planPartialFulfilmentForOrder(order, proposal)

  if (!plan.needsApply) {
    return { order, adjustments: [] }
  }

  const matchedCount =
    plan.removedItemIds.length + plan.keptItems.filter((item) => item.changed).length
  const proposedCount = (proposal.removedItems?.length ?? 0) + (proposal.reducedItems?.length ?? 0)

  if (matchedCount < proposedCount) {
    // Not fatal: the shop's copy of the order is authoritative for what actually gets packed.
    // Loud in the logs because it means the two item lists have drifted and this order's local
    // line items may not mirror what the customer receives.
    console.warn(
      `[NearKart] ${proposedCount - matchedCount} item(s) in the partial-fulfilment proposal for order ${order.orderNumber} could not be matched to a local OrderItem.`,
    )
  }

  const revised = await recomputeDiscountsForReducedOrder(order, plan.newSubtotal)

  const updatedOrder = await prisma.$transaction(async (transaction) => {
    if (plan.removedItemIds.length > 0) {
      await transaction.orderItem.deleteMany({ where: { id: { in: plan.removedItemIds } } })
    }

    for (const item of plan.keptItems) {
      if (!item.changed) {
        continue
      }

      await transaction.orderItem.update({
        where: { id: item.id },
        data: { quantity: item.quantity, lineTotal: item.lineTotal },
      })
    }

    for (const item of plan.addedItems) {
      await transaction.orderItem.create({
        data: {
          orderId: order.id,
          storeProductId: item.productId,
          inventoryProductId: item.productId,
          inventoryVariantId: item.variantId,
          name: item.name,
          brand: item.brand,
          size: item.size,
          image: item.imageUrl,
          price: item.unitPrice,
          mrp: item.mrp,
          quantity: item.quantity,
          lineTotal: item.lineTotal,
        },
      })
    }

    if (revised.couponDropped && order.couponCode) {
      // Give the code back: the redemption never applied to anything in the end, so it must not
      // count against the customer's per-user limit or the coupon's global usage cap.
      await transaction.couponRedemption.deleteMany({ where: { orderId: order.id } })
      await transaction.coupon.updateMany({
        where: { code: order.couponCode, timesRedeemed: { gt: 0 } },
        data: { timesRedeemed: { decrement: 1 } },
      })
    }

    return transaction.order.update({
      where: { id: order.id },
      data: {
        // Status deliberately UNCHANGED. The customer's approval hands the order back to the
        // shop, which has to confirm it before any stock moves (a walk-in can take the promised
        // stock while the customer is deciding). The real ACCEPTED arrives on the CONFIRMED
        // webhook / poll once the shop commits.
        //
        // The line items and money ARE applied now: they are exactly what the customer agreed
        // to. If the shop never confirms, the order is cancelled wholesale anyway.
        subtotal: plan.newSubtotal,
        discountAmount: revised.discountAmount,
        couponCode: revised.couponCode,
        totalAmount: revised.totalAmount,
        inventorySyncStatus: 'SYNCED',
        inventorySyncError: null,
        inventoryLastSyncedAt: new Date(),
      },
      include: { items: true, shop: true, review: true },
    })
  })

  return { order: updatedOrder, adjustments: revised.adjustments }
}

/** Shape check for the `partialFulfilment` a webhook carries (passed through unvalidated). */
function asUsablePartialFulfilment(value: unknown): InventoryPartialFulfilment | null {
  if (!value || typeof value !== 'object') {
    return null
  }

  const candidate = value as Partial<InventoryPartialFulfilment>

  if (
    typeof candidate.state !== 'string' ||
    !Array.isArray(candidate.removedItems) ||
    !Array.isArray(candidate.reducedItems)
  ) {
    return null
  }

  return candidate as InventoryPartialFulfilment
}

/**
 * The customer answered a proposal the shop no longer needs answered (it rejected, cancelled or
 * otherwise moved the order on first). Applies the shop's real status when we have it and returns
 * the order with no proposal and `responseIgnored: true`, so the client simply shows what really
 * happened. Never throws on the apply — the read is what matters to the customer.
 */
async function answerPartialResponseQuietly(
  order: OrderWithRelations,
  bridgeStatus: (Pick<InventorySalesOrderStatusResponse, 'status'> & Partial<InventorySalesOrderStatusResponse>) | null,
) {
  let latest = order

  if (bridgeStatus) {
    try {
      latest = (await applyInventoryStatusSnapshot(order, bridgeStatus)).order
    } catch (error) {
      console.warn(
        `[NearKart] Could not record the shop's status for order ${order.orderNumber} after a late partial-fulfilment answer:`,
        error instanceof Error ? error.message : error,
      )
    }
  }

  const loyaltyRedemption = await getLoyaltyRedemptionForOrder(latest.id)

  return {
    ...mapOrder(latest),
    loyaltyRedemption,
    partialFulfilment: null,
    discountAdjustments: [] as PartialFulfilmentDiscountAdjustment[],
    responseIgnored: true,
  }
}

/**
 * `POST /api/orders/:orderId/partial-response` — the customer approves or refuses the shop's
 * reduced order.
 *
 * Order of operations matters: the bridge call goes FIRST, because it is the side that actually
 * commits anything (accepting there applies the reduced items, confirms the order and moves
 * stock; declining cancels it). Only once that has succeeded are this app's own rows brought in
 * line with it — so a failed bridge call leaves the customer's order exactly as it was, with the
 * proposal still open for them to answer again, rather than desynced.
 */
async function respondToPartialFulfilment(
  orderId: string,
  accessContext: OrderAccessContext,
  input: { accepted: boolean; agreedInAdvance?: boolean; replacementIds?: string[] },
) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: true, shop: true, review: true },
  })

  if (!order) {
    throw createHttpError(404, 'Order not found')
  }

  assertOrderAccessible(order, accessContext)

  // Already closed here (the shop rejected/cancelled before the customer answered, and that
  // reached us): nothing left to answer — return the real status instead of an error.
  if (TERMINAL_ORDER_STATUSES.has(order.status)) {
    return answerPartialResponseQuietly(order, null)
  }

  if (!order.inventorySalesOrderId || !order.shop?.inventoryOrganizationId) {
    throw createHttpError(409, 'This order is not waiting for your approval.')
  }

  let bridgeStatus: Awaited<ReturnType<typeof getInventorySalesOrderStatus>>

  try {
    bridgeStatus = await getInventorySalesOrderStatus(order.id)
  } catch (error) {
    console.warn(
      `[NearKart] Could not read the partial-fulfilment proposal for order ${order.orderNumber}:`,
      error instanceof Error ? error.message : error,
    )

    throw createHttpError(
      503,
      "We couldn't reach the shop just now. Please try again in a moment.",
      { code: 'SHOP_UNAVAILABLE' },
    )
  }

  const proposal = bridgeStatus.partialFulfilment
  const bridgeOrderStatus = mapInventorySalesOrderStatus(bridgeStatus.status)
  // The shop has moved the order on (rejected/cancelled it, or confirmed the original) while the
  // customer was deciding. Bug fixed 2026-12-09: this was a 409 and the order kept showing
  // "waiting for your approval". Now the answer is a quiet no-op that reports the real status.
  const shopMovedOn = Boolean(bridgeOrderStatus) && bridgeOrderStatus !== 'PENDING_CONFIRMATION'

  if (shopMovedOn && (!proposal || proposal.state === 'AWAITING_CUSTOMER')) {
    return answerPartialResponseQuietly(order, bridgeStatus)
  }

  if (!proposal) {
    throw createHttpError(409, 'There is nothing to approve on this order.')
  }

  if (proposal.state !== 'AWAITING_CUSTOMER') {
    // Replay of an answer the shop's side ALREADY holds. Bug fixed 2026-12-09: this used to be a
    // flat 409 — but the bridge call below is the step that commits, and it can succeed on the
    // Inventory side while its response never makes it back here (the 8s client timeout, a
    // dropped connection) or while the local write after it fails. The customer then saw an
    // error, tapped again, got "You have already approved…", and this app's copy of the order
    // kept the ORIGINAL lines and total forever while the shop and driver worked from the reduced
    // ones. Inventory treats a repeat answer as a successful no-op; this side now does the same
    // and settles its own copy to match instead of refusing.
    if (input.accepted && isAcceptedPartialFulfilmentState(proposal.state)) {
      const settled = await settleAcceptedPartialFulfilmentLocally(order, proposal)
      const loyaltyRedemption = await getLoyaltyRedemptionForOrder(settled.order.id)

      return {
        ...mapOrder(settled.order),
        loyaltyRedemption,
        partialFulfilment: proposal,
        discountAdjustments: settled.adjustments,
      }
    }

    if (!input.accepted && proposal.state === 'DECLINED') {
      const cancelled = order.status === 'PENDING_CONFIRMATION'
        ? await prisma.order.update({
            where: { id: order.id },
            data: {
              status: 'CANCELLED',
              inventorySyncStatus: 'SYNCED',
              inventorySyncError: null,
              inventoryLastSyncedAt: new Date(),
            },
            include: { items: true, shop: true, review: true },
          })
        : order
      const loyaltyRedemption = await getLoyaltyRedemptionForOrder(cancelled.id)

      return {
        ...mapOrder(cancelled),
        loyaltyRedemption,
        partialFulfilment: proposal,
        discountAdjustments: [],
      }
    }

    if (bridgeOrderStatus && TERMINAL_ORDER_STATUSES.has(bridgeOrderStatus)) {
      // e.g. the proposal EXPIRED and the order was cancelled — show that, don't argue about it.
      return answerPartialResponseQuietly(order, bridgeStatus)
    }

    const alreadyAnswered: Record<string, string> = {
      ACCEPTED: 'You have already approved the updated order.',
      DECLINED: 'You have already declined the updated order.',
      EXPIRED: 'This updated order expired before it was approved, so the order was cancelled.',
    }

    throw createHttpError(409, alreadyAnswered[proposal.state] ?? 'This order is not waiting for your approval.')
  }

  // Pure computation — nothing is written before the bridge call.
  const answered: InventoryPartialFulfilment = {
    ...proposal,
    replacements: proposal.replacements?.map((replacement) => ({
      ...replacement,
      accepted: input.replacementIds?.includes(replacement.itemId) ?? false,
    })),
  }
  const plan = planPartialFulfilmentForOrder(order, answered)

  if (input.accepted && plan.newSubtotal <= 0) {
    throw createHttpError(409, 'Nothing is left in this order. Take something instead, or cancel the order.', { code: 'ORDER_EMPTY' })
  }

  const revised = await recomputeDiscountsForReducedOrder(order, plan.newSubtotal)

  const bridgeResult = await respondToInventoryPartialFulfilment({
    organizationId: order.shop.inventoryOrganizationId,
    externalOrderId: order.id,
    accepted: input.accepted,
    agreedInAdvance: input.agreedInAdvance,
    replacementIds: input.accepted ? input.replacementIds : undefined,
    // Only meaningful on acceptance — a declined order is cancelled and owes nothing.
    ...(input.accepted
      ? {
          revisedPayment: {
            discountTotal: revised.discountAmount,
            loyaltyDiscount: revised.loyaltyDiscount,
            couponCode: revised.couponCode,
            amountPayable: revised.totalAmount,
          },
        }
      : {}),
  })

  // `applied: false` with the order no longer pending = the shop rejected/cancelled/confirmed it
  // between our read and this answer. Nothing was applied over there, so nothing is applied here.
  if (bridgeResult.applied === false) {
    const resultStatus = mapInventorySalesOrderStatus(bridgeResult.status)

    if (resultStatus && resultStatus !== 'PENDING_CONFIRMATION' &&
        !(input.accepted && bridgeResult.partialFulfilment && isAcceptedPartialFulfilmentState(bridgeResult.partialFulfilment.state))) {
      return answerPartialResponseQuietly(order, { status: bridgeResult.status, partialFulfilment: bridgeResult.partialFulfilment })
    }
  }

  const beforeSnapshot = {
    status: order.status,
    subtotal: order.subtotal,
    totalAmount: order.totalAmount,
  }

  const updatedOrder = input.accepted
    ? (await settleAcceptedPartialFulfilmentLocally(order, answered)).order
    : // Mirrors what the shop's side did (`cancelSalesOrder` — CANCELLED, no stock reversal
      // because nothing was ever deducted for a pending order).
      await prisma.order.update({
        where: { id: order.id },
        data: {
          status: 'CANCELLED',
          inventorySyncStatus: 'SYNCED',
          inventorySyncError: null,
          inventoryLastSyncedAt: new Date(),
        },
        include: { items: true, shop: true, review: true },
      })

  await writeAuditLog({
    actorId: accessContext.userId,
    actorType: accessContext.role,
    action: input.accepted ? 'ORDER_PARTIAL_ACCEPT' : 'ORDER_PARTIAL_DECLINE',
    entityType: 'Order',
    entityId: order.id,
    before: beforeSnapshot,
    after: {
      status: updatedOrder.status,
      subtotal: updatedOrder.subtotal,
      totalAmount: updatedOrder.totalAmount,
    },
  })

  const loyaltyRedemption = await getLoyaltyRedemptionForOrder(updatedOrder.id)

  return {
    ...mapOrder(updatedOrder),
    loyaltyRedemption,
    partialFulfilment: bridgeResult.partialFulfilment ?? null,
    // Empty on the happy path. Non-empty means a discount the customer had at checkout no longer
    // survives the reduced order — the client is expected to surface these verbatim.
    discountAdjustments: input.accepted ? revised.adjustments : [],
  }
}


/**
 * How many orders in a customer's list may be checked against the bridge in one request, and how
 * long the whole batch gets before the list gives up on it.
 *
 * The orders list can hold years of history, and each lookup is a real HTTP round trip to the
 * shop's back office — one call per order would make the list unusably slow. Only orders that can
 * still change (non-terminal, actually bridged) are looked at, the newest few at that, and the
 * batch is bounded by a wall-clock budget well below `inventoryRequestTimeoutMs` (8s) because a
 * list that hangs is worse than a slightly stale row.
 */
const ORDER_LIST_RECONCILE_MAX_LOOKUPS = 5
const ORDER_LIST_RECONCILE_BUDGET_MS = 1_500
/**
 * An order past PENDING_CONFIRMATION is re-checked from the list at most this often (the detail
 * view always polls). Pending orders are checked on every list load, as before, because that is
 * the only way the list learns a proposal is waiting on the customer.
 */
const ORDER_LIST_RECONCILE_MIN_INTERVAL_SECONDS = 60

/**
 * Reconciles the customer's newest live orders against the shop's side, so the list doesn't show
 * a stale status when a webhook was lost (audit 2026-12-09 — before this, only the order-detail
 * poll healed a lost event; the list stayed on "Pending" until the customer opened the order).
 * Same work as the detail view (`reconcileOrderWithInventory`), bounded: at most
 * ORDER_LIST_RECONCILE_MAX_LOOKUPS bridge calls, a 1.5s budget, and a per-order throttle.
 *
 * Returns the refreshed rows (by id) and the proposals currently waiting on the customer, for the
 * "action needed" badge. Fail-soft in every direction: an unreachable, slow or partially-failing
 * bridge yields fewer (or no) entries and never an error.
 */
async function reconcileOrdersForList(
  orders: Array<{ id: string; status: OrderStatus; inventorySalesOrderId: string | null }>,
): Promise<{
  refreshed: Map<string, OrderWithRelations>
  awaiting: Map<string, InventoryPartialFulfilment>
}> {
  const refreshed = new Map<string, OrderWithRelations>()
  const awaiting = new Map<string, InventoryPartialFulfilment>()

  const live = orders
    .filter((order) => !TERMINAL_ORDER_STATUSES.has(order.status) && Boolean(order.inventorySalesOrderId))
    .slice(0, ORDER_LIST_RECONCILE_MAX_LOOKUPS)

  if (live.length === 0) {
    return { refreshed, awaiting }
  }

  const work = (async () => {
    const due: string[] = []

    for (const order of live) {
      if (order.status === 'PENDING_CONFIRMATION') {
        due.push(order.id)
        continue
      }

      try {
        if (await kvSetNx(`order-list-refresh:${order.id}`, '1', ORDER_LIST_RECONCILE_MIN_INTERVAL_SECONDS)) {
          due.push(order.id)
        }
      } catch {
        due.push(order.id)
      }
    }

    if (due.length === 0) {
      return
    }

    const rows = await prisma.order.findMany({
      where: { id: { in: due } },
      include: { items: true, shop: true, review: true },
    })

    await Promise.allSettled(
      rows.map(async (row) => {
        const result = await reconcileOrderWithInventory(row)
        refreshed.set(row.id, result.order)

        if (result.partialFulfilment?.state === 'AWAITING_CUSTOMER') {
          awaiting.set(row.id, result.partialFulfilment)
        }
      }),
    )
  })().catch((error) => {
    console.warn(
      '[NearKart] Could not reconcile the orders list with the shop side:',
      error instanceof Error ? error.message : error,
    )
  })

  // Whatever has landed by the deadline is what the list shows. Stragglers keep running harmlessly
  // (each swallows its own errors, and what they write is picked up by the next load).
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      setTimeout(resolve, ORDER_LIST_RECONCILE_BUDGET_MS).unref?.()
    }),
  ])

  return { refreshed: new Map(refreshed), awaiting: new Map(awaiting) }
}

/** The customer accepts some (or none) of the priced photo items; the rest are removed. */
async function respondToPhotoItems(
  orderId: string,
  accessContext: OrderAccessContext,
  input: { acceptedItemIds: string[] },
) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: true, shop: true, review: true },
  })

  if (!order) {
    throw createHttpError(404, 'Order not found')
  }

  assertOrderAccessible(order, accessContext)

  if (TERMINAL_ORDER_STATUSES.has(order.status)) {
    return getOrderById(orderId, accessContext)
  }

  const organizationId = order.inventoryTargetOrganizationId ?? order.shop?.inventoryOrganizationId

  if (!order.inventorySalesOrderId || !organizationId) {
    throw createHttpError(409, 'This order is not waiting for your approval.')
  }

  // Photo items lift the minimum order at checkout (they have no price yet), so it has to be
  // checked here: otherwise any photo, removed once priced, gets a tiny order past the minimum.
  const accepted = new Set(input.acceptedItemIds)
  const priced = order.items.filter((item) => item.photoStatus === 'PRICED')
  const kept = order.items.filter((item) =>
    item.photoStatus === 'PRICED' ? accepted.has(item.id) : !item.photoStatus || item.photoStatus === 'ACCEPTED',
  )
  const keptTotal = kept.reduce((sum, item) => sum + item.price * item.quantity, 0)
  const minimum = order.shop?.minimumOrderAmount ?? 0

  if (priced.some((item) => !accepted.has(item.id)) && kept.length > 0 && keptTotal < minimum) {
    throw createHttpError(
      409,
      `This shop's minimum order is ₹${minimum}, and without those items your order would be ₹${keptTotal}. Keep them, or cancel the order.`,
      { code: 'BELOW_MINIMUM_ORDER' },
    )
  }

  let answer: Awaited<ReturnType<typeof respondToInventoryPhotoItems>>

  try {
    answer = await respondToInventoryPhotoItems({
      organizationId,
      externalOrderId: order.id,
      acceptedLineIds: input.acceptedItemIds,
    })
  } catch (error) {
    console.warn(
      `[NearKart] Could not send the photo item answer for order ${order.orderNumber}:`,
      error instanceof Error ? error.message : error,
    )
    throw createHttpError(503, "We couldn't reach the shop just now. Please try again in a moment.", {
      code: 'SHOP_UNAVAILABLE',
    })
  }

  await applyPhotoLines(order.id, answer.photoItems)

  if (answer.status === 'CANCELLED') {
    await prisma.order.updateMany({
      where: { id: order.id, status: 'PENDING_CONFIRMATION' },
      data: { status: 'CANCELLED' },
    })
  }

  return getOrderById(orderId, accessContext)
}

export {
  assertOrderAccessible,
  reconcileOrderWithInventory,
  respondToPhotoItems,
  applyInventoryOrderEvent,
  INVENTORY_ORDER_EVENT_TYPES,
  buildInventoryPaymentPayload,
  cancelOrder,
  createOrder,
  getCheckoutRequest,
  getOrderById,
  reconcileOrdersForList,
  reconcileFailedInventorySyncs,
  respondToPartialFulfilment,
}
