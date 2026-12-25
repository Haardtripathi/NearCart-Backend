import { z } from 'zod'

import { notSoldOnline } from '../utils/not-sold-online'
import { INDIAN_MOBILE_MESSAGE, normalizeIndianMobile } from '../utils/phone'
import { basketShopIdsSchema, cartValidationItemSchema, deliverFromSchema, deliverySpeedSchema } from './public.validation'

// Adversarial sweep bug fix: none of the free-text fields below had an upper bound — same
// live-confirmed unbounded-length gap as customer.validation.ts/shop-owner.validation.ts/
// auth.validation.ts, closed the same way here. `notes` in particular is customer-supplied
// free text stored verbatim per order with no bound at all previously.
const MAX_SHORT_TEXT_LENGTH = 200
const MAX_NOTES_LENGTH = 1000
const MAX_COUPON_CODE_LENGTH = 40
const MAX_ID_LENGTH = 100
const MAX_CHECKOUT_ITEMS = 200

const photoItemSchema = z.object({
  note: z
    .string()
    .trim()
    .max(500)
    .refine((note) => !notSoldOnline(note), "Shops can't send tobacco, alcohol or medicines that need a prescription through NearCart. Please take it out of your photo items.")
    .optional(),
  quantity: z.number().int().min(1).max(99),
  photos: z.array(z.string().url().max(500)).min(1, 'Each photo item needs a photo').max(3),
})

const addItemsSchema = z.object({
  /** Made once per attempt by the client, so a retry after a lost reply can't add twice. */
  requestId: z.string().trim().regex(/^[A-Za-z0-9_-]{8,80}$/),
  items: z
    .array(cartValidationItemSchema.pick({ productId: true, variantId: true, quantity: true, expectedPrice: true }))
    .min(1, 'Choose at least one item to add')
    .max(MAX_CHECKOUT_ITEMS),
})

const checkoutPayloadSchema = z.object({
  shopId: z.string().trim().min(1, 'Shop identifier is required').max(MAX_ID_LENGTH),
  addressId: z.string().trim().max(MAX_ID_LENGTH).optional().or(z.literal('')),
  customerName: z.string().trim().min(1, 'Customer name is required').max(MAX_SHORT_TEXT_LENGTH),
  customerPhone: z
      .string()
      .trim()
      .refine((value) => normalizeIndianMobile(value) !== null, INDIAN_MOBILE_MESSAGE)
      .transform((value) => normalizeIndianMobile(value) as string),
  customerEmail: z
    .string()
    .trim()
    .email('Email must be valid')
    .optional()
    .or(z.literal('')),
  deliveryAddressLine1: z.string().trim().min(1, 'Address line 1 is required').max(MAX_SHORT_TEXT_LENGTH),
  deliveryAddressLine2: z.string().trim().max(MAX_SHORT_TEXT_LENGTH).optional().default(''),
  city: z.string().trim().min(1, 'City is required').max(MAX_SHORT_TEXT_LENGTH),
  area: z.string().trim().max(MAX_SHORT_TEXT_LENGTH).optional().default(''),
  pincode: z.string().trim().min(1, 'Pincode is required').max(MAX_SHORT_TEXT_LENGTH),
  landmark: z.string().trim().max(MAX_SHORT_TEXT_LENGTH).optional().default(''),
  // Only used when addressId is not provided (an ad-hoc, not-yet-saved
  // delivery address) — lets service-area gating still run for that case.
  // Ignored when a saved addressId is supplied (that address's own
  // latitude/longitude is used instead).
  latitude: z.number().min(-90).max(90).optional().nullable(),
  longitude: z.number().min(-180).max(180).optional().nullable(),
  notes: z.string().trim().max(MAX_NOTES_LENGTH).optional().default(''),
  // When something is missing: ask me first (default), or send the rest without asking.
  ifMissing: z.enum(['ASK', 'SEND_REST']).optional(),
  // "Order for later": the start of one of the shop's delivery hours. Left out = as soon as possible.
  deliverFrom: deliverFromSchema,
  // The notes the customer pays with, so the driver brings change.
  paysWith: z.number().int().min(10).max(2000).nullable().optional(),
  // ONLINE PAYMENT DISABLED 2026-09-26 (owner): still parsed so old builds get a readable message
  // from createOrder() (orders.service.ts) rather than a generic 400 — only COD is accepted there.
  paymentMethod: z.enum(['COD', 'ONLINE', 'PAY_ON_PICKUP']),
  // Round-2 promo/coupon feature — optional. Resolved and re-validated server-side against the
  // authoritative checkout subtotal inside orders.service.ts's createOrder(); never trusted for
  // the discount amount itself, only the code string.
  // COUPONS DISABLED 2026-09-26 (owner): still accepted (so old clients don't get a 400) but
  // createOrder() ignores it — uncomment `normalizedCouponCode` in orders.service.ts to bring back.
  couponCode: z.string().trim().max(MAX_COUPON_CODE_LENGTH).optional().or(z.literal('')),
  // New feature: loyalty-points redemption at checkout. Optional — omitted/0 means "don't redeem
  // any" (the existing behavior, unaffected). The number here is only ever a *request*; the
  // authoritative amount actually redeemed is resolved server-side against the customer's real
  // balance inside orders.service.ts's createOrder() (see loyalty.service.ts's
  // `resolveLoyaltyRedemptionForCheckout`), the same "never trust a client-supplied money figure"
  // posture the coupon code already follows. Capped generously — the real cap is the customer's
  // balance and the per-order redemption ceiling, both enforced server-side.
  useLoyaltyPoints: z.number().int().min(0).max(1_000_000).optional(),
  // Multi-shop basket: every shop the customer is checking out from in this one go (this shop
  // included or not — either is fine). When present the server re-derives the delivery clustering
  // from these ids and stores THIS shop's allocated share as the order's `deliveryFee`, so the
  // created order charges exactly what the cart/checkout preview quoted. Same "never trust a
  // client-supplied money figure" posture as `couponCode`/`useLoyaltyPoints` above — these are
  // shop identifiers, not an amount, and every one of them is re-loaded and re-validated
  // server-side. Omitted = today's behaviour, a full independent fee for this shop alone.
  basketShopIds: basketShopIdsSchema,
  // Delivery batching (2026-09-26). `deliverySpeed` SAVER = cheaper, possibly shared delivery.
  // `checkoutGroupId` = a client-generated id sent identically with every shop's POST /orders of
  // one checkout; optional — the server derives one for older clients (see resolveCheckoutGroupId).
  deliverySpeed: deliverySpeedSchema,
  checkoutRequestId: z.string().trim().regex(/^[A-Za-z0-9_-]{8,80}$/).optional(),
  checkoutGroupId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{8,64}$/)
    .optional(),
  // `expectedPrice`/`expectedMrp` are optional and only used, when present, to detect a price
  // change between whenever the client last saw this item's price and the moment checkout is
  // actually submitted — see `getAuthoritativeCheckoutSnapshot`/`createOrderLocked` in
  // `orders.service.ts`. Bug found via live cross-repo testing 2026-08-09: this endpoint used to
  // only accept `productId`/`variantId`/`quantity`, so even a client that wanted to guard against
  // a mid-checkout price change (the way `POST /public/cart/validate` already supports via these
  // same two fields) structurally could not — the fields were stripped by this very `.pick()`
  // before ever reaching validation. Kept optional so older/non-browser callers that don't send
  // them are unaffected; only a caller that does provide `expectedPrice` gets the changed-price
  // check enforced.
  items: z
    .array(
      cartValidationItemSchema.pick({
        productId: true,
        variantId: true,
        quantity: true,
        expectedPrice: true,
        expectedMrp: true,
      }),
    )
    .max(MAX_CHECKOUT_ITEMS, `An order can contain at most ${MAX_CHECKOUT_ITEMS} distinct items`),
  // Items added by photo, priced by the shop after the order is placed.
  photoItems: z.array(photoItemSchema).max(10, 'You can add at most 10 photo items').optional(),
}).refine((value) => value.items.length > 0 || (value.photoItems?.length ?? 0) > 0, {
  message: 'At least one cart item is required',
  path: ['items'],
})

/** Corrections to an order on its way: the words on the address, never the place on the map. */
const deliveryDetailsSchema = z.object({
  deliveryAddressLine1: checkoutPayloadSchema.shape.deliveryAddressLine1,
  deliveryAddressLine2: checkoutPayloadSchema.shape.deliveryAddressLine2,
  landmark: checkoutPayloadSchema.shape.landmark,
  customerPhone: checkoutPayloadSchema.shape.customerPhone,
  notes: checkoutPayloadSchema.shape.notes,
})

/** Which of the shop-priced photo items the customer wants; the rest are removed. */
const photoItemsResponseSchema = z.object({
  acceptedItemIds: z.array(z.string().trim().min(1).max(MAX_ID_LENGTH)).max(20),
})

/**
 * The customer's answer to a shop's partial-fulfilment proposal. Deliberately just a boolean and
 * which of the offered replacements they take: the proposal itself (what was removed, what was reduced, what it now costs) lives in
 * the shop's back office and is read live over the bridge — a client echoing it back could only
 * ever be stale or tampered with.
 */
const partialFulfilmentResponseSchema = z.object({
  accepted: z.boolean(),
  replacementIds: z.array(z.string().trim().min(1).max(MAX_ID_LENGTH)).max(100).optional(),
})

type PartialFulfilmentResponseInput = z.infer<typeof partialFulfilmentResponseSchema>

type CheckoutPayloadInput = z.infer<typeof checkoutPayloadSchema>
type OrderAddItemsInput = z.infer<typeof addItemsSchema>
type DeliveryDetailsInput = z.infer<typeof deliveryDetailsSchema>
type CheckoutItemInput = CheckoutPayloadInput['items'][number]

export { addItemsSchema, checkoutPayloadSchema, deliveryDetailsSchema, partialFulfilmentResponseSchema, photoItemsResponseSchema }

export type {
  CheckoutItemInput,
  CheckoutPayloadInput,
  DeliveryDetailsInput,
  OrderAddItemsInput,
  PartialFulfilmentResponseInput,
}
