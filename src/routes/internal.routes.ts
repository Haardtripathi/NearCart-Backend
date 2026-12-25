import { Router } from 'express'

import {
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

export default router
