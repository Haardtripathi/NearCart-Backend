import sharp from 'sharp'

import { createHttpError } from './httpError'

/** Decode raster proof, respect camera orientation, and remove metadata before storage. */
export async function normalizeEvidenceImage(buffer: Buffer): Promise<Buffer> {
  try {
    const image = sharp(buffer, { limitInputPixels: 25_000_000, failOn: 'warning' })
    const metadata = await image.metadata()
    if (!metadata.format || !['jpeg', 'png', 'webp', 'heif'].includes(metadata.format) || (metadata.pages ?? 1) > 1) {
      throw new Error('Unsupported image format')
    }
    return await image.rotate()
      .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: 'white' })
      .jpeg({ quality: 82 })
      .toBuffer()
  } catch {
    throw createHttpError(400, 'Choose a valid photo, up to 25 megapixels (JPEG, PNG, WebP or supported HEIF).')
  }
}
