import { ensureCloudinaryConfigured } from '../../config/cloudinary'
import env from '../../config/env'
import prisma from '../../lib/prisma'
import { createHttpError } from '../../utils/httpError'
import { normalizeEvidenceImage } from '../../utils/evidenceImage'

interface UploadShopLogoOptions {
  fileBuffer: Buffer
  shopId: string
}

interface CloudinaryUploadResult {
  url: string
  publicId: string
  width?: number
  height?: number
  format?: string
  bytes?: number
}

function sanitizePathSegment(value: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'general'
  )
}

// Same `upload_stream` pattern as NearCart-Inventory/backend's
// `modules/uploads/uploads.service.ts` — a multer memory buffer piped straight to Cloudinary,
// no temp file on disk.
async function uploadShopLogo({
  fileBuffer,
  shopId,
}: UploadShopLogoOptions): Promise<CloudinaryUploadResult> {
  const cloudinary = ensureCloudinaryConfigured()

  const folder = [env.cloudinaryUploadFolder, 'shops', sanitizePathSegment(shopId)].join('/')

  return new Promise<CloudinaryUploadResult>((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: 'image',
        unique_filename: true,
        use_filename: true,
        overwrite: false,
      },
      (error, result) => {
        if (error || !result?.secure_url || !result.public_id) {
          reject(createHttpError(400, 'Image upload failed', error))
          return
        }

        resolve({
          url: result.secure_url,
          publicId: result.public_id,
          width: result.width,
          height: result.height,
          format: result.format,
          bytes: result.bytes,
        })
      },
    )

    stream.on('error', (error) => reject(createHttpError(400, 'Image upload failed', error)))
    stream.end(fileBuffer)
  })
}

/** A photo of an item a customer wants. Kept under the customer's own folder (checked at checkout). */
async function uploadOrderPhoto({ fileBuffer, userId, issueOrderId }: { fileBuffer: Buffer; userId: string; issueOrderId?: string }) {
  const normalized = await normalizeEvidenceImage(fileBuffer)
  const cloudinary = ensureCloudinaryConfigured()
  const folder = issueOrderId
    ? [env.cloudinaryUploadFolder, 'issue-photos', sanitizePathSegment(userId), sanitizePathSegment(issueOrderId)].join('/')
    : [env.cloudinaryUploadFolder, 'order-photos', sanitizePathSegment(userId)].join('/')

  const uploaded = await new Promise<{ url: string; publicId: string }>((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: 'image',
        allowed_formats: ['jpg', 'jpeg'],
        ...(issueOrderId ? { type: 'authenticated', format: 'jpg' } : {}),
        unique_filename: true,
        overwrite: false,
      },
      (error, result) => {
        if (error || !result?.secure_url || !result.public_id) {
          reject(createHttpError(400, 'Photo upload failed', error))
          return
        }
        resolve({ url: result.secure_url, publicId: result.public_id })
      },
    )

    stream.on('error', (error) => reject(createHttpError(400, 'Photo upload failed', error)))
    stream.end(normalized)
  })
  if (issueOrderId) {
    const reference = `https://res.cloudinary.com/${env.cloudinaryCloudName}/image/authenticated/${uploaded.publicId}.jpg`
    try {
      await prisma.issuePhotoUpload.create({ data: { orderId: issueOrderId, userId, url: reference, storageKey: uploaded.publicId, storageType: 'authenticated' } })
    } catch (error) {
      await cloudinary.uploader.destroy(uploaded.publicId, { resource_type: 'image', type: 'authenticated', invalidate: true }).catch(() => undefined)
      throw error
    }
    return {
      url: reference,
      previewUrl: cloudinary.utils.private_download_url(uploaded.publicId, 'jpg', {
        resource_type: 'image', type: 'authenticated', expires_at: Math.floor(Date.now() / 1000) + 900,
      }),
    }
  }
  return { url: uploaded.url }
}

export { uploadOrderPhoto, uploadShopLogo }
