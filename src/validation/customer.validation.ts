import { z } from 'zod'

import { INDIAN_MOBILE_MESSAGE, normalizeIndianMobile, optionalAccountPhone } from '../utils/phone'

const optionalTrimmedString = z
  .string()
  .trim()
  .optional()
  .or(z.literal(''))

// Same shape as `optionalTrimmedString` but with an upper bound — a plain `.pipe()` onto that
// schema doesn't work here since piping runs unconditionally, including on the `undefined` case
// `.optional()` produces, and `z.string().max()` doesn't accept `undefined`; this builds the
// bounded string schema first instead.
function optionalTrimmedStringMax(max: number) {
  return z.string().trim().max(max).optional().or(z.literal(''))
}

// Adversarial sweep bug fix: was `z.number().finite().optional().nullable()` — accepted any
// finite number at all, including nonsense like latitude 999 or longitude -999 (confirmed live:
// a 201 with those values stored as-is). Every distance/ETA/delivery-fee calculation downstream
// (`haversineDistanceKm`, `assertWithinServiceArea`, `delivery-eta.service.ts`) assumes real
// coordinates and silently produces garbage (NaN or wildly wrong distances) for out-of-range
// input rather than erroring — worse than just an ugly value, since a bogus "within range"/"out
// of range" service-area decision can follow from it. `public.validation.ts`'s
// `shopGeoQuerySchema` and `orders.validation.ts`'s `checkoutPayloadSchema` already bound these
// correctly; this was the one place (shared with shop-owner.validation.ts's identical copy) that
// didn't.
const ADDRESS_PIN_MESSAGE = 'Set the pin on the map for this address'

// Adversarial sweep bug fix: none of these free-text fields had an upper bound — confirmed live,
// a 100,000-character `fullName` was accepted and stored as-is (200 OK). Bounds below are
// generous (real names/labels/addresses are always far shorter) — purpose is closing an
// unbounded-storage/rendering-abuse vector, not constraining legitimate input.
const MAX_NAME_LENGTH = 150
const MAX_LABEL_LENGTH = 60
const MAX_ADDRESS_LINE_LENGTH = 200
const MAX_CITY_AREA_LENGTH = 100
const MAX_PINCODE_LENGTH = 20
const MAX_LANDMARK_LENGTH = 200

const optionalLine2 = optionalTrimmedStringMax(MAX_ADDRESS_LINE_LENGTH)
const optionalArea = optionalTrimmedStringMax(MAX_CITY_AREA_LENGTH)
const optionalLandmark = optionalTrimmedStringMax(MAX_LANDMARK_LENGTH)

const updateCustomerProfileSchema = z
  .object({
    fullName: z
      .string()
      .trim()
      .min(2, 'Full name must be at least 2 characters')
      .max(MAX_NAME_LENGTH, `Full name must be at most ${MAX_NAME_LENGTH} characters`)
      .optional(),
    phone: optionalAccountPhone,
  })
  .refine(
    (value) => Object.values(value).some((field) => field !== undefined),
    'At least one profile field is required',
  )

const createAddressSchema = z.object({
  label: z.string().trim().min(1, 'Address label is required').max(MAX_LABEL_LENGTH),
  fullName: z.string().trim().min(2, 'Full name is required').max(MAX_NAME_LENGTH),
  phone: z
      .string()
      .trim()
      .refine((value) => normalizeIndianMobile(value) !== null, INDIAN_MOBILE_MESSAGE)
      .transform((value) => normalizeIndianMobile(value) as string),
  line1: z.string().trim().min(1, 'Address line 1 is required').max(MAX_ADDRESS_LINE_LENGTH),
  line2: optionalLine2,
  city: z.string().trim().min(1, 'City is required').max(MAX_CITY_AREA_LENGTH),
  area: optionalArea,
  pincode: z.string().trim().min(1, 'Pincode is required').max(MAX_PINCODE_LENGTH),
  landmark: optionalLandmark,
  // Required (product decision 2026-12-09): an address without a map pin can't be checked against
  // a shop's delivery radius, and checkout now refuses one. Clients capture it with the map picker.
  latitude: z.number({ message: ADDRESS_PIN_MESSAGE }).finite().min(-90).max(90),
  longitude: z.number({ message: ADDRESS_PIN_MESSAGE }).finite().min(-180).max(180),
  isDefault: z.boolean().optional(),
})

const updateAddressSchema = createAddressSchema
  .partial()
  .refine(
    (value) => Object.values(value).some((field) => field !== undefined),
    'At least one address field is required',
  )
  // The pin moves as a pair — half a coordinate is no location. (Neither may be cleared: the
  // fields above no longer accept null.)
  .refine(
    (value) => (value.latitude === undefined) === (value.longitude === undefined),
    { message: 'Send both latitude and longitude when moving the map pin', path: ['latitude'] },
  )

const registerDeviceTokenSchema = z.object({
  expoPushToken: z.string().trim().min(1, 'Expo push token is required'),
  platform: optionalTrimmedString,
})

type UpdateCustomerProfileInput = z.infer<typeof updateCustomerProfileSchema>
type CreateAddressInput = z.infer<typeof createAddressSchema>
type UpdateAddressInput = z.infer<typeof updateAddressSchema>
type RegisterDeviceTokenInput = z.infer<typeof registerDeviceTokenSchema>

const deleteAccountSchema = z.object({ password: z.string().min(1, 'Enter your password.').max(200) })

const recordId = z.string().trim().min(1).max(100)

// Shops read this word, so only what a product can be called: letters, digits and a little punctuation.
const areaRequestSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  area: z.string().trim().max(80).optional(),
})

const searchMissSchema = z.object({
  q: z
    .string()
    .trim()
    .min(3)
    .max(40)
    .regex(/^[\p{L}\p{M}\p{N} .,&%'’+/-]+$/u)
    .regex(/\p{L}.*\p{L}/u),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
})

const shoppingListSchema = z.object({
  text: z.string().trim().min(1, 'Write what you need first.').max(3000, 'This list is too long.'),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  shopId: recordId.optional(),
  lang: z.string().trim().max(10).optional(),
})

const stockAlertSchema = z.object({ shopId: recordId, productId: recordId, variantId: recordId })

export {
  createAddressSchema,
  deleteAccountSchema,
  registerDeviceTokenSchema,
  areaRequestSchema,
  searchMissSchema,
  shoppingListSchema,
  stockAlertSchema,
  updateAddressSchema,
  updateCustomerProfileSchema,
}

export type {
  CreateAddressInput,
  RegisterDeviceTokenInput,
  UpdateAddressInput,
  UpdateCustomerProfileInput,
}
