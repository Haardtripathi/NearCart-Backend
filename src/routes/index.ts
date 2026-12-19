import { Router } from 'express'

import adminRoutes from './admin.routes'
import authRoutes from './auth.routes'
import customerRoutes from './customer.routes'
import healthRoutes from './health.routes'
import internalRoutes from './internal.routes'
import locationRoutes from './location.routes'
import orderChatRoutes from './order-chat.routes'
import orderHelpRoutes from './order-help.routes'
import ordersRoutes from './orders.routes'
import publicRoutes from './public.routes'
import shopOwnerRoutes from './shop-owner.routes'
import shopsRoutes from './shops.routes'

const router = Router()

router.use('/auth', authRoutes)
router.use('/customer', customerRoutes)
router.use('/shop-owner', shopOwnerRoutes)
router.use('/admin', adminRoutes)
router.use(healthRoutes)
router.use(publicRoutes)
router.use(shopsRoutes)
router.use(ordersRoutes)
router.use(orderChatRoutes)
router.use(orderHelpRoutes)
router.use(locationRoutes)
router.use(internalRoutes)

export default router
