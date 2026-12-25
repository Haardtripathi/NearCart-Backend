import { Router } from 'express'

import env from '../config/env'
import { legalPages } from '../services/legal-pages'
import { appUpdate } from '../utils/app-version'

import {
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
} from '../controllers/public.controller'
import { publicApiRateLimiter } from '../middleware/rateLimit'

const router = Router()

// Scoped to /public: this router is mounted path-less on /api (routes/index.ts), so a bare
// router.use(limiter) ran for EVERY request that reached it — /orders, /shops, /location and the
// Inventory backend's /internal/order-events webhooks all shared one 120-per-15-min per-IP bucket.
// Every order-status webhook comes from the one Inventory server IP, so a busy quarter-hour got
// customer status updates answered 429 (found by the local cross-app E2E run, 2026-12-10).
router.use('/public', publicApiRateLimiter)

router.get('/public/categories', listPublicShopCategoriesHandler)
router.get('/public/search', searchPublicCatalogHandler)
router.get('/public/trending', listTrendingProductsHandler)
router.get('/public/notices', listNoticesHandler)
router.get('/public/app-version', (request, response) => {
  response.json(appUpdate(String(request.query.version ?? ''), env.customerApp))
})
router.get('/public/privacy', (_request, response) => {
  response.type('html').send(legalPages.privacy())
})
router.get('/public/terms', (_request, response) => {
  response.type('html').send(legalPages.terms())
})
router.get('/public/shops', listPublicShopsHandler)
router.get('/public/shops/:shopIdOrSlug', getPublicShopHandler)
router.get('/public/shops/:shopIdOrSlug/catalog', listPublicShopCatalogHandler)
router.get(
  '/public/shops/:shopIdOrSlug/catalog/:productId',
  getPublicCatalogProductHandler,
)
router.get('/public/shops/:shopIdOrSlug/reviews', listShopReviewsHandler)
router.post('/public/cart/validate', validatePublicCartHandler)
router.post('/public/delivery-quote', getDeliveryQuoteHandler)

export default router
