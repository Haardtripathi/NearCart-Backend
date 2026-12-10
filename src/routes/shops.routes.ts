import { Router } from 'express'

import { getShopDetails, listShops } from '../controllers/shops.controller'
import { publicApiRateLimiter } from '../middleware/rateLimit'

const router = Router()

// Was covered only by public.routes' path-less limiter, which used to run for every request.
router.get('/shops', publicApiRateLimiter, listShops)
router.get('/shops/:shopId', publicApiRateLimiter, getShopDetails)

export default router
