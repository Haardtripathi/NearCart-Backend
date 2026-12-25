import { Router } from 'express'

import {
  changePasswordHandler,
  loginHandler,
  logoutHandler,
  meHandler,
  refreshHandler,
  registerCustomerHandler,
  registerShopOwnerHandler,
} from '../controllers/auth.controller'
import {
  finishEmailChangeHandler,
  forgotPasswordHandler,
  resetPasswordHandler,
  sendOtpHandler,
  startEmailChangeHandler,
  verifyOtpHandler,
} from '../controllers/otp.controller'
import { requireAuth } from '../middleware/auth'
import { authRateLimiter, otpRateLimiter, passwordRateLimiter } from '../middleware/rateLimit'

const router = Router()

router.post(
  '/register/customer',
  authRateLimiter,
  registerCustomerHandler,
)
router.post(
  '/register/shop-owner',
  authRateLimiter,
  registerShopOwnerHandler,
)
router.post('/login', authRateLimiter, loginHandler)
router.post('/logout', logoutHandler)
router.get('/me', requireAuth, meHandler)
router.post('/refresh', refreshHandler)

// "Forgot password?": an emailed code sets a new password.
router.post('/forgot-password', passwordRateLimiter, forgotPasswordHandler)
router.post('/reset-password-code', passwordRateLimiter, resetPasswordHandler)

// Email OTP verification (sets User.isVerified = true on success).
router.post('/otp/send', requireAuth, otpRateLimiter, sendOtpHandler)
router.post('/otp/verify', requireAuth, otpRateLimiter, verifyOtpHandler)

// Another email address for the same account; the code goes to the new one.
router.post('/change-password', requireAuth, passwordRateLimiter, changePasswordHandler)
router.post('/change-email', requireAuth, otpRateLimiter, startEmailChangeHandler)
router.post('/change-email/confirm', requireAuth, otpRateLimiter, finishEmailChangeHandler)

export default router
