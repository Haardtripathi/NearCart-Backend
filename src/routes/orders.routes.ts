import { Router } from 'express'

import {
  addItemsHandler,
  cancelAddItemsHandler,
  cancelOrderHandler,
  createOrderHandler,
  createOrderReviewHandler,
  reportReviewHandler,
  setAvoidDriverHandler,
  getOrderByIdHandler,
  getCheckoutRequestHandler,
  respondToPartialFulfilmentHandler,
  respondToPhotoItemsHandler,
  startAddItemsHandler,
  updateDeliveryDetailsHandler,
} from '../controllers/orders.controller'
import { requireAuth, requireRole } from '../middleware/auth'
import { orderCreateRateLimiter } from '../middleware/rateLimit'

const router = Router()

router.post(
  '/orders',
  requireAuth,
  requireRole('CUSTOMER'),
  orderCreateRateLimiter,
  createOrderHandler,
)
router.get('/orders/checkout-requests/:shopId/:checkoutRequestId', requireAuth, requireRole('CUSTOMER'), getCheckoutRequestHandler)
router.get('/orders/:orderId', requireAuth, getOrderByIdHandler)
// Ownership-checked the same way as GET /orders/:orderId (service-layer
// `assertOrderAccessible`, not a route-level role gate) — an ADMIN or the
// owning SHOP_OWNER can reach this same as they can view the order, but the
// PENDING_CONFIRMATION-only business rule is what actually limits this to
// realistically being used by the customer before a shop has acted.
router.post('/orders/:orderId/cancel', requireAuth, cancelOrderHandler)
// A wrong flat, landmark, phone or note, corrected while the order runs.
router.patch('/orders/:orderId/delivery-details', requireAuth, requireRole('CUSTOMER'), updateDeliveryDetailsHandler)
router.post('/orders/:orderId/photo-items/respond', requireAuth, respondToPhotoItemsHandler)
// "Add more items" right after checkout: hold the shop, add them (or never mind).
router.post('/orders/:orderId/add-items/start', requireAuth, requireRole('CUSTOMER'), startAddItemsHandler)
router.post('/orders/:orderId/add-items/cancel', requireAuth, requireRole('CUSTOMER'), cancelAddItemsHandler)
router.post('/orders/:orderId/add-items', requireAuth, requireRole('CUSTOMER'), addItemsHandler)
// The customer's answer to a shop's partial-fulfilment proposal ("the shop can only supply 3 of
// your 5 items"). Role-gated to CUSTOMER and additionally ownership-checked in the service layer
// (`assertOrderAccessible`), same as every other order route — this is the customer's own
// decision to make, not a shop's or an admin's.
router.post(
  '/orders/:orderId/partial-response',
  requireAuth,
  requireRole('CUSTOMER'),
  respondToPartialFulfilmentHandler,
)
router.post(
  '/orders/:orderId/review',
  requireAuth,
  requireRole('CUSTOMER'),
  createOrderReviewHandler,
)
router.post('/reviews/:reviewId/report', requireAuth, requireRole('CUSTOMER'), reportReviewHandler)
router.put('/orders/:orderId/avoid-driver', requireAuth, requireRole('CUSTOMER'), setAvoidDriverHandler)

export default router
