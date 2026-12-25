import { Router } from 'express'

import {
  answerReviewHandler,
  closeShopsHandler,
  decideReportedReviewHandler,
  listReportedReviewsHandler,
  listReviewsForShopHandler,
  listShopDemandHandler,
  listWaitingAreasHandler,
  listShopsTodayStatusHandler,
  receiveInventoryOrderEventHandler,
  reportReviewAsShopHandler,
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
router.put('/internal/shops/closed', closeShopsHandler)
router.get('/internal/shops/reviews', listReviewsForShopHandler)
router.put('/internal/shops/reviews/:reviewId/reply', answerReviewHandler)
router.post('/internal/shops/reviews/:reviewId/report', reportReviewAsShopHandler)
router.get('/internal/area-requests', listWaitingAreasHandler)
router.get('/internal/reviews/reported', listReportedReviewsHandler)
router.post('/internal/reviews/reported/:reviewId', decideReportedReviewHandler)

export default router
