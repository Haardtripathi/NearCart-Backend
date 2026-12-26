import type { NextFunction, Request, Response } from 'express'

import {
  getPublicCatalogProduct,
  getPublicShop,
  listPublicShopCatalog,
  listPublicShopCategories,
  listPublicShops,
  listTrendingProducts,
  searchPublicCatalog,
  validatePublicCart,
} from '../services/public-storefront.service'
import { listShopReviews } from '../services/order-review.service'
import { noticesAt } from '../services/service-notices.service'
import { quoteBasketDelivery } from '../services/delivery-pricing.service'
import {
  deliveryQuoteSchema,
  publicCartValidationSchema,
  publicSearchQuerySchema,
  placeQuerySchema,
  publicTrendingQuerySchema,
  shopCatalogQuerySchema,
  shopGeoQuerySchema,
  shopListQuerySchema,
} from '../validation/public.validation'
import { shopReviewsQuerySchema } from '../validation/order-review.validation'
import { getTimestamp } from '../utils/time'

async function listPublicShopsHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const query = shopListQuerySchema.parse(request.query)
    const result = await listPublicShops(
      query.lat != null && query.lng != null
        ? { latitude: query.lat, longitude: query.lng }
        : null,
      {
        search: query.search || undefined,
        category: query.category || undefined,
        city: query.city || undefined,
        includeNearby: query.includeNearby,
      },
      { page: query.page, limit: query.limit },
    )

    response.status(200).json({
      ...result,
      meta: {
        ...result.meta,
        source: 'database+inventory',
        timestamp: getTimestamp(),
      },
    })
  } catch (error) {
    next(error)
  }
}

async function listPublicShopCategoriesHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const geo = shopGeoQuerySchema.parse(request.query)
    const result = await listPublicShopCategories(
      geo.lat != null && geo.lng != null ? { latitude: geo.lat, longitude: geo.lng } : null,
    )

    response.status(200).json({
      ...result,
      meta: {
        source: 'database',
        timestamp: getTimestamp(),
      },
    })
  } catch (error) {
    next(error)
  }
}

async function searchPublicCatalogHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const query = publicSearchQuerySchema.parse(request.query)
    const result = await searchPublicCatalog(query.q, {
      category: query.category || undefined,
      city: query.city || undefined,
      limit: query.limit,
      language: query.lang || undefined,
      vegOnly: query.vegOnly,
      customerCoordinates:
        query.lat != null && query.lng != null ? { latitude: query.lat, longitude: query.lng } : null,
    })

    response.status(200).json({
      ...result,
      meta: {
        ...result.meta,
        source: 'database+inventory',
        timestamp: getTimestamp(),
      },
    })
  } catch (error) {
    next(error)
  }
}

/** NearCart's own notices at a place: rain, a curfew, no orders for a while. */
async function listNoticesHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    const { lat, lng } = placeQuerySchema.parse(request.query)
    response.status(200).json({ items: await noticesAt({ latitude: lat, longitude: lng }) })
  } catch (error) {
    next(error)
  }
}

async function listTrendingProductsHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const query = publicTrendingQuerySchema.parse(request.query)
    const result = await listTrendingProducts({
      category: query.category || undefined,
      city: query.city || undefined,
      limit: query.limit,
      language: query.lang || undefined,
      customerCoordinates:
        query.lat != null && query.lng != null ? { latitude: query.lat, longitude: query.lng } : null,
    })

    response.status(200).json({
      ...result,
      meta: {
        ...result.meta,
        source: 'database+inventory',
        timestamp: getTimestamp(),
      },
    })
  } catch (error) {
    next(error)
  }
}

async function getPublicShopHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const geo = shopGeoQuerySchema.parse(request.query)
    const result = await getPublicShop(
      request.params.shopIdOrSlug as string,
      geo.lat != null && geo.lng != null
        ? { latitude: geo.lat, longitude: geo.lng }
        : null,
    )

    response.status(200).json({
      ...result,
      meta: {
        source: 'database+inventory',
        timestamp: getTimestamp(),
      },
    })
  } catch (error) {
    next(error)
  }
}

async function listPublicShopCatalogHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const query = shopCatalogQuerySchema.parse(request.query)
    const result = await listPublicShopCatalog(
      request.params.shopIdOrSlug as string,
      query,
      query.lat != null && query.lng != null
        ? { latitude: query.lat, longitude: query.lng }
        : null,
    )

    response.status(200).json({
      ...result,
      meta: {
        source: 'database+inventory',
        timestamp: getTimestamp(),
      },
    })
  } catch (error) {
    next(error)
  }
}

async function getPublicCatalogProductHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const geo = shopGeoQuerySchema.parse(request.query)
    const result = await getPublicCatalogProduct(
      request.params.shopIdOrSlug as string,
      request.params.productId as string,
      typeof request.query.lang === 'string' ? request.query.lang : null,
      geo.lat != null && geo.lng != null
        ? { latitude: geo.lat, longitude: geo.lng }
        : null,
    )

    response.status(200).json({
      ...result,
      meta: {
        source: 'database+inventory',
        timestamp: getTimestamp(),
      },
    })
  } catch (error) {
    next(error)
  }
}

async function listShopReviewsHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const query = shopReviewsQuerySchema.parse(request.query)
    const result = await listShopReviews(request.params.shopIdOrSlug as string, query)

    response.status(200).json({
      ...result,
      meta: {
        ...result.meta,
        source: 'database',
        timestamp: getTimestamp(),
      },
    })
  } catch (error) {
    next(error)
  }
}

async function validatePublicCartHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const payload = publicCartValidationSchema.parse(request.body)
    const result = await validatePublicCart(payload)

    response.status(200).json({
      ...result,
      meta: {
        source: 'database+inventory',
        timestamp: getTimestamp(),
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * `POST /api/public/delivery-quote` — what a multi-shop basket actually costs to deliver, with
 * shops that are close to each other charged as one trip. Public and unauthenticated like the
 * rest of `/public` (it reveals nothing a customer can't already see on the shop pages), and
 * cheap: one `shop.findMany` plus arithmetic, no inventory-bridge calls.
 */
async function getDeliveryQuoteHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const payload = deliveryQuoteSchema.parse(request.body)
    const result = await quoteBasketDelivery({
      shopIds: payload.shopIds,
      latitude: payload.lat,
      longitude: payload.lng,
    })

    response.status(200).json({
      ...result,
      meta: {
        source: 'database',
        timestamp: getTimestamp(),
      },
    })
  } catch (error) {
    next(error)
  }
}

export {
  getDeliveryQuoteHandler,
  getPublicCatalogProductHandler,
  getPublicShopHandler,
  listPublicShopCatalogHandler,
  listPublicShopCategoriesHandler,
  listPublicShopsHandler,
  listShopReviewsHandler,
  listNoticesHandler,
  listTrendingProductsHandler,
  searchPublicCatalogHandler,
  validatePublicCartHandler,
}
