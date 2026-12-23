import { ensureCloudinaryConfigured } from '../config/cloudinary'
import env from '../config/env'

export function deliveryProofViewUrl(reference: string): string | null {
  try {
    const url = new URL(reference)
    const [, cloud, resource, delivery, ...parts] = url.pathname.split('/')
    if (delivery !== 'authenticated' || url.origin !== 'https://res.cloudinary.com') return reference
    if (cloud !== env.cloudinaryCloudName || resource !== 'image' || url.search || url.hash || url.username || url.password) return null
    if (!parts.every((part) => /^[\w.-]+$/.test(part)) || parts.at(-2) !== 'driver-delivery' || !parts.at(-1)?.endsWith('.jpg')) return null
    const storageKey = parts.join('/').slice(0, -4)
    return ensureCloudinaryConfigured().utils.private_download_url(storageKey, 'jpg', {
      resource_type: 'image', type: 'authenticated', expires_at: Math.floor(Date.now() / 1000) + 900, attachment: false,
    })
  } catch {
    return null
  }
}
