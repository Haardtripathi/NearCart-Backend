import type { NextFunction, Request, Response } from 'express'

import { assertShopOwnership } from '../../services/shop-owner.service'
import { loadCustomerOrderTarget } from '../../services/inventory-order-proxy.service'
import { createHttpError } from '../../utils/httpError'
import { buildMeta } from '../../utils/response'
import { uploadOrderPhoto, uploadShopLogo } from './uploads.service'

async function uploadShopLogoHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const shopId = request.params.shopId as string

    await assertShopOwnership(request.auth!.userId, shopId)

    if (!request.file) {
      throw createHttpError(400, 'Image file is required')
    }

    const result = await uploadShopLogo({
      fileBuffer: request.file.buffer,
      shopId,
    })

    response.status(201).json({
      item: { url: result.url },
      meta: buildMeta(),
    })
  } catch (error) {
    next(error)
  }
}

async function uploadOrderPhotoHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    if (!request.file) {
      throw createHttpError(400, 'Image file is required')
    }

    // Not just any image/*: an SVG can carry scripts, and the shop opens these in a browser.
    if (!['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'].includes(request.file.mimetype)) {
      throw createHttpError(400, 'Please choose a photo (JPG, PNG, WebP or HEIC).')
    }

    const userId = request.auth!.userId
    const orderId = typeof request.params.orderId === 'string' ? request.params.orderId : undefined
    const order = orderId ? await loadCustomerOrderTarget(orderId, userId) : null
    const result = await uploadOrderPhoto({ fileBuffer: request.file.buffer, userId, issueOrderId: order?.id })

    response.status(201).json({ item: result, meta: buildMeta() })
  } catch (error) {
    next(error)
  }
}

export { uploadOrderPhotoHandler, uploadShopLogoHandler }
