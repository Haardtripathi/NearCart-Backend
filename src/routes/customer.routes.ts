import { authRateLimiter, listPhotoRateLimiter, orderPhotoRateLimiter, shoppingListRateLimiter } from '../middleware/rateLimit'
import { uploadOrderPhotoHandler } from '../modules/uploads/uploads.controller'
import { parseShopLogoUpload } from '../modules/uploads/uploads.routes'
import { Router } from 'express'

import {
  addFavoriteShopHandler,
  createCustomerAddressHandler,
  deleteCustomerAddressHandler,
  getCustomerProfileHandler,
  listCustomerAddressesHandler,
  listCustomerOrdersHandler,
  listFavoriteShopIdsHandler,
  listFavoriteShopsHandler,
  registerCustomerDeviceTokenHandler,
  unregisterCustomerDeviceTokenHandler,
  removeFavoriteShopHandler,
  updateCustomerAddressHandler,
  updateCustomerProfileHandler,
} from '../controllers/customer.controller'
// COUPONS DISABLED 2026-09-26 (owner): uncomment to bring back (and restore the route below).
// import { validateCouponHandler } from '../controllers/coupon.controller'
import { getCustomerLoyaltyHandler } from '../controllers/loyalty.controller'
import { deleteCustomerAccountHandler } from '../controllers/account-deletion.controller'
import { getAreaRequestHandler, removeAreaRequestHandler, saveAreaRequestHandler } from '../controllers/area-requests.controller'
import { recordSearchMissHandler } from '../controllers/search-misses.controller'
import { getShoppingListHandler, matchShoppingListHandler, readShoppingListPhotoHandler } from '../controllers/shopping-list.controller'
import { addStockAlertHandler, listStockAlertsHandler, removeStockAlertHandler } from '../controllers/stock-alerts.controller'
import { requireAuth, requireRole } from '../middleware/auth'

const router = Router()

router.use(requireAuth, requireRole('CUSTOMER'))


router.post('/order-photos', orderPhotoRateLimiter, parseShopLogoUpload, uploadOrderPhotoHandler)
router.get('/profile', getCustomerProfileHandler)
router.patch('/profile', updateCustomerProfileHandler)
// Checks the password, so it is limited like signing in. POST: some proxies drop the body of a DELETE.
router.post('/account/delete', authRateLimiter, deleteCustomerAccountHandler)
router.get('/addresses', listCustomerAddressesHandler)
router.post('/addresses', createCustomerAddressHandler)
router.patch('/addresses/:id', updateCustomerAddressHandler)
router.delete('/addresses/:id', deleteCustomerAddressHandler)
router.get('/orders', listCustomerOrdersHandler)
router.post('/device-token', registerCustomerDeviceTokenHandler)
router.delete('/device-token', unregisterCustomerDeviceTokenHandler)
router.get('/favorites/shops', listFavoriteShopsHandler)
router.get('/favorites/shops/ids', listFavoriteShopIdsHandler)
router.post('/favorites/shops/:shopId', addFavoriteShopHandler)
router.delete('/favorites/shops/:shopId', removeFavoriteShopHandler)
router.post('/search-misses', recordSearchMissHandler)
router.get('/shopping-list', getShoppingListHandler)
router.post('/shopping-list/match', shoppingListRateLimiter, matchShoppingListHandler)
router.post('/shopping-list/photo', listPhotoRateLimiter, parseShopLogoUpload, readShoppingListPhotoHandler)
router.get('/area-request', getAreaRequestHandler)
router.put('/area-request', saveAreaRequestHandler)
router.delete('/area-request', removeAreaRequestHandler)
router.get('/stock-alerts', listStockAlertsHandler)
router.post('/stock-alerts', addStockAlertHandler)
router.delete('/stock-alerts/:variantId', removeStockAlertHandler)
// COUPONS DISABLED 2026-09-26 (owner): coupons are off — answer 410 so old app builds show a clear
// message instead of previewing a discount the order would never apply. Uncomment to bring back:
// router.post('/coupons/validate', validateCouponHandler)
router.post('/coupons/validate', (_request, response) => {
  response.status(410).json({ message: 'Coupons are switched off right now.' })
})
router.get('/loyalty', getCustomerLoyaltyHandler)

export default router
