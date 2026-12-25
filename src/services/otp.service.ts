import crypto from 'crypto'

import { sendMail } from '../config/mailer'
import env from '../config/env'
import prisma from '../lib/prisma'
import { kvDel, kvGet, kvIncr, kvSet, kvTtlRemaining } from '../lib/kvStore'
import { createHttpError } from '../utils/httpError'
import { hashPassword, verifyPassword } from '../utils/password'
import { normalizeEmail } from '../utils/user'
import type { HttpError } from '../types/http'

type OtpPurpose = 'email-verification' | 'password-reset' | 'email-change'

/** Codes of one kind one account can ask for in a day; each allows a few guesses. */
const CODES_PER_DAY = 10

const NO_CODE_MESSAGE = 'No active verification code found. Please request a new one.'

function otpKey(purpose: OtpPurpose, kind: 'code' | 'cooldown' | 'attempts' | 'today', userId: string): string {
  return `otp:${purpose}:${kind}:${userId}`
}

function generateOtpCode(): string {
  // 6-digit numeric code, zero-padded (e.g. "004821")
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, '0')
}

function hashOtpCode(code: string): string {
  return crypto.createHash('sha256').update(code).digest('hex')
}

/**
 * Constant-time comparison of two equal-length hex hashes. Plain `!==`
 * would short-circuit on the first differing byte, which is a (largely
 * theoretical, given SHA-256's avalanche effect) timing side-channel;
 * `crypto.timingSafeEqual` closes it cheaply. Falls back to `false` on any
 * length mismatch rather than throwing (timingSafeEqual requires equal
 * length buffers).
 */
function safeCompareHashes(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, 'hex')
  const bufferB = Buffer.from(b, 'hex')

  if (bufferA.length !== bufferB.length) {
    return false
  }

  return crypto.timingSafeEqual(bufferA, bufferB)
}

/**
 * The OTP store (Redis, when configured) and the SMTP transport are both
 * external dependencies that can fail mid-flow — e.g. Redis unreachable, or
 * an SMTP auth/connection error from nodemailer. Those raw errors carry
 * infrastructure details (hostnames, ports, connection failure reasons)
 * that must never reach the client: the generic error handler forwards
 * `Error#message` verbatim for anything that isn't one of our own
 * `HttpError`s. This fails closed (never silently treats the failure as
 * "verified"/"sent") while keeping the client-facing message generic; the
 * real error is still logged server-side for debugging.
 */
async function withCleanErrors<T>(
  operation: string,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action()
  } catch (error) {
    if ((error as HttpError | undefined)?.status) {
      throw error
    }

    console.error(`[NearKart] OTP ${operation} failed unexpectedly:`, error)

    throw createHttpError(
      503,
      'Verification service is temporarily unavailable. Please try again in a moment.',
    )
  }
}

interface CodeMail {
  subject: string
  text: string
  html: string
}

/**
 * Stores a fresh code's hash (Redis, or the in-memory fallback) and emails the code. When the email
 * fails, the code and its cooldown are taken back, so asking again works at once instead of
 * answering "please wait" for a code that never arrived.
 */
async function issueCode(
  purpose: OtpPurpose,
  user: { id: string; email: string },
  mail: (code: string, ttlMinutes: number) => CodeMail,
): Promise<{ delivered: boolean }> {
  const code = generateOtpCode()

  await kvSet(otpKey(purpose, 'code', user.id), hashOtpCode(code), env.otpTtlSeconds)
  await kvDel(otpKey(purpose, 'attempts', user.id))
  await kvSet(otpKey(purpose, 'cooldown', user.id), '1', env.otpResendCooldownSeconds)

  try {
    return await sendMail({ to: user.email, ...mail(code, Math.round(env.otpTtlSeconds / 60)) })
  } catch (error) {
    await kvDel(otpKey(purpose, 'code', user.id))
    await kvDel(otpKey(purpose, 'cooldown', user.id))
    throw error
  }
}

/** Passes only for the right code, once. Counts attempts to slow down guessing. */
async function useCode(purpose: OtpPurpose, userId: string, submittedCode: string): Promise<void> {
  const storedHash = await kvGet(otpKey(purpose, 'code', userId))

  if (!storedHash) {
    throw createHttpError(400, NO_CODE_MESSAGE)
  }

  const attempts = await kvIncr(otpKey(purpose, 'attempts', userId), env.otpTtlSeconds)

  if (attempts > env.otpMaxVerifyAttempts) {
    await kvDel(otpKey(purpose, 'code', userId))
    throw createHttpError(429, 'Too many incorrect attempts. Please request a new code.')
  }

  if (!safeCompareHashes(hashOtpCode(submittedCode), storedHash)) {
    throw createHttpError(400, 'Invalid or expired verification code')
  }

  await kvDel(otpKey(purpose, 'code', userId))
  await kvDel(otpKey(purpose, 'attempts', userId))
}

/**
 * Emails a code that proves the account's address. Enforces a resend cooldown so the endpoint
 * can't be hammered to re-trigger email sends.
 */
async function requestEmailVerificationOtp(user: {
  id: string
  email: string
  fullName: string
  isVerified: boolean
}): Promise<{ cooldownSeconds: number; delivered: boolean }> {
  if (user.isVerified) {
    throw createHttpError(400, 'This account is already verified')
  }

  return withCleanErrors('send', async () => {
    const cooldownRemaining = await kvTtlRemaining(otpKey('email-verification', 'cooldown', user.id))

    if (cooldownRemaining > 0) {
      throw createHttpError(
        429,
        `Please wait ${cooldownRemaining}s before requesting another code`,
        { retryAfterSeconds: cooldownRemaining },
      )
    }

    const { delivered } = await issueCode('email-verification', user, (code, ttlMinutes) => ({
      subject: `${env.appName} verification code`,
      text: `Hi ${user.fullName},\n\nYour ${env.appName} verification code is ${code}. It expires in ${ttlMinutes} minutes.\n\nIf you didn't request this, you can ignore this email.`,
      html: `<p>Hi ${user.fullName},</p><p>Your ${env.appName} verification code is:</p><p style="font-size:24px;font-weight:bold;letter-spacing:4px;">${code}</p><p>It expires in ${ttlMinutes} minutes. If you didn't request this, you can ignore this email.</p>`,
    }))

    return { cooldownSeconds: env.otpResendCooldownSeconds, delivered }
  })
}

/** Checks the emailed code and, on success, sets `User.isVerified = true`. */
async function verifyEmailVerificationOtp(
  userId: string,
  submittedCode: string,
): Promise<void> {
  return withCleanErrors('verify', async () => {
    await useCode('email-verification', userId, submittedCode)

    await prisma.user.update({
      where: { id: userId },
      data: { isVerified: true },
    })
  })
}

async function assertCodesLeftToday(purpose: OtpPurpose, userId: string): Promise<void> {
  const today = Number(await kvGet(otpKey(purpose, 'today', userId))) || 0
  if (today >= CODES_PER_DAY) {
    throw createHttpError(429, "You've asked for too many codes today. Try again tomorrow, or contact support.")
  }
}

const EMAIL_IN_USE = 'Another account uses this email. Use a different one.'

/**
 * A typing mistake at sign-up, or an address that is gone: without this the person could never order,
 * nor get a new password. The account moves only after the code from the new address, so a second
 * mistake locks nobody out. The code belongs to that address; the right one can follow at once.
 */
async function startEmailChange(userId: string, input: { email: string; password: string }): Promise<{ email: string }> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } })
  // Not 401: the apps read that as "signed out".
  if (!(await verifyPassword(input.password, user.passwordHash))) throw createHttpError(403, 'That password is not right.')
  const email = normalizeEmail(input.email)
  if (email === user.email && user.isVerified) throw createHttpError(400, 'This is your email already.')
  if (await prisma.user.count({ where: { email, id: { not: userId } } })) throw createHttpError(409, EMAIL_IN_USE)

  return withCleanErrors('send', async () => {
    const subject = { id: `${userId}:${email}`, email }
    if ((await kvTtlRemaining(otpKey('email-change', 'cooldown', subject.id))) > 0) return { email }
    await assertCodesLeftToday('email-change', userId)
    await issueCode('email-change', subject, (code, ttlMinutes) => ({
      subject: `Your code for your new ${env.appName} email`,
      text: `Your code is ${code}. It expires in ${ttlMinutes} minutes. Type it in the app, then your account uses this email.\n\nIf you did not ask for this, ignore this email.`,
      html: `<p>Type this code in the app, then your account uses this email:</p><p style="font-size:24px;font-weight:bold;letter-spacing:4px;">${code}</p><p>It expires in ${ttlMinutes} minutes. If you did not ask for this, ignore this email.</p>`,
    }))
    await kvIncr(otpKey('email-change', 'today', userId), 24 * 60 * 60)
    return { email }
  })
}

async function finishEmailChange(userId: string, input: { email: string; code: string }): Promise<{ email: string }> {
  const email = normalizeEmail(input.email)
  return withCleanErrors('verify', async () => {
    await useCode('email-change', `${userId}:${email}`, input.code)
    const before = await prisma.user.findUniqueOrThrow({ where: { id: userId } })
    // Somebody may have signed up with it in the meantime.
    if (await prisma.user.count({ where: { email, id: { not: userId } } })) throw createHttpError(409, EMAIL_IN_USE)
    await prisma.user.update({ where: { id: userId }, data: { email, isVerified: true } })
    // If it was somebody else with the open phone, the old address hears about it.
    if (before.isVerified && before.email !== email) {
      const text = `Your ${env.appName} account now uses another email address. Was this not you? Contact support right away.`
      void sendMail({ to: before.email, subject: `Your ${env.appName} email was changed`, text, html: `<p>${text}</p>` }).catch((error: unknown) => {
        console.warn('[NearKart] Could not tell the old address about an email change:', error)
      })
    }
    return { email }
  })
}

/**
 * "Forgot password?": emails a code for a new password. The answer never says whether the address
 * has an account; asking again within the cooldown is answered the same way, and the code that
 * went out still works.
 */
async function requestPasswordCode(emailInput: string): Promise<void> {
  const user = await prisma.user.findUnique({ where: { email: normalizeEmail(emailInput) } })
  if (!user?.isActive) return

  return withCleanErrors('send', async () => {
    if ((await kvTtlRemaining(otpKey('password-reset', 'cooldown', user.id))) > 0) return

    await assertCodesLeftToday('password-reset', user.id)

    await issueCode('password-reset', user, (code, ttlMinutes) => ({
      subject: `Your code for a new ${env.appName} password`,
      text: `Your code to choose a new password is ${code}. It expires in ${ttlMinutes} minutes.\n\nNever share this code: ${env.appName} will not ask you for it. If you did not ask for a new password, ignore this email and your password stays as it is.`,
      html: `<p>Enter this code in the app to choose a new password:</p><p style="font-size:24px;font-weight:bold;letter-spacing:4px;">${code}</p><p>It expires in ${ttlMinutes} minutes.</p><p>Never share this code: ${env.appName} will not ask you for it. If you did not ask for a new password, ignore this email and your password stays as it is.</p>`,
    }))
    await kvIncr(otpKey('password-reset', 'today', user.id), 24 * 60 * 60)
  })
}

/**
 * Sets a new password with the emailed code and signs the account out everywhere. The code also
 * proves who owns the inbox, so it verifies the email as well.
 */
async function resetPasswordWithCode(input: { email: string; code: string; password: string }): Promise<void> {
  const user = await prisma.user.findUnique({ where: { email: normalizeEmail(input.email) } })
  if (!user?.isActive) {
    throw createHttpError(400, NO_CODE_MESSAGE)
  }

  return withCleanErrors('verify', async () => {
    await useCode('password-reset', user.id, input.code)
    const passwordHash = await hashPassword(input.password)
    await prisma.$transaction([
      prisma.user.update({ where: { id: user.id }, data: { passwordHash, isVerified: true } }),
      prisma.refreshToken.deleteMany({ where: { userId: user.id } }),
      prisma.deviceToken.deleteMany({ where: { ownerId: user.id } }),
    ])
  })
}

export {
  finishEmailChange,
  requestEmailVerificationOtp,
  requestPasswordCode,
  resetPasswordWithCode,
  startEmailChange,
  verifyEmailVerificationOtp,
}
