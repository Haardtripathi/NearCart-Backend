import { Router } from 'express'

import {
  answerReviewHandler,
  listReviewsForShopHandler,
  listShopDemandHandler,
  listShopsTodayStatusHandler,
  receiveInventoryOrderEventHandler,
  saveShopListingHandler,
  updateShopsScheduleHandler,
  updateShopsTodayStatusHandler,
} from '../controllers/internal.controller'
import { requireInternalServiceAuth } from '../middleware/internalService'

const router = Router()

router.use('/internal', requireInternalServiceAuth)
router.post('/internal/order-events', receiveInventoryOrderEventHandler)
router.get('/internal/shops/demand', listShopDemandHandler)
router.get('/internal/shops/today-status', listShopsTodayStatusHandler)
router.patch('/internal/shops/today-status', updateShopsTodayStatusHandler)
router.patch('/internal/shops/schedule', updateShopsScheduleHandler)
router.put('/internal/shops/listing', saveShopListingHandler)
router.get('/internal/shops/reviews', listReviewsForShopHandler)
router.put('/internal/shops/reviews/:reviewId/reply', answerReviewHandler)

export default router
