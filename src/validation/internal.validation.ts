import { z } from 'zod'

const text = (max: number) => z.string().trim().min(1).max(max)
/** A shop owner deleted their account: see closeShopsOfOrganization. */
const closedShopsSchema = z.object({ organizationId: z.string().trim().min(1), state: z.enum(['HIDDEN', 'OPEN', 'GONE']) })

const optionalText = (max: number) => z.string().trim().max(max).nullish()

/** PUT /internal/shops/listing — everything a customer needs to find and reach the shop. */
const internalShopListingSchema = z.object({
  organizationId: text(100),
  branchId: text(100),
  businessName: text(200),
  ownerName: text(200),
  name: text(200),
  category: text(100),
  phone: text(30),
  email: optionalText(200),
  addressLine1: text(300),
  addressLine2: optionalText(300),
  city: text(100),
  pincode: text(20),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  logoImageUrl: z.string().trim().url().max(1000).nullish(),
  fssaiNumber: optionalText(20),
  gstin: optionalText(20),
})

type InternalShopListingInput = z.infer<typeof internalShopListingSchema>

export { closedShopsSchema, internalShopListingSchema }
export type { InternalShopListingInput }
