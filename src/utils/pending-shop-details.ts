import type { Shop } from '@prisma/client'

/** What an approved shop wants to change and the admin still has to agree to (`Shop.pendingDetails`). */
interface PendingShopDetails {
  name?: string
  address?: {
    addressLine1: string
    addressLine2: string | null
    city: string
    pincode: string
    latitude: number
    longitude: number
  }
}

/** Null when nothing waits; a refused request is only kept so that it isn't asked again. */
function readPendingDetails(shop: Pick<Shop, 'pendingDetails'>): PendingShopDetails | null {
  const value = shop.pendingDetails as (PendingShopDetails & { rejected?: boolean }) | null
  return value && !value.rejected ? value : null
}

export { readPendingDetails }
export type { PendingShopDetails }
