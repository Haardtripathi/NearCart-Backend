import { Prisma, type Shop } from '@prisma/client'

import prisma from '../lib/prisma'
import env from '../config/env'
import { getCachedJson, shopDirectoryCacheKey } from '../lib/cache'
import { buildEtaRange, getDeliveryEtaMinutes, type DeliveryTimes, type EtaRange } from './delivery-eta.service'
import { getShopDeliveryTimes } from './shop-delivery-times.service'
import { getShopRatingSummaries, getShopRatingSummary } from './order-review.service'
import {
  checkInventoryAvailability,
  getInventoryCatalogProduct,
  listInventoryCatalog,
  searchInventoryShops,
  listInventoryMarketplaceOrganizations,
  type InventoryAvailabilityResponse,
  type InventoryCatalogItem,
  type InventoryCatalogResponse,
} from './inventory-client.service'
import { getWeatherFeeForCondition, getWeatherImpact } from './weather.service'
import { createHttpError } from '../utils/httpError'
import {
  assertWithinServiceArea,
  buildBoundingBox,
  computeDeliveryFee,
  effectiveServiceRadiusKm,
  haversineDistanceKm,
} from '../utils/geo'
import { resolveBasketDeliveryAllocation } from './delivery-pricing.service'
import type { BasketAllocation } from './delivery-pricing.service'
import {
  SHOP_HOURS_SELECT,
  assertDeliverySlot,
  assertShopIsOpenToday,
  assertShopOffersDelivery,
  getDeliverySlots,
  getShopClosedInfo,
  getShopHoursText,
  getShopTodayStatus,
  isShopOpenNow,
} from '../utils/shop-availability'
import { buildShopSearchWhere, filterShopsBySearch, parseShopSearch } from '../utils/shop-search'
import type {
  CartValidationItemInput,
  PublicCartValidationInput,
  ShopCatalogQueryInput,
} from '../validation/public.validation'

interface CustomerCoordinates {
  latitude: number
  longitude: number
}

const PUBLIC_SHOP_WHERE = {
  approvalStatus: 'APPROVED' as const,
  isActive: true,
  publicCatalogEnabled: true,
}

// Shared with listPublicShops and the search/trending fan-out below — a shop is only
// eligible for any customer-facing browsing surface once it's both approved/active/
// storefront-enabled AND actually mapped to a live inventory org+branch (getMappedPublicShop
// enforces the same pair of conditions one-shop-at-a-time via a 409; this is the list-level
// equivalent so unmapped shops never appear as fan-out candidates in the first place).
const PUBLIC_MAPPED_SHOP_WHERE = {
  ...PUBLIC_SHOP_WHERE,
  inventoryOrganizationId: { not: null },
  inventoryBranchId: { not: null },
}

// The apps only offer delivery, so a pickup-only shop's products and category would lead customers
// to a shop they can't order from.
const PUBLIC_DELIVERING_SHOP_WHERE = {
  ...PUBLIC_MAPPED_SHOP_WHERE,
  deliveryEnabled: true,
}

// Platform default "nearby" radius (km), used when a shop hasn't configured its own
// `serviceRadiusKm`. 2026-09-24 (owner): 3 km — this was a separate hardcoded 15 km while checkout
// used env's 10 km, so a customer saw shops 7 km away that were never meant to be "nearby". Both
// now read the same env value. A shop owner may still set a larger radius for their own shop.
const DEFAULT_SHOP_MATCH_RADIUS_KM = env.defaultServiceRadiusKm

// `includeNearby`: how far from the customer a shop that can't deliver to them is still shown,
// greyed out as "Too far to deliver".
const TOO_FAR_SHOPS_WITHIN_KM = 6

// v1 bounded-fan-out tuning — see searchPublicCatalog/listTrendingProducts. No cross-shop
// search index exists; this trades completeness for a hard ceiling on concurrent outbound
// calls to the NearCart-Inventory bridge per customer request.
const SEARCH_FANOUT_SHOP_CAP = 15
const SEARCH_PER_SHOP_RESULT_CAP = 8
// Items read per shop for a query of several words, before keeping those that match every word.
const SEARCH_MULTI_WORD_FETCH = 60
const TRENDING_FANOUT_SHOP_CAP = 10
const TRENDING_PER_SHOP_RESULT_CAP = 6

// Exactly the columns the public shop summary/list response is built from — `Shop` has ~35
// columns and the list renders ~15 of them, and this query is the one that grows with the size
// of the whole marketplace. `mapPublicShopSummary`, `getShopTodayStatus`, `isShopOpenNow` and
// `attachLiveEta` between them define this set; `serviceRadiusKm` and the inventory ids are read
// server-side only and never reach the list response (see `mapPublicShopSummary`).
const PUBLIC_SHOP_SUMMARY_SELECT = {
  id: true,
  name: true,
  slug: true,
  category: true,
  description: true,
  city: true,
  area: true,
  logoImageUrl: true,
  estimatedDeliveryMinutes: true,
  minimumOrderAmount: true,
  deliveryFeeDefault: true,
  deliveryEnabled: true,
  ...SHOP_HOURS_SELECT,
  latitude: true,
  longitude: true,
  serviceRadiusKm: true,
  inventoryOrganizationId: true,
  inventoryBranchId: true,
} satisfies Prisma.ShopSelect

type PublicShopSummaryRow = Prisma.ShopGetPayload<{
  select: typeof PUBLIC_SHOP_SUMMARY_SELECT
}>

type GeoScopedShop = Pick<Shop, 'latitude' | 'longitude' | 'serviceRadiusKm'>

// The shop directory and the category counts derive entirely from `Shop` rows that change only
// when an owner edits their shop or flips today's open/closed switch — not from anything
// price- or stock-sensitive, which is always read live from the inventory bridge. 60s keeps a
// closed-today flip visibly prompt even on an instance that didn't handle the write (the one
// that did drops its cached entries immediately, see `bumpShopDirectoryGeneration`); the
// category grid changes only when shops are added/approved, so it can afford longer.
const SHOP_LIST_CACHE_TTL_SECONDS = 60
const SHOP_CATEGORY_CACHE_TTL_SECONDS = 300
const SHOP_MAX_RADIUS_CACHE_TTL_SECONDS = 300

// Shop lists are paginated from here on. The default is generous enough that no realistic
// "shops near me" render is truncated today, while capping what a single response can ever be
// asked to serialize once the marketplace has thousands of shops per city.
const SHOP_LIST_DEFAULT_LIMIT = 50
const SHOP_LIST_MAX_LIMIT = 100

async function getMappedPublicShop(shopIdOrSlug: string) {
  const shop = await prisma.shop.findFirst({
    where: {
      ...PUBLIC_SHOP_WHERE,
      OR: [{ id: shopIdOrSlug }, { slug: shopIdOrSlug }],
    },
  })

  if (!shop) {
    throw createHttpError(404, 'Public shop not found')
  }

  if (!shop.inventoryOrganizationId || !shop.inventoryBranchId) {
    throw createHttpError(
      409,
      'This shop is approved but not mapped to a live inventory source yet.',
    )
  }

  return shop
}

function mapPublicShopSummary(shop: PublicShopSummaryRow) {
  const todayStatus = getShopTodayStatus(shop)
  // `isShopOpenNow` is a static opening/closing-time window check (Asia/Kolkata); `todayStatus`
  // is the shop owner's explicit daily confirmation. They're computed from different data and
  // used to independently disagree (e.g. `isOpenNow: true` alongside `todayStatus: "CLOSED"`
  // when the owner marks the shop closed today despite it being within normal hours) — a
  // response that's self-contradictory to any consumer reading only `isOpenNow`, the
  // more-naturally-named-but-less-authoritative of the two fields. `todayStatus` is the field
  // checkout actually enforces (`assertShopIsOpenToday`), so it wins: `isOpenNow` can never be
  // `true` when `todayStatus` is `CLOSED`. When the owner hasn't confirmed today at all
  // (`PENDING_CONFIRMATION`) or has confirmed `OPEN`, `isOpenNow` still reflects the raw
  // opening/closing-time window (unchanged from before) — the reconciliation only forces the
  // one direction that was actively misleading.
  const isOpenNow = todayStatus === 'CLOSED' ? false : isShopOpenNow(shop)
  const closed = getShopClosedInfo(shop)

  return {
    id: shop.id,
    name: shop.name,
    slug: shop.slug,
    category: shop.category,
    description: shop.description,
    city: shop.city,
    area: shop.area,
    logoImageUrl: shop.logoImageUrl,
    estimatedDeliveryMinutes: shop.estimatedDeliveryMinutes,
    minimumOrderAmount: shop.minimumOrderAmount,
    deliveryFee: shop.deliveryFeeDefault,
    deliveryEnabled: shop.deliveryEnabled,
    isOpenNow,
    todayStatus,
    todayStatusReason: todayStatus === 'CLOSED' ? (closed?.reason ?? null) : null,
    // Why customers can't order right now and until when: "Break till 4:00 PM". Null while open.
    openNote: closed?.note ?? null,
    hoursText: getShopHoursText(shop),
    // Closed now, but it can be ordered for later: the first hour it can deliver. Null while open.
    laterFrom: shop.deliveryEnabled && (closed || todayStatus !== 'OPEN') ? (getDeliverySlots(shop)[0]?.from ?? null) : null,
    // On the list too (2026-09-25) so a card can say "Opens at 7:00 AM" instead of "Opening soon".
    openingTime: shop.openingTime,
    closingTime: shop.closingTime,
    // Public since 2026-12-23, for the map. They were left out only because nothing needed them;
    // a shop's position is as public as the address on its page.
    latitude: shop.latitude,
    longitude: shop.longitude,
  }
}

function mapPublicShopDetail(shop: Shop) {
  return {
    ...mapPublicShopSummary(shop),
    phone: shop.phone,
    addressLine1: shop.addressLine1,
    addressLine2: shop.addressLine2,
    pincode: shop.pincode,
    fssaiNumber: shop.fssaiNumber,
    gstin: shop.gstin,
    openingTime: shop.openingTime,
    closingTime: shop.closingTime,
    // The radius actually enforced (never below the default — see effectiveServiceRadiusKm).
    serviceRadiusKm: effectiveServiceRadiusKm(shop),
  }
}

/**
 * Attaches what depends on where the customer is: `liveEstimatedDeliveryMinutes`, `etaRange`
 * (null when it can't be estimated honestly, see `buildEtaRange`), the distance-based fee and,
 * when both places are known, `distanceKm`.
 *
 * Tradeoff (list vs. detail granularity): a shop-list render can be many
 * shops at once, and both the live weather lookup and the live
 * active-order-count bridge call are one external HTTP request *per shop*.
 * Paying that cost per shop on every list render doesn't scale and isn't
 * worth the precision gain for a scannable list, so `listPublicShops` uses
 * `mode: 'fast'` (distance still computed live if customer coordinates are
 * known; weather/queue fall back to defaults, no external calls). A single
 * shop's detail view (`getPublicShop`, plus the catalog/product detail
 * views which also render shop info) always uses `mode: 'full'` and pays
 * for the live weather + live queue figures, since there's only one shop
 * involved.
 */
async function attachLiveEta<T extends Record<string, unknown>>(
  shop: Pick<
    Shop,
    | 'latitude'
    | 'longitude'
    | 'estimatedDeliveryMinutes'
    | 'inventoryOrganizationId'
    | 'inventoryBranchId'
  >,
  mapped: T,
  customerCoordinates: CustomerCoordinates | null | undefined,
  mode: 'fast' | 'full',
  deliveryTimes?: DeliveryTimes | null,
): Promise<T & { liveEstimatedDeliveryMinutes: number; etaRange: EtaRange | null; distanceKm?: number }> {
  const eta = await getDeliveryEtaMinutes({
    shop,
    customerLatitude: customerCoordinates?.latitude ?? null,
    customerLongitude: customerCoordinates?.longitude ?? null,
    mode,
  })

  // 2026-09-24 (owner): browse showed the shop's flat `deliveryFeeDefault` (₹15 on every seeded
  // shop) while checkout charged the distance-based fee. When we know where the customer is, show
  // the same `computeDeliveryFee` checkout will charge for a single-shop order; the flat fee stays
  // only as the no-location fallback, exactly like checkout.
  const delivers = mapped.deliveryEnabled !== false
  const distanceKm =
    shop.latitude != null && shop.longitude != null && customerCoordinates
      ? haversineDistanceKm(shop.latitude, shop.longitude, customerCoordinates.latitude, customerCoordinates.longitude)
      : null

  return {
    ...mapped,
    ...(delivers && distanceKm != null ? { deliveryFee: computeDeliveryFee(distanceKm) } : {}),
    liveEstimatedDeliveryMinutes: eta.etaMinutes,
    etaRange: delivers ? buildEtaRange({ etaMinutes: eta.etaMinutes, distanceKm, history: deliveryTimes }) : null,
    ...(distanceKm != null ? { distanceKm: Number(distanceKm.toFixed(1)) } : {}),
  }
}

/** One shop as its own page shows it: contact details, rating, live weather and queue. */
async function buildPublicShopDetail(
  shop: Shop,
  customerCoordinates: CustomerCoordinates | null | undefined,
) {
  const [rating, deliveryTimes] = await Promise.all([
    getShopRatingSummary(shop.id),
    getShopDeliveryTimes([shop]),
  ])

  return {
    ...(await attachLiveEta(
      shop,
      mapPublicShopDetail(shop),
      customerCoordinates,
      'full',
      deliveryTimes[shop.id],
    )),
    averageRating: rating.averageRating,
    reviewCount: rating.reviewCount,
    // So the page of a shop opened from the grey "Too far to deliver" pins can say so instead of
    // letting the customer fill a cart that checkout refuses. Same rule as `assertWithinServiceArea`.
    ...(customerCoordinates && shop.latitude != null && shop.longitude != null
      ? { deliversToYou: shop.deliveryEnabled && filterShopsInServiceRange([shop], customerCoordinates).length > 0 }
      : {}),
  }
}

/** Shop cards for a list, the map and search results: one ratings query and one delivery-time
 *  query however many shops there are, and no external calls. */
async function buildPublicShopCards(
  shops: PublicShopSummaryRow[],
  customerCoordinates: CustomerCoordinates | null | undefined,
) {
  const [ratings, deliveryTimes] = await Promise.all([
    getShopRatingSummaries(shops.map((shop) => shop.id)),
    getShopDeliveryTimes(shops),
  ])

  return Promise.all(
    shops.map(async (shop) => ({
      ...(await attachLiveEta(
        shop,
        mapPublicShopSummary(shop),
        customerCoordinates,
        'fast',
        deliveryTimes[shop.id],
      )),
      averageRating: ratings.get(shop.id)?.averageRating ?? null,
      reviewCount: ratings.get(shop.id)?.reviewCount ?? 0,
    })),
  )
}

function mapCatalogItemForPublicApi(item: InventoryCatalogItem) {
  return {
    id: item.id,
    variantId: item.primaryVariantId,
    slug: item.slug,
    name: item.name,
    description: item.description,
    image: item.imageUrl,
    category: item.category,
    brand: item.brand,
    price: item.price,
    mrp: item.mrp,
    stockStatus: item.stockStatus,
    availableQty: item.availableQty,
    maxPerOrder: item.maxPerOrder ?? null,
    foodType: item.foodType ?? null,
    photos: item.photos ?? [],
    isAvailable: item.isAvailable,
    unitLabel: item.unitLabel,
    hasVariants: item.hasVariants,
    variantCount: item.variantCount,
    translations: item.translations ?? {},
    variants: item.variants ?? [],
  }
}

const GENERIC_UNIT_LABELS = new Set(['piece', 'pieces', 'pcs', 'pc', 'nos', 'unit', 'units', 'each', 'default'])

/**
 * The pack size a shopper recognises ("1 kg", "500 g") — the chosen variant's name — falling back
 * to a meaningful unit label. Order lines used to store the raw unit ("Pieces"), so order detail
 * read "Apple (Shimla) · Pieces" for a 1 kg pack (seen on-device 2026-09-26). Same rules as the
 * mobile app's packSizeLabel(): a variant named after the product itself isn't a pack size.
 */
function resolvePackSize(product: InventoryCatalogItem, variantId: string | null): string | null {
  const variant =
    product.variants?.find((entry) => entry.id === variantId) ??
    product.variants?.find((entry) => entry.isDefault) ??
    product.variants?.[0]
  const productName = product.name.trim().toLowerCase()
  const candidates = [variant?.name, variant?.unitLabel, product.unitLabel]
  return (
    candidates
      .map((value) => value?.trim() ?? '')
      .find(
        (value) =>
          value !== '' &&
          !GENERIC_UNIT_LABELS.has(value.toLowerCase()) &&
          !value.toLowerCase().startsWith(productName),
      ) ?? null
  )
}

function mapAvailabilityItem(
  shop: Shop,
  item: InventoryAvailabilityResponse['items'][number],
  inputItem: CartValidationItemInput,
) {
  const product = item.product

  if (!product) {
    return {
      productId: item.productId,
      variantId: item.variantId,
      requestedQuantity: inputItem.quantity,
      quantityAccepted: item.quantityAccepted,
      availableQty: item.availableQuantity,
      status: item.status,
      // 'VARIANT_UNAVAILABLE' when the picked option (size/pack) is gone — clients use it to say
      // "re-add this item" rather than "out of stock".
      code: item.code ?? null,
      stockStatus: item.stockStatus,
      reason: item.reason,
      price: item.price,
      mrp: item.mrp,
    }
  }

  return {
    productId: product.id,
    variantId: item.variantId,
    shopId: shop.id,
    shopName: shop.name,
    name: product.name,
    description: product.description,
    image: product.imageUrl,
    category: product.category,
    brand: product.brand,
    unitLabel: product.unitLabel,
    packSize: resolvePackSize(product, item.variantId),
    requestedQuantity: inputItem.quantity,
    quantityAccepted: item.quantityAccepted,
    availableQty: item.availableQuantity,
    maxPerOrder: product.maxPerOrder ?? null,
    foodType: product.foodType ?? null,
    stockStatus: item.stockStatus,
    status: item.status,
    code: item.code ?? null,
    reason: item.reason,
    price: item.price,
    mrp: item.mrp,
    translations: product.translations ?? {},
  }
}

/** Saver's discount on one shop's delivery fee: SAVER_DISCOUNT_PERCENT, at least
 *  SAVER_MIN_DISCOUNT, never taking the fee below SAVER_MIN_FEE. */
function computeSaverDiscount(deliveryFee: number): number {
  if (deliveryFee <= 0) return 0
  const wanted = Math.max(env.saverMinDiscount, Math.round((deliveryFee * env.saverDiscountPercent) / 100))
  return Math.max(0, Math.min(wanted, deliveryFee - env.saverMinFee))
}

const WEATHER_HOLDS_MS = 2 * 60 * 60_000

async function buildValidatedCartSnapshot(
  payload: PublicCartValidationInput,
) {
  const shop = await getMappedPublicShop(payload.shopId)
  assertShopOffersDelivery(shop)
  const inventoryResult = await checkInventoryAvailability({
    organizationId: shop.inventoryOrganizationId!,
    branchId: shop.inventoryBranchId!,
    language: payload.lang,
    items: payload.items.map((item) => ({
      productId: item.productId,
      variantId: item.variantId || null,
      quantity: item.quantity,
    })),
  })

  const validItems: Array<ReturnType<typeof mapAvailabilityItem>> = []
  const invalidItems: Array<ReturnType<typeof mapAvailabilityItem>> = []
  const outOfStockItems: Array<ReturnType<typeof mapAvailabilityItem>> = []
  const changedPriceItems: Array<
    ReturnType<typeof mapAvailabilityItem> & {
      expectedPrice: number | undefined
      expectedMrp: number | null | undefined
    }
  > = []
  const appliedItems: Array<
    ReturnType<typeof mapAvailabilityItem> & {
      quantity: number
    }
  > = []

  inventoryResult.items.forEach((item, index) => {
    const inputItem = payload.items[index]
    const normalizedItem = mapAvailabilityItem(shop, item, inputItem)
    const priceChanged =
      inputItem.expectedPrice !== undefined &&
      normalizedItem.price !== null &&
      inputItem.expectedPrice !== normalizedItem.price
    const mrpChanged =
      inputItem.expectedMrp !== undefined &&
      (inputItem.expectedMrp ?? null) !== (normalizedItem.mrp ?? null)

    if (priceChanged || mrpChanged) {
      changedPriceItems.push({
        ...normalizedItem,
        expectedPrice: inputItem.expectedPrice,
        expectedMrp: inputItem.expectedMrp,
      })
    }

    if (item.quantityAccepted > 0 && item.product && item.price !== null) {
      appliedItems.push({
        ...normalizedItem,
        quantity: item.quantityAccepted,
      })
    }

    if (item.status === 'VALID') {
      validItems.push(normalizedItem)
      return
    }

    if (item.status === 'NOT_FOUND') {
      invalidItems.push(normalizedItem)
      return
    }

    outOfStockItems.push(normalizedItem)
  })

  const subtotal = appliedItems.reduce(
    (total, item) => total + (item.price ?? 0) * item.quantity,
    0,
  )
  // Distance-based delivery fee when we actually have both shop and customer coordinates to
  // measure between; same fail-open posture as `assertWithinServiceArea` (utils/geo.ts) for
  // missing coordinates — fall back to the shop's flat `deliveryFeeDefault` rather than blocking
  // or charging nothing, since there's nothing to compute a distance against.
  let deliveryFee = 0
  // Multi-shop basket (`basketShopIds`): this shop's share of ONE cluster-aware route fee rather
  // than a full independent fee, so a basket from two shops on the same street isn't charged two
  // complete deliveries. Re-derived server-side from the shop ids — the client's number is never
  // used — and null whenever clustering doesn't apply, in which case the single-shop behaviour
  // below is completely untouched. See `services/delivery-pricing.service.ts`.
  let basketAllocation: BasketAllocation | null = null

  if (shop.deliveryEnabled) {
    if (
      shop.latitude != null &&
      shop.longitude != null &&
      payload.latitude != null &&
      payload.longitude != null
    ) {
      basketAllocation = payload.basketShopIds?.length
        ? await resolveBasketDeliveryAllocation({
            shopId: shop.id,
            basketShopIds: payload.basketShopIds,
            latitude: payload.latitude,
            longitude: payload.longitude,
          })
        : null

      if (basketAllocation) {
        deliveryFee = basketAllocation.fee
      } else {
        const distanceKm = haversineDistanceKm(
          shop.latitude,
          shop.longitude,
          payload.latitude,
          payload.longitude,
        )
        deliveryFee = computeDeliveryFee(distanceKm)
      }
    } else {
      deliveryFee = shop.deliveryFeeDefault
    }
  }

  // Saver delivery (2026-09-26): only for a measured, distance-based delivery — a shop with no
  // coordinates can't be routed, so it can't be batched either. `saverDiscount` is what the Saver
  // option takes (or would take) off this shop's fee; applied only when the customer chose it.
  const saverAvailable =
    shop.deliveryEnabled &&
    shop.latitude != null &&
    shop.longitude != null &&
    payload.latitude != null &&
    payload.longitude != null
  const saverDiscount = saverAvailable ? computeSaverDiscount(deliveryFee) : 0
  const deliverySpeed: 'STANDARD' | 'SAVER' =
    payload.deliverySpeed === 'SAVER' && saverAvailable ? 'SAVER' : 'STANDARD'
  if (deliverySpeed === 'SAVER') {
    deliveryFee -= saverDiscount
  }

  // Weather is only worth checking for a delivery that's actually happening (deliveryEnabled)
  // and only resolvable when the shop has real coordinates — otherwise there's nothing to charge
  // against, same fail-safe posture as `getWeatherImpact`'s own failure paths (0 surcharge,
  // condition 'unknown'). Called at most once per validate/checkout call here, and the resulting
  // `condition` (not a second call) is what `getWeatherFeeForCondition` derives the fee from.
  let weatherCondition = 'unknown'

  // Rain now says nothing about an order for tomorrow.
  const later = payload.deliverFrom != null && Date.parse(payload.deliverFrom) - Date.now() > WEATHER_HOLDS_MS
  if (!later && shop.deliveryEnabled && shop.latitude != null && shop.longitude != null) {
    const weatherImpact = await getWeatherImpact(shop.latitude, shop.longitude)
    weatherCondition = weatherImpact.condition
  }

  // One trip through the weather is one surcharge. When this shop's order shares a trip with
  // another shop's, exactly one of them carries it (a deterministic function of the basket, so
  // every shop's validate/checkout call independently agrees on which) — otherwise a clustered
  // basket would pay the bad-weather premium twice for a single ride.
  const weatherSurchargeFee =
    basketAllocation && basketAllocation.combined && !basketAllocation.bearsWeatherSurcharge
      ? 0
      : getWeatherFeeForCondition(weatherCondition)
  const totalAmount = subtotal + deliveryFee + weatherSurchargeFee

  return {
    shop,
    validItems,
    invalidItems,
    outOfStockItems,
    changedPriceItems,
    appliedItems,
    summary: {
      currencyCode: inventoryResult.shopInventory.organization.currencyCode,
      subtotal,
      deliveryFee,
      // Present (non-null) only when this shop's delivery is genuinely sharing a trip with other
      // shops in the same basket, so a client can say "one trip covers both" instead of quietly
      // showing a smaller number than the shop's page advertised.
      deliveryCluster: basketAllocation?.combined
        ? {
            shopIds: basketAllocation.clusterShopIds,
            routeKm: Number(basketAllocation.routeKm.toFixed(2)),
            independentFee: basketAllocation.independentFee,
          }
        : null,
      deliverySpeed,
      saverAvailable,
      // Applied discount when deliverySpeed is SAVER, else what choosing Saver would save.
      saverDiscount,
      weatherSurchargeFee,
      weatherCondition,
      totalAmount,
      itemCount: appliedItems.reduce((total, item) => total + item.quantity, 0),
      validCount: validItems.length,
      invalidCount: invalidItems.length,
      outOfStockCount: outOfStockItems.length,
      changedPriceCount: changedPriceItems.length,
    },
    inventory: inventoryResult.shopInventory,
  }
}

/**
 * Widest service radius any publicly listed shop has configured, used to size the SQL bounding
 * box below. One aggregate over `Shop`, cached — it changes only when a shop owner edits their
 * radius, and re-running it on every shop-list request would cost exactly the round trip the
 * bounding box is there to save.
 */
async function getWidestServiceRadiusKm(): Promise<number> {
  return getCachedJson(
    shopDirectoryCacheKey('public-shop-widest-radius', null),
    SHOP_MAX_RADIUS_CACHE_TTL_SECONDS,
    async () => {
      const aggregate = await prisma.shop.aggregate({
        where: PUBLIC_MAPPED_SHOP_WHERE,
        _max: { serviceRadiusKm: true },
      })

      return Math.max(DEFAULT_SHOP_MATCH_RADIUS_KM, aggregate._max.serviceRadiusKm ?? 0)
    },
  )
}

function buildBoundingBoxWhere(
  customerCoordinates: CustomerCoordinates,
  radiusKm: number,
): Prisma.ShopWhereInput {
  const box = buildBoundingBox(
    customerCoordinates.latitude,
    customerCoordinates.longitude,
    radiusKm,
  )

  return {
    // A range predicate on a nullable column already excludes nulls, which matches the exact
    // filter's "a shop with no coordinates can't have its distance computed" rule.
    latitude: { gte: box.minLatitude, lte: box.maxLatitude },
    ...(box.minLongitude != null && box.maxLongitude != null
      ? { longitude: { gte: box.minLongitude, lte: box.maxLongitude } }
      : { longitude: { not: null } }),
  }
}

/**
 * SQL pre-filter for "shops that could possibly serve this customer", so the database returns a
 * neighbourhood rather than the whole country for the exact haversine pass to whittle down. It
 * is a strict superset of what `filterShopsInServiceRange` keeps, so results are identical:
 *
 *  - a shop whose radius is the default or smaller can only qualify within the default-radius
 *    box, which is the tight, common case;
 *  - a shop that has explicitly configured a wider radius is additionally admitted from a box
 *    sized to the widest radius in use.
 *
 * Splitting it that way matters because one shop configuring a 500km radius would otherwise
 * force every customer's pre-filter out to 500km and make it useless.
 *
 * `everyShopWithinKm` widens the first box, to also read shops that don't deliver this far.
 */
async function buildServiceRangePrefilter(
  customerCoordinates: CustomerCoordinates,
  everyShopWithinKm = 0,
): Promise<Prisma.ShopWhereInput> {
  const widestRadiusKm = await getWidestServiceRadiusKm()
  const nearRadiusKm = Math.max(DEFAULT_SHOP_MATCH_RADIUS_KM, everyShopWithinKm)
  const nearBox = buildBoundingBoxWhere(customerCoordinates, nearRadiusKm)

  if (widestRadiusKm <= nearRadiusKm) {
    return nearBox
  }

  return {
    OR: [
      nearBox,
      {
        AND: [
          { serviceRadiusKm: { gt: nearRadiusKm } },
          buildBoundingBoxWhere(customerCoordinates, widestRadiusKm),
        ],
      },
    ],
  }
}

interface ShopListPagination {
  page?: number | null
  limit?: number | null
}

function resolveShopListPagination(pagination?: ShopListPagination | null): {
  page: number
  limit: number
} {
  const limit = Math.min(
    Math.max(pagination?.limit ?? SHOP_LIST_DEFAULT_LIMIT, 1),
    SHOP_LIST_MAX_LIMIT,
  )

  return { page: Math.max(pagination?.page ?? 1, 1), limit }
}

interface ShopListFilters {
  search?: string | null
  category?: string | null
  city?: string | null
  // Also list shops nearby that can't deliver to this customer, marked `deliversToYou: false`.
  // Opt-in, so installed apps never show a shop that can't deliver. Needs coordinates.
  includeNearby?: boolean
}

/**
 * Splits shops into those that deliver to the customer and those close by that don't (out of
 * their own radius, or pickup only), each nearest first.
 */
function splitByDelivery(shops: PublicShopSummaryRow[], customerCoordinates: CustomerCoordinates) {
  const delivering = filterShopsInServiceRange(shops, customerCoordinates).filter(
    (shop) => shop.deliveryEnabled,
  )
  const deliveringIds = new Set(delivering.map((shop) => shop.id))
  const nearby = filterShopsWithinKm(shops, customerCoordinates, () => TOO_FAR_SHOPS_WITHIN_KM).filter(
    (shop) => !deliveringIds.has(shop.id),
  )

  return { listed: [...delivering, ...nearby], deliveringIds }
}

async function computePublicShops(
  customerCoordinates: CustomerCoordinates | null | undefined,
  filters: ShopListFilters | undefined,
  pagination: { page: number; limit: number },
) {
  const includeNearby = Boolean(filters?.includeNearby && customerCoordinates)
  const searchWords = filters?.search ? parseShopSearch(filters.search) : null
  const where: Prisma.ShopWhereInput = {
    ...PUBLIC_MAPPED_SHOP_WHERE,
    // AND-ed, not spread: both conditions are built from `OR`, and a second spread would silently
    // replace the first. Near a location the search runs in JS below instead, over the few shops
    // in range, where a small typing slip can be forgiven.
    AND: [
      customerCoordinates
        ? await buildServiceRangePrefilter(customerCoordinates, includeNearby ? TOO_FAR_SHOPS_WITHIN_KM : 0)
        : {},
      searchWords && !customerCoordinates ? buildShopSearchWhere(searchWords) : {},
    ],
    ...(filters?.category ? { category: filters.category } : {}),
    // `contains`, not exact equality — `Shop.city` is free text (see public.validation.ts's
    // `city` param docs), and SQLite's LIKE (which `contains` compiles to) is ASCII
    // case-insensitive, same as the search filter. Exact equality here
    // previously meant a customer typing "mumbai" against a DB value of "Mumbai" silently got
    // zero shops back instead of a case-normalized match.
    ...(filters?.city ? { city: { contains: filters.city } } : {}),
  }

  // Without coordinates there is nothing to scope the directory by, so this is the one path that
  // could otherwise read every shop in the marketplace — it paginates in SQL. The geo path is
  // bounded by the bounding box instead: it has to see every candidate before it can sort by
  // distance, so capping it in SQL would bias which shops count as "nearest".
  const [shops, unscopedTotal] = await Promise.all([
    prisma.shop.findMany({
      select: PUBLIC_SHOP_SUMMARY_SELECT,
      where,
      orderBy: [{ createdAt: 'desc' }, { name: 'asc' }],
      ...(customerCoordinates
        ? {}
        : { skip: (pagination.page - 1) * pagination.limit, take: pagination.limit }),
    }),
    customerCoordinates ? Promise.resolve(0) : prisma.shop.count({ where }),
  ])

  // Hyperlocal filtering: only applied when the customer's coordinates are known. Each shop
  // is only "near" if it's within its own `serviceRadiusKm` (shop-owner-configured), falling
  // back to `DEFAULT_SHOP_MATCH_RADIUS_KM` when unset. A shop with no coordinates of its own
  // can't have its distance computed at all, so it's excluded from the geo-filtered result
  // rather than guessed at. When no customer coordinates are supplied: no filter, no sort, no
  // `distanceKm` field.
  let scopedShops = shops
  let matchedTotal = unscopedTotal
  let deliveringIds = new Set<string>()
  let deliveringTotal = 0

  if (customerCoordinates) {
    let inRange: PublicShopSummaryRow[]

    if (includeNearby) {
      const split = splitByDelivery(shops, customerCoordinates)
      inRange = split.listed
      deliveringIds = split.deliveringIds
    } else {
      inRange = filterShopsInServiceRange(shops, customerCoordinates)
    }

    const matching = searchWords ? filterShopsBySearch(inRange, searchWords) : inRange

    matchedTotal = matching.length
    deliveringTotal = matching.filter((shop) => deliveringIds.has(shop.id)).length
    scopedShops = matching.slice(
      (pagination.page - 1) * pagination.limit,
      pagination.page * pagination.limit,
    )
  }

  const cards = await buildPublicShopCards(scopedShops, customerCoordinates)
  const items = includeNearby
    ? cards.map((card) =>
        deliveringIds.has(card.id)
          ? { ...card, deliversToYou: true }
          : // Nothing to charge and no time to promise for a delivery that can't happen.
            { ...card, deliversToYou: false, deliveryFee: null, etaRange: null, liveEstimatedDeliveryMinutes: null },
      )
    : cards

  return {
    items,
    meta: {
      // Unchanged meaning for existing callers: how many shops this response carries. `matched`
      // is the new field that knows about the ones beyond this page.
      total: items.length,
      matched: matchedTotal,
      ...(includeNearby ? { matchedDelivering: deliveringTotal } : {}),
      page: pagination.page,
      limit: pagination.limit,
      hasMore: pagination.page * pagination.limit < matchedTotal,
    },
  }
}

/**
 * Cached for `SHOP_LIST_CACHE_TTL_SECONDS`. Coordinates are rounded into the cache key so
 * customers in the same ~110m block share an entry (the same trick the trending cache uses);
 * distances are still computed from the caller's exact coordinates on a miss. Nothing
 * stock- or price-sensitive is cached here: `Shop` rows, ratings (a new review drops the entry)
 * and past delivery times.
 */
async function listPublicShops(
  customerCoordinates?: CustomerCoordinates | null,
  filters?: ShopListFilters,
  pagination?: ShopListPagination | null,
) {
  const resolvedPagination = resolveShopListPagination(pagination)
  const cacheKey = shopDirectoryCacheKey('public-shops', [
    customerCoordinates
      ? [customerCoordinates.latitude.toFixed(3), customerCoordinates.longitude.toFixed(3)]
      : null,
    filters?.search ?? null,
    filters?.category ?? null,
    filters?.city ?? null,
    resolvedPagination.page,
    resolvedPagination.limit,
    Boolean(filters?.includeNearby && customerCoordinates),
  ])

  return getCachedJson(cacheKey, SHOP_LIST_CACHE_TTL_SECONDS, () =>
    computePublicShops(customerCoordinates, filters, resolvedPagination),
  )
}

// Cheap local aggregation over the flat Shop.category string (shop-type: "Grocery",
// "Pharmacy", ...) — deliberately NOT the deeper per-shop product-category system from the
// inventory bridge (that stays scoped to listPublicShopCatalog's `filters.categories`, unchanged).
// Powers a home-page "browse by shop type" strip, Swiggy/Blinkit-style.
async function computePublicShopCategories(
  customerCoordinates: CustomerCoordinates | null | undefined,
) {
  // Coordinates known: only count shops that can actually deliver there, so the home category
  // grid never leads to an empty "No shops found" screen (same rule as listPublicShops).
  if (customerCoordinates) {
    const shops = await prisma.shop.findMany({
      // Counting categories needs four columns, not whole shop rows.
      select: { category: true, latitude: true, longitude: true, serviceRadiusKm: true },
      where: {
        ...PUBLIC_DELIVERING_SHOP_WHERE,
        ...(await buildServiceRangePrefilter(customerCoordinates)),
      },
    })
    const counts = new Map<string, number>()
    for (const shop of filterShopsInServiceRange(shops, customerCoordinates)) {
      counts.set(shop.category, (counts.get(shop.category) ?? 0) + 1)
    }

    return {
      items: [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([category, shopCount]) => ({ category, shopCount })),
    }
  }

  const grouped = await prisma.shop.groupBy({
    by: ['category'],
    where: PUBLIC_DELIVERING_SHOP_WHERE,
    _count: { category: true },
    orderBy: { _count: { category: 'desc' } },
  })

  return {
    items: grouped.map((row) => ({
      category: row.category,
      shopCount: row._count.category,
    })),
  }
}

async function listPublicShopCategories(customerCoordinates?: CustomerCoordinates | null) {
  const cacheKey = shopDirectoryCacheKey('public-shop-categories', [
    customerCoordinates
      ? [customerCoordinates.latitude.toFixed(3), customerCoordinates.longitude.toFixed(3)]
      : null,
  ])

  return getCachedJson(cacheKey, SHOP_CATEGORY_CACHE_TTL_SECONDS, () =>
    computePublicShopCategories(customerCoordinates),
  )
}

// Same hyperlocal rule as listPublicShops: a shop is "near" only if the customer is inside the
// shop's own `serviceRadiusKm` (falling back to DEFAULT_SHOP_MATCH_RADIUS_KM), and a shop with no
// coordinates of its own is excluded rather than guessed at. Nearest first.
function filterShopsInServiceRange<T extends GeoScopedShop>(
  shops: T[],
  customerCoordinates: CustomerCoordinates,
): T[] {
  return filterShopsWithinKm(shops, customerCoordinates, effectiveServiceRadiusKm)
}

function filterShopsWithinKm<T extends GeoScopedShop>(
  shops: T[],
  customerCoordinates: CustomerCoordinates,
  radiusKmOf: (shop: T) => number,
): T[] {
  return shops
    .filter((shop) => shop.latitude != null && shop.longitude != null)
    .map((shop) => ({
      shop,
      distanceKm: haversineDistanceKm(
        customerCoordinates.latitude,
        customerCoordinates.longitude,
        shop.latitude as number,
        shop.longitude as number,
      ),
    }))
    .filter(({ shop, distanceKm }) => distanceKm <= radiusKmOf(shop))
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .map(({ shop }) => shop)
}

// How often the no-coordinates fan-out window moves on to the next slice of shops.
const CANDIDATE_SHOP_ROTATION_MS = 5 * 60_000

interface CandidateShops {
  shops: PublicShopSummaryRow[]
  // Every shop that was eligible before the fan-out cap — lets the response say "searched 15 of
  // 40 shops" instead of silently implying the whole neighbourhood/marketplace was covered.
  totalEligible: number
}

async function fetchCandidateShops(
  filters: { category?: string | null; city?: string | null } | undefined,
  take: number,
  customerCoordinates?: CustomerCoordinates | null,
): Promise<CandidateShops> {
  const where: Prisma.ShopWhereInput = {
    ...PUBLIC_DELIVERING_SHOP_WHERE,
    ...(filters?.category ? { category: filters.category } : {}),
    // See listPublicShops above — `contains` for the same case-insensitivity reason, so
    // search/trending fan-out don't silently return zero candidate shops on a casing mismatch.
    ...(filters?.city ? { city: { contains: filters.city } } : {}),
  }

  // BUG FIX (found on-device 2026-09-19): trending/search ignored the customer's location, so
  // the home screen advertised products from shops that weren't in "Shops near you" and
  // couldn't deliver to them. With coordinates the fan-out cap has to apply AFTER the distance
  // filter — capping first would let far-away shops crowd the nearby ones out of the candidate
  // set entirely — so the bounding-box pre-filter (same as computePublicShops) is what keeps
  // this from reading every mapped shop in the marketplace.
  if (customerCoordinates) {
    const shops = await prisma.shop.findMany({
      select: PUBLIC_SHOP_SUMMARY_SELECT,
      where: { ...where, ...(await buildServiceRangePrefilter(customerCoordinates)) },
    })
    const inRange = filterShopsInServiceRange(shops, customerCoordinates)

    return { shops: inRange.slice(0, take), totalEligible: inRange.length }
  }

  // No coordinates: this used to take the `take` NEWEST shops, so once the marketplace outgrew
  // the cap the older shops were never searched at all. Now a stable name order with a window
  // that rotates every few minutes (wrapping around the end), so every shop takes its turn.
  const totalEligible = await prisma.shop.count({ where })
  const orderBy: Prisma.ShopOrderByWithRelationInput[] = [{ name: 'asc' }, { id: 'asc' }]

  if (totalEligible <= take) {
    const shops = await prisma.shop.findMany({ select: PUBLIC_SHOP_SUMMARY_SELECT, where, orderBy })

    return { shops, totalEligible }
  }

  const offset = Math.floor(Date.now() / CANDIDATE_SHOP_ROTATION_MS) % totalEligible
  const head = await prisma.shop.findMany({
    select: PUBLIC_SHOP_SUMMARY_SELECT,
    where,
    orderBy,
    skip: offset,
    take,
  })
  const wrapped =
    head.length < take
      ? await prisma.shop.findMany({
          select: PUBLIC_SHOP_SUMMARY_SELECT,
          where,
          orderBy,
          take: take - head.length,
        })
      : []

  return { shops: [...head, ...wrapped], totalEligible }
}

interface FannedOutShopCatalog {
  shop: PublicShopSummaryRow
  items: InventoryCatalogItem[]
  // The shop's full match count from its catalog pagination — `items` is capped per shop.
  totalItems: number
}

// Queries N shops' inventory-bridge catalogs in parallel and keeps only the ones that
// answered. Promise.allSettled (not Promise.all) is deliberate: this hits N independent
// remote services, and one shop's bridge being slow/down must not fail the whole request.
async function fanOutCatalogAcrossShops(
  shops: PublicShopSummaryRow[],
  buildParams: (shop: PublicShopSummaryRow) => Parameters<typeof listInventoryCatalog>[0],
): Promise<FannedOutShopCatalog[]> {
  const settled = await Promise.allSettled(
    shops.map(async (shop) => ({
      shop,
      catalog: await listInventoryCatalog(buildParams(shop)),
    })),
  )

  return settled
    .filter(
      (
        result,
      ): result is PromiseFulfilledResult<{
        shop: PublicShopSummaryRow
        catalog: InventoryCatalogResponse
      }> => result.status === 'fulfilled',
    )
    .map((result) => ({
      shop: result.value.shop,
      items: result.value.catalog.items,
      totalItems: result.value.catalog.pagination?.totalItems ?? result.value.catalog.items.length,
    }))
}

// Round-robin interleave across shop groups (take item 0 from every shop, then item 1 from
// every shop, ...) rather than concatenating, so results aren't dominated by whichever shop
// happens to have the largest catalog.
//
// Dedupes on `${item.id}:${item.primaryVariantId}` as it merges. Under normal data this is a
// no-op — inventory product/variant ids are globally unique cuids, so two genuinely different
// shops never produce a collision. But nothing in the schema stops two `Shop` rows from being
// mapped to the same `inventoryOrganizationId`/`inventoryBranchId` (confirmed live in prod:
// leftover test fixtures "Sweep Test Shop" and "E2E Test Shop 1786026141921" both point at the
// same branch) — when that happens, the fan-out queries the same underlying catalog twice and
// this function used to happily merge in the same product/variant under two different `shop`
// wrappers. That surfaced as a 100%-reproducible React "two children with the same key" console
// warning on the home page's TrendingRail (`${product.id}:${product.variantId}` as the list
// key) and duplicate-looking cards in trending/search results. Deduping here fixes it for both
// callers regardless of the underlying shop-mapping data issue.
function interleaveShopResults(
  groups: FannedOutShopCatalog[],
  limit: number,
): Array<{ shop: PublicShopSummaryRow; item: InventoryCatalogItem }> {
  const merged: Array<{ shop: PublicShopSummaryRow; item: InventoryCatalogItem }> = []
  const seenKeys = new Set<string>()
  let index = 0
  let addedInLastPass = true

  while (merged.length < limit && addedInLastPass) {
    addedInLastPass = false

    for (const group of groups) {
      if (merged.length >= limit) {
        break
      }

      const item = group.items[index]

      if (item) {
        addedInLastPass = true

        const key = `${item.id}:${item.primaryVariantId}`

        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          merged.push({ shop: group.shop, item })
        }
      }
    }

    index += 1
  }

  return merged
}

/**
 * Inventory's catalog search looks for the typed text as one piece, so "Amul milk" missed
 * "Amul Taaza Toned Milk". For several words, ask it for the longest one (the fewest false hits)
 * and keep the items whose name, brand or category contain every word.
 */
function planProductSearch(query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length < 2) return { search: query, limit: SEARCH_PER_SHOP_RESULT_CAP, keep: null }

  return {
    search: words.reduce((longest, word) => (word.length >= longest.length ? word : longest)),
    limit: SEARCH_MULTI_WORD_FETCH,
    keep: (item: InventoryCatalogItem) => {
      const translatedNames = Object.values(item.translations ?? {}).map((entry) => entry.name)
      const text = [item.name, item.brand?.name, item.category?.name, ...translatedNames].join(' ').toLowerCase()
      return words.every((word) => text.includes(word))
    },
  }
}

/**
 * How well one catalog item answers the customer's query. Each shop's own search only says
 * "matches", and the results were interleaved shop by shop, so "milk" listed Cadbury Dairy Milk
 * Silk before Amul Taaza Toned Milk (seen on-device 2026-09-26). Rank, highest first:
 * the product's category IS the query ("Milk") > category mentions it ("Condensed Milk") >
 * the name ends with it ("… Toned Milk", the head noun) > whole word in the name ("Milk Bread")
 * > a word starting with it ("Milkmaid") > anything else the shop matched (brand, description).
 */
function searchRelevance(item: InventoryCatalogItem, query: string): number {
  const normalise = (value: string | null | undefined) =>
    (value ?? '').toLowerCase().replace(/[^a-z0-9\u0900-\u097f]+/g, ' ').trim()
  const singular = (word: string) => (word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word)
  const q = singular(normalise(query))
  if (!q) return 0
  const category = normalise(item.category?.name)
  const categoryWords = category.split(' ').map(singular)
  const nameWords = normalise(item.name).split(' ').map(singular)
  const qWords = q.split(' ')
  const hasPhrase = (words: string[]) =>
    words.some((_, start) => qWords.every((word, offset) => words[start + offset] === word))

  // Decides only between equals: "amul milk" lists Amul Taaza Toned Milk before Amul Kool Café,
  // which is in the same category but has no "milk" in its name.
  const named = qWords.every((word) => nameWords.includes(word)) ? 1 : 0

  if (categoryWords.join(' ') === q) return 100 + named
  if (hasPhrase(categoryWords)) return 60 + named
  // "amul milk": the thing itself is the last word, so milk from Amul before Amul milk chocolate.
  if (qWords.length > 1 && categoryWords.join(' ') === qWords[qWords.length - 1]) return 55 + named
  if (nameWords.slice(-qWords.length).join(' ') === q) return 50
  if (hasPhrase(nameWords)) return 40
  if (nameWords.some((word) => word.startsWith(qWords[0]))) return 20
  return 10
}

interface ShopSearchAnswer {
  groups: FannedOutShopCatalog[]
  // What was searched for instead, when nothing matched and a typing slip could be put right.
  correctedQuery: string | null
  scoreOf: (item: InventoryCatalogItem) => number
}

/**
 * Asks Inventory once for all shops. It knows everyday words ("doodh"), typing slips and pack sizes,
 * and does in a few queries what one request per shop did in about ninety. An Inventory server from
 * before that endpoint existed answers 404; then each shop is asked as before.
 */
async function searchCatalogsOfShops(
  query: string,
  shops: PublicShopSummaryRow[],
  language?: string | null,
  vegOnly = false,
): Promise<ShopSearchAnswer> {
  if (shops.length === 0) return { groups: [], correctedQuery: null, scoreOf: () => 0 }
  try {
    const answer = await searchInventoryShops({
      shops: shops.map((shop) => ({ organizationId: shop.inventoryOrganizationId!, branchId: shop.inventoryBranchId! })),
      search: query,
      limitPerShop: SEARCH_PER_SHOP_RESULT_CAP,
      vegOnly,
      language,
    })
    const foundByBranch = new Map(answer.shops.map((found) => [found.branchId, found]))
    return {
      groups: shops.flatMap((shop) => {
        const found = foundByBranch.get(shop.inventoryBranchId!)
        return found ? [{ shop, items: found.items, totalItems: found.totalItems }] : []
      }),
      correctedQuery: answer.correctedSearch,
      scoreOf: (item) => item.relevance ?? 0,
    }
  } catch (error) {
    if ((error as { status?: number }).status !== 404) throw error
  }

  return { groups: await searchShopByShop(query, shops, language, vegOnly), correctedQuery: null, scoreOf: (item) => searchRelevance(item, query) }
}

async function searchShopByShop(query: string, shops: PublicShopSummaryRow[], language?: string | null, vegOnly = false): Promise<FannedOutShopCatalog[]> {
  const plan = planProductSearch(query)
  const answered = await fanOutCatalogAcrossShops(shops, (shop) => ({
    organizationId: shop.inventoryOrganizationId!,
    branchId: shop.inventoryBranchId!,
    search: plan.search,
    inStockOnly: true,
    vegOnly,
    sort: 'featured',
    page: 1,
    limit: plan.limit,
    language: language,
  }))
  return plan.keep
    ? answered.map((group) => {
        const matching = group.items.filter(plan.keep)
        // Best matches first, so the per-shop cap below never cuts the right one.
        const ranked = matching.sort((a, b) => searchRelevance(b, query) - searchRelevance(a, query))
        return { ...group, items: ranked.slice(0, SEARCH_PER_SHOP_RESULT_CAP), totalItems: matching.length }
      })
    : answered
}

// v1 cross-shop search — a bounded parallel fan-out over the existing per-shop catalog
// endpoint, not real search infrastructure (no cross-shop index exists). `meta.strategy`
// documents this in the API response itself, not just here, so it isn't mistaken for
// something more sophisticated later. `category` here filters candidate *shops* by
// Shop.category (shop-type), not product category — easy to misread, so stated explicitly.
async function searchPublicCatalog(
  query: string,
  options?: {
    category?: string | null
    city?: string | null
    limit?: number
    language?: string | null
    vegOnly?: boolean
    customerCoordinates?: CustomerCoordinates | null
  },
) {
  const limit = options?.limit ?? 24
  const { shops: candidateShops, totalEligible } = await fetchCandidateShops(
    { category: options?.category, city: options?.city },
    SEARCH_FANOUT_SHOP_CAP,
    options?.customerCoordinates,
  )
  const { groups, correctedQuery, scoreOf } = await searchCatalogsOfShops(query, candidateShops, options?.language, options?.vegOnly)
  // Interleave EVERYTHING the shops returned (keeps shop variety among equals), then rank by
  // relevance — a stable sort, so ties keep the interleaved order — and only then cut to `limit`.
  const merged = interleaveShopResults(groups, Number.MAX_SAFE_INTEGER)
    .map((entry, position) => ({ entry, position, score: scoreOf(entry.item) }))
    .sort((a, b) => b.score - a.score || a.position - b.position)
    .slice(0, limit)
    .map(({ entry }) => entry)
  // Each shop contributes at most SEARCH_PER_SHOP_RESULT_CAP items, so without this a client had
  // no way to know a shop matched more than it was shown. Keyed by shop id; the client compares
  // it with how many of that shop's items it received to offer "+N more at <shop>".
  const perShopTotals: Record<string, number> = {}
  for (const group of groups) {
    perShopTotals[group.shop.id] = group.totalItems
  }
  // The same shop card as the shop list (place, distance, fee, time, rating), so the map can show
  // who sells it and at what price without a second request.
  const cards = await buildPublicShopCards(
    groups.filter((group) => group.items.length > 0).map((group) => group.shop),
    options?.customerCoordinates,
  )
  const cardByShopId = new Map(cards.map((card) => [card.id, card]))

  return {
    items: merged.map(({ shop, item }) => ({
      ...mapCatalogItemForPublicApi(item),
      shop: cardByShopId.get(shop.id)!,
    })),
    meta: {
      query,
      limit,
      perShopTotals,
      shopsTotal: totalEligible,
      shopsSearched: candidateShops.length,
      shopsSucceeded: groups.length,
      shopsFailed: candidateShops.length - groups.length,
      correctedQuery,
      strategy: 'bounded-parallel-fanout-v1',
    },
  }
}

// v1 "trending" — no analytics/order-count table exists anywhere in this schema, so this is
// explicitly featured, in-stock items from a capped set of shops, NOT a real popularity
// ranking. `meta.strategy` says so in the response itself.
/** One line of a shopping list: every nearby shop (or only the given one) with its best answers. */
async function searchShopsForItems(query: string, at: CustomerCoordinates, options: { shopId?: string | undefined; language?: string | null | undefined }) {
  const shops = options.shopId
    ? await prisma.shop.findMany({
        select: PUBLIC_SHOP_SUMMARY_SELECT,
        where: { ...PUBLIC_DELIVERING_SHOP_WHERE, OR: [{ id: options.shopId }, { slug: options.shopId }] },
      })
    : (await fetchCandidateShops(undefined, SEARCH_FANOUT_SHOP_CAP, at)).shops
  const { groups, scoreOf } = await searchCatalogsOfShops(query, shops, options.language)
  const answered = groups.filter((group) => group.items.length > 0)
  const cards = new Map((await buildPublicShopCards(answered.map((group) => group.shop), at)).map((card) => [card.id, card]))
  return {
    shops: answered.map(({ shop, items }) => ({
      shop: cards.get(shop.id)!,
      items: items.map((item) => ({ ...mapCatalogItemForPublicApi(item), relevance: scoreOf(item) })),
    })),
  }
}

async function computeTrendingProducts(options?: {
  category?: string | null
  city?: string | null
  limit?: number
  language?: string | null
  customerCoordinates?: CustomerCoordinates | null
}) {
  const limit = options?.limit ?? 20
  const { shops: candidateShops, totalEligible } = await fetchCandidateShops(
    { category: options?.category, city: options?.city },
    TRENDING_FANOUT_SHOP_CAP,
    options?.customerCoordinates,
  )
  const groups = await fanOutCatalogAcrossShops(candidateShops, (shop) => ({
    organizationId: shop.inventoryOrganizationId!,
    branchId: shop.inventoryBranchId!,
    inStockOnly: true,
    sort: 'featured',
    page: 1,
    limit: TRENDING_PER_SHOP_RESULT_CAP,
    language: options?.language,
  }))
  const merged = interleaveShopResults(groups, limit)

  return {
    items: merged.map(({ shop, item }) => ({
      ...mapCatalogItemForPublicApi(item),
      shop: mapPublicShopSummary(shop),
    })),
    meta: {
      shopsTotal: totalEligible,
      shopsQueried: candidateShops.length,
      shopsSucceeded: groups.length,
      strategy: 'featured-fanout-v1-not-real-trending',
    },
  }
}

// Trending fans out to every candidate shop's catalog over the inventory bridge — measured at
// 3-8 s per call on-device 2026-09-20, on the home screen's critical path, and recomputed for
// every customer even though the answer barely changes minute to minute. A short in-process TTL
// cache keyed by the query (coordinates rounded to ~100 m so neighbours share an entry) makes
// repeat loads instant; live stock/price is still re-validated at cart/checkout time.
const TRENDING_CACHE_TTL_MS = 60_000
// Past the TTL, an entry is still served (instantly) for this long while ONE background refresh
// replaces it — a cold miss cost ~1.7 s on the home screen (measured 2026-09-26). Prices/stock
// shown here are re-validated at cart and checkout, so a few minutes' staleness is harmless.
const TRENDING_STALE_MS = 10 * 60_000
const TRENDING_CACHE_MAX_ENTRIES = 200
const trendingInFlight = new Map<string, Promise<Awaited<ReturnType<typeof computeTrendingProducts>>>>()
const trendingCache = new Map<
  string,
  { expiresAt: number; value: Awaited<ReturnType<typeof computeTrendingProducts>> }
>()

async function listTrendingProducts(options?: Parameters<typeof computeTrendingProducts>[0]) {
  const coords = options?.customerCoordinates
  const cacheKey = JSON.stringify([
    options?.category ?? null,
    options?.city ?? null,
    options?.limit ?? null,
    options?.language ?? null,
    coords ? [coords.latitude.toFixed(3), coords.longitude.toFixed(3)] : null,
  ])
  const cached = trendingCache.get(cacheKey)
  const now = Date.now()

  if (cached && cached.expiresAt > now) {
    return cached.value
  }

  // One computation per key at a time — concurrent misses share it.
  const refresh = () => {
    const existing = trendingInFlight.get(cacheKey)
    if (existing) return existing
    const pending = computeTrendingProducts(options)
      .then((value) => {
        if (trendingCache.size >= TRENDING_CACHE_MAX_ENTRIES) {
          trendingCache.clear()
        }
        trendingCache.set(cacheKey, { expiresAt: Date.now() + TRENDING_CACHE_TTL_MS, value })
        return value
      })
      .finally(() => trendingInFlight.delete(cacheKey))
    trendingInFlight.set(cacheKey, pending)
    return pending
  }

  if (cached && cached.expiresAt + TRENDING_STALE_MS > now) {
    refresh().catch((error) => console.warn('[trending] background refresh failed', error))
    return cached.value
  }

  return refresh()
}

async function getPublicShop(
  shopIdOrSlug: string,
  customerCoordinates?: CustomerCoordinates | null,
) {
  const shop = await getMappedPublicShop(shopIdOrSlug)
  const item = await buildPublicShopDetail(shop, customerCoordinates)

  return { item }
}

async function listPublicShopCatalog(
  shopIdOrSlug: string,
  query: ShopCatalogQueryInput,
  customerCoordinates?: CustomerCoordinates | null,
) {
  const shop = await getMappedPublicShop(shopIdOrSlug)
  const catalog = await listInventoryCatalog({
    organizationId: shop.inventoryOrganizationId!,
    branchId: shop.inventoryBranchId!,
    search: query.search,
    category: query.category,
    brand: query.brand,
    inStockOnly: query.inStockOnly,
    vegOnly: query.vegOnly,
    page: query.page,
    limit: query.limit,
    sort: query.sort,
    language: query.lang,
  })
  const item = await buildPublicShopDetail(shop, customerCoordinates)

  return {
    item,
    items: catalog.items.map(mapCatalogItemForPublicApi),
    filters: catalog.filters,
    pagination: catalog.pagination,
    inventory: catalog.shopInventory,
  }
}

async function getPublicCatalogProduct(
  shopIdOrSlug: string,
  productId: string,
  language?: string | null,
  customerCoordinates?: CustomerCoordinates | null,
) {
  const shop = await getMappedPublicShop(shopIdOrSlug)
  const product = await getInventoryCatalogProduct({
    organizationId: shop.inventoryOrganizationId!,
    branchId: shop.inventoryBranchId!,
    productId,
    language,
  })
  const shopDetail = await buildPublicShopDetail(shop, customerCoordinates)

  return {
    shop: shopDetail,
    item: mapCatalogItemForPublicApi(product.item),
    inventory: product.shopInventory,
  }
}

// Fix for the cart/validate-vs-checkout mismatch: `POST /orders` (checkout, in
// `orders.service.ts::createOrder`) enforces both `assertShopIsOpenToday` and
// `assertWithinServiceArea` before creating an order, but this endpoint previously enforced
// neither — a customer could review a fully priced, seemingly-valid cart for a shop that was
// closed, or 440km away, and only discover that at the final checkout call. Both asserts are
// deliberately run here, in `validatePublicCart`, rather than inside the shared
// `buildValidatedCartSnapshot` — that function also backs `getAuthoritativeCheckoutSnapshot`
// (the checkout path), which already runs its own equivalent checks in `createOrder` using
// address-resolution logic (saved address lookup, ad-hoc payload fallback) that lives in
// `orders.service.ts` and isn't available at this layer. Keeping the checks here, scoped to
// only this endpoint, fixes the validate-time gap without touching checkout's existing
// (already-correct, per E2E scenario B3/B4) behavior or error precedence.
//
// `assertShopIsOpenToday` is unconditional — it needs no customer location, so there's no
// reason to ever skip it here. `assertWithinServiceArea` only runs the actual distance
// comparison when both `payload.latitude`/`payload.longitude` are present (it already no-ops
// internally on missing shop or customer coordinates) — so a frontend that hasn't started
// sending coordinates at validate-time yet still gets the shop-open check, just not the radius
// check, until it's updated to send them.
async function validatePublicCart(payload: PublicCartValidationInput) {
  const shop = await getMappedPublicShop(payload.shopId)

  assertShopOffersDelivery(shop)
  if (payload.deliverFrom) assertDeliverySlot(shop, payload.deliverFrom)
  else if (!payload.forLater) assertShopIsOpenToday(shop)
  assertWithinServiceArea(shop, payload.latitude ?? null, payload.longitude ?? null)

  const snapshot = await buildValidatedCartSnapshot(payload)

  return {
    item: {
      shop: mapPublicShopDetail(snapshot.shop),
      deliverySlots: getDeliverySlots(snapshot.shop),
      validItems: snapshot.validItems,
      invalidItems: snapshot.invalidItems,
      outOfStockItems: snapshot.outOfStockItems,
      changedPriceItems: snapshot.changedPriceItems,
      appliedItems: snapshot.appliedItems,
      summary: snapshot.summary,
      inventory: snapshot.inventory,
    },
  }
}

async function getAuthoritativeCheckoutSnapshot(payload: {
  shopId: string
  items: Array<{
    productId: string
    variantId?: string | null
    quantity: number
    // See `orders.validation.ts`'s doc comment on the same two fields — optional, only used to
    // detect a price change between whenever the caller last saw this item's price and this
    // checkout call.
    expectedPrice?: number
    expectedMrp?: number | null
  }>
  lang?: string | null
  // Forwarded into `buildValidatedCartSnapshot` so the delivery-fee distance calculation there
  // has real coordinates to work with at checkout time, not just at cart-validate time — without
  // these, checkout would silently fall back to the flat `deliveryFeeDefault` even though
  // `buildValidatedCartSnapshot` supports distance-based pricing (see caller in
  // `orders.service.ts`'s `createOrderLocked`, which now resolves these before this call).
  latitude?: number | null
  longitude?: number | null
  // The other shops in the same multi-shop basket, if any — forwarded so checkout charges the
  // same cluster-aware share the cart preview quoted, instead of a full independent fee. The
  // server re-derives the clustering from these ids itself; see `resolveBasketDeliveryAllocation`.
  basketShopIds?: string[] | null
  deliverySpeed?: 'STANDARD' | 'SAVER' | null
  deliverFrom?: string | null
}) {
  const snapshot = await buildValidatedCartSnapshot({
    shopId: payload.shopId,
    lang: payload.lang ?? undefined,
    latitude: payload.latitude,
    longitude: payload.longitude,
    basketShopIds: payload.basketShopIds ?? undefined,
    deliverySpeed: payload.deliverySpeed ?? undefined,
    deliverFrom: payload.deliverFrom ?? undefined,
    items: payload.items.map((item) => ({
      productId: item.productId,
      variantId: item.variantId ?? undefined,
      quantity: item.quantity,
      expectedPrice: item.expectedPrice,
      expectedMrp: item.expectedMrp,
    })),
  })

  if (snapshot.invalidItems.length > 0 || snapshot.outOfStockItems.length > 0) {
    throw createHttpError(400, 'Some cart items are no longer purchasable.', {
      validation: {
        invalidItems: snapshot.invalidItems,
        outOfStockItems: snapshot.outOfStockItems,
        changedPriceItems: snapshot.changedPriceItems,
        appliedItems: snapshot.appliedItems,
        summary: snapshot.summary,
      },
    })
  }

  // Bug found via live cross-repo testing 2026-08-09: a caller that supplies `expectedPrice`
  // (the real frontend now does, right before this call — see `CheckoutPage.tsx`'s submit-time
  // client-side check) must not have that signal silently dropped here. Without this, a shop
  // could change a price between whenever the customer last saw it and the moment checkout
  // actually runs, and the order would be created at the new price with no indication anywhere
  // in the response — confirmed live (a 100% price increase went through as a normal 201).
  // Deliberately keyed off "was `expectedPrice` provided at all" (each `changedPriceItems` entry
  // only exists when the caller sent `expectedPrice` for that item — see
  // `buildValidatedCartSnapshot`'s `priceChanged` check) rather than always blocking on any
  // computed price difference — an older/non-browser caller that never sends `expectedPrice`
  // keeps today's existing behavior (checkout proceeds at the live price) rather than being
  // newly broken by a check it has no way to satisfy.
  if (snapshot.changedPriceItems.length > 0) {
    throw createHttpError(
      400,
      'Prices changed for one or more items in your cart. Please review the updated prices and try again.',
      {
        code: 'CART_PRICE_CHANGED',
        validation: {
          invalidItems: snapshot.invalidItems,
          outOfStockItems: snapshot.outOfStockItems,
          changedPriceItems: snapshot.changedPriceItems,
          appliedItems: snapshot.appliedItems,
          summary: snapshot.summary,
        },
      },
    )
  }

  return snapshot
}

async function listInventoryMappingOptions(search?: string | null) {
  return listInventoryMarketplaceOrganizations(search)
}

export {
  PUBLIC_DELIVERING_SHOP_WHERE,
  PUBLIC_SHOP_WHERE,
  attachLiveEta,
  getAuthoritativeCheckoutSnapshot,
  getMappedPublicShop,
  getPublicCatalogProduct,
  getPublicShop,
  listInventoryMappingOptions,
  listPublicShopCatalog,
  listPublicShopCategories,
  listPublicShops,
  listTrendingProducts,
  mapPublicShopSummary,
  searchPublicCatalog,
  searchShopsForItems,
  validatePublicCart,
}
