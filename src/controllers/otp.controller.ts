import type { NextFunction, Request, Response } from 'express'

import {
  finishEmailChange,
  requestEmailVerificationOtp,
  requestPasswordCode,
  resetPasswordWithCode,
  startEmailChange,
  verifyEmailVerificationOtp,
} from '../services/otp.service'
import { buildMeta } from '../utils/response'
import { finishEmailChangeSchema, forgotPasswordSchema, resetPasswordSchema, startEmailChangeSchema, verifyOtpSchema } from '../validation/otp.validation'

async function sendOtpHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const user = request.auth!.user
    const result = await requestEmailVerificationOtp({
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      isVerified: user.isVerified,
    })

    response.status(200).json({
      success: true,
      message: result.delivered
        ? 'Verification code sent to your email.'
        : 'Verification code generated (email delivery not configured — check server logs in dev).',
      cooldownSeconds: result.cooldownSeconds,
      meta: buildMeta(),
    })
  } catch (error) {
    next(error)
  }
}

async function verifyOtpHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const payload = verifyOtpSchema.parse(request.body)

    await verifyEmailVerificationOtp(request.auth!.userId, payload.code)

    response.status(200).json({
      success: true,
      message: 'Email verified successfully.',
      meta: buildMeta(),
    })
  } catch (error) {
    next(error)
  }
}

async function forgotPasswordHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    await requestPasswordCode(forgotPasswordSchema.parse(request.body).email)

    response.status(200).json({
      success: true,
      message: 'If this email has an account, a code is on its way.',
      meta: buildMeta(),
    })
  } catch (error) {
    next(error)
  }
}

async function resetPasswordHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    await resetPasswordWithCode(resetPasswordSchema.parse(request.body))

    response.status(200).json({ success: true, message: 'Password changed.', meta: buildMeta() })
  } catch (error) {
    next(error)
  }
}

async function startEmailChangeHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    const item = await startEmailChange(request.auth!.userId, startEmailChangeSchema.parse(request.body))
    response.status(200).json({ item, meta: buildMeta() })
  } catch (error) {
    next(error)
  }
}

async function finishEmailChangeHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    const item = await finishEmailChange(request.auth!.userId, finishEmailChangeSchema.parse(request.body))
    response.status(200).json({ item, meta: buildMeta() })
  } catch (error) {
    next(error)
  }
}

export {
  finishEmailChangeHandler,
  forgotPasswordHandler,
  resetPasswordHandler,
  sendOtpHandler,
  startEmailChangeHandler,
  verifyOtpHandler,
}
