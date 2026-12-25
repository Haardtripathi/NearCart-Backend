import type { CookieOptions, Request } from 'express'

import { accountPhoneVariants } from '../utils/phone'
import env from '../config/env'
import prisma from '../lib/prisma'
import { authUserInclude, type AuthUser } from '../types/auth'
import { parseCookies } from '../utils/cookies'
import { createHttpError } from '../utils/httpError'
import { signAccessToken } from '../utils/jwt'
import { hashPassword, verifyPassword } from '../utils/password'
import { buildMeta } from '../utils/response'
import { mapSafeUser } from '../utils/serializers'
import { createRefreshTokenValue, createSuccessorTokenValue, hashToken } from '../utils/token'
import {
  getDashboardPathForRole,
  normalizeEmail,
  normalizeOptionalString,
} from '../utils/user'
import type {
  ChangePasswordInput,
  LoginInput,
  RegisterCustomerInput,
  RegisterShopOwnerInput,
} from '../validation/auth.validation'

function buildRefreshCookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    sameSite: env.nodeEnv === 'production' ? 'none' : 'lax',
    secure: env.nodeEnv === 'production',
    maxAge: env.refreshTokenTtlDays * 24 * 60 * 60 * 1000,
    path: '/api/auth',
  }
}

function getRefreshTokenFromRequest(request: Request): string | null {
  const cookies = parseCookies(request.headers.cookie)
  const cookieToken = cookies[env.authRefreshCookieName]

  if (cookieToken) {
    return cookieToken
  }

  // Native clients (React Native) have no cookie jar, so the rotating
  // refresh cookie system is unreachable for them unless we also accept the
  // token from the request body. Cookie is checked first so nothing changes
  // for the existing web flow; this is purely a fallback for native.
  const bodyToken = (request.body as Record<string, unknown> | undefined)?.[
    'refreshToken'
  ]

  return typeof bodyToken === 'string' && bodyToken.trim().length > 0
    ? bodyToken
    : null
}

async function getUserForAuth(userId: string): Promise<AuthUser | null> {
  return prisma.user.findUnique({
    where: {
      id: userId,
    },
    include: authUserInclude,
  })
}

function buildSessionResponse(
  user: AuthUser,
  accessToken: string,
  refreshExpiresAt: string,
) {
  return {
    user: mapSafeUser(user),
    accessToken,
    meta: buildMeta({
      role: user.role,
      dashboardPath: getDashboardPathForRole(user.role),
      refreshExpiresAt,
    }),
  }
}

async function assertUserFieldAvailability({
  email,
  phone,
  excludeUserId,
}: {
  email: string
  phone: string | null
  excludeUserId?: string
}): Promise<void> {
  const existingUserWithEmail = await prisma.user.findUnique({
    where: {
      email,
    },
  })

  if (existingUserWithEmail && existingUserWithEmail.id !== excludeUserId) {
    throw createHttpError(409, 'An account with this email already exists')
  }

  if (!phone) {
    return
  }

  const existingUserWithPhone = await prisma.user.findFirst({
    where: {
      phone: { in: accountPhoneVariants(phone) },
    },
  })

  if (existingUserWithPhone && existingUserWithPhone.id !== excludeUserId) {
    throw createHttpError(409, 'An account with this phone number already exists')
  }
}

async function assertShopOwnerFieldAvailability({
  gstNumber,
  excludeProfileId,
}: {
  gstNumber: string | null
  excludeProfileId?: string
}): Promise<void> {
  if (!gstNumber) {
    return
  }

  const existingProfile = await prisma.shopOwnerProfile.findUnique({
    where: {
      gstNumber,
    },
  })

  if (existingProfile && existingProfile.id !== excludeProfileId) {
    throw createHttpError(409, 'This GST number is already linked to another account')
  }
}

async function createRefreshSession(user: Pick<AuthUser, 'id'>) {
  const refreshToken = createRefreshTokenValue()
  const tokenHash = hashToken(refreshToken)
  const expiresAt = new Date(
    Date.now() + env.refreshTokenTtlDays * 24 * 60 * 60 * 1000,
  )

  await prisma.refreshToken.create({
    data: {
      userId: user.id,
      tokenHash,
      expiresAt,
    },
  })

  return {
    refreshToken,
    expiresAt: expiresAt.toISOString(),
  }
}

async function createAuthenticatedSession(userId: string) {
  const user = await getUserForAuth(userId)

  if (!user || !user.isActive) {
    throw createHttpError(401, 'Your account is not available for login')
  }

  const accessToken = signAccessToken(user)
  const refreshSession = await createRefreshSession(user)

  return {
    ...buildSessionResponse(user, accessToken, refreshSession.expiresAt),
    refreshToken: refreshSession.refreshToken,
  }
}

/**
 * The email was typed wrong, no code came, and the person signs up again with the right one: the first
 * try must not hold their phone number. An account that never confirmed its email can't have ordered.
 */
async function releasePhoneOfUnfinishedSignUp(phone: string, keepUserId?: string): Promise<void> {
  await prisma.user.updateMany({
    where: { phone: { in: accountPhoneVariants(phone) }, role: 'CUSTOMER', isVerified: false, customerOrders: { none: {} }, id: { not: keepUserId } },
    data: { phone: null },
  })
}

async function registerCustomer(payload: RegisterCustomerInput) {
  const email = normalizeEmail(payload.email)
  const phone = normalizeOptionalString(payload.phone)

  if (phone) await releasePhoneOfUnfinishedSignUp(phone)
  await assertUserFieldAvailability({ email, phone })

  const passwordHash = await hashPassword(payload.password)

  const user = await prisma.user.create({
    data: {
      fullName: payload.fullName.trim(),
      email,
      phone,
      passwordHash,
      role: 'CUSTOMER',
      customerProfile: {
        create: {},
      },
    },
  })

  return createAuthenticatedSession(user.id)
}

async function registerShopOwner(payload: RegisterShopOwnerInput) {
  const email = normalizeEmail(payload.email)
  const phone = normalizeOptionalString(payload.phone)
  const gstNumber = normalizeOptionalString(payload.gstNumber)

  await assertUserFieldAvailability({ email, phone })
  await assertShopOwnerFieldAvailability({ gstNumber })

  const passwordHash = await hashPassword(payload.password)

  const user = await prisma.user.create({
    data: {
      fullName: payload.fullName.trim(),
      email,
      phone,
      passwordHash,
      role: 'SHOP_OWNER',
      shopOwnerProfile: {
        create: {
          businessName: payload.businessName.trim(),
          gstNumber,
          isApproved: false,
        },
      },
    },
  })

  return createAuthenticatedSession(user.id)
}

async function login(payload: LoginInput) {
  const email = normalizeEmail(payload.email)
  const user = await prisma.user.findUnique({
    where: {
      email,
    },
  })

  if (!user) {
    throw createHttpError(401, 'Invalid email or password')
  }

  if (!user.isActive) {
    throw createHttpError(403, 'Your account is inactive. Contact support to continue')
  }

  const isPasswordValid = await verifyPassword(payload.password, user.passwordHash)

  if (!isPasswordValid) {
    throw createHttpError(401, 'Invalid email or password')
  }

  return createAuthenticatedSession(user.id)
}

/** Every other phone is logged out and gets no more messages; this one goes on with a new login. */
async function changePassword(userId: string, input: ChangePasswordInput) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { passwordHash: true } })
  // Not 401: the app reads that as "signed out".
  if (!(await verifyPassword(input.currentPassword, user.passwordHash))) {
    throw createHttpError(403, 'Your password is wrong. Type the one you use now.')
  }
  const passwordHash = await hashPassword(input.newPassword)
  await prisma.$transaction([
    prisma.user.update({ where: { id: userId }, data: { passwordHash } }),
    prisma.refreshToken.deleteMany({ where: { userId } }),
    prisma.deviceToken.deleteMany({ where: { ownerId: userId, ...(input.expoPushToken ? { expoPushToken: { not: input.expoPushToken } } : {}) } }),
  ])
  return createAuthenticatedSession(userId)
}

async function logout(refreshTokenValue: string | null): Promise<void> {
  if (!refreshTokenValue) {
    return
  }

  await prisma.refreshToken.updateMany({
    where: {
      tokenHash: hashToken(refreshTokenValue),
      revokedAt: null,
    },
    data: {
      revokedAt: new Date(),
    },
  })
}

async function getAuthenticatedUser(userId: string) {
  const user = await getUserForAuth(userId)

  if (!user) {
    throw createHttpError(404, 'User not found')
  }

  return {
    user: mapSafeUser(user),
    meta: buildMeta({
      role: user.role,
      dashboardPath: getDashboardPathForRole(user.role),
    }),
  }
}

/** How long a rotated token may still be exchanged, while its replacement is unused. */
const REFRESH_REPLAY_WINDOW_MS = 10 * 60 * 1000

async function findSuccessor(nextTokenHash: string) {
  // Right after losing a race the winner may not have committed yet.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const successor = await prisma.refreshToken.findUnique({ where: { tokenHash: nextTokenHash } })
    if (successor) {
      return successor
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return null
}

/**
 * Exchanges a refresh token for a new one (rotation).
 *
 * The replacement is derived from the old token, which makes the exchange repeatable: a client
 * whose reply was lost (bad signal), or a second tab refreshing at the same moment, gets the SAME
 * replacement instead of a 401. Until 2026-12-17 both were treated as theft, and one lost reply
 * signed the user out on every device. The unique `tokenHash` guarantees a token never has two
 * replacements, however many requests race — Turso does not serialize conditional UPDATEs tightly
 * enough to rely on those.
 *
 * Theft detection stays: once the replacement has itself been used (or signed out), presenting the
 * old token again revokes all of the user's sessions.
 */
async function refreshSession(refreshTokenValue: string | null) {
  if (!refreshTokenValue) {
    throw createHttpError(401, 'Refresh session not found')
  }

  const record = await prisma.refreshToken.findUnique({
    where: { tokenHash: hashToken(refreshTokenValue) },
    include: { user: { include: authUserInclude } },
  })

  if (!record) {
    throw createHttpError(401, 'Refresh session is invalid')
  }

  if (record.expiresAt <= new Date()) {
    throw createHttpError(401, 'Refresh session has expired')
  }

  const nextRefreshToken = createSuccessorTokenValue(refreshTokenValue, env.jwtAccessSecret)
  const nextTokenHash = hashToken(nextRefreshToken)
  let nextExpiresAt = new Date(Date.now() + env.refreshTokenTtlDays * 24 * 60 * 60 * 1000)

  if (record.revokedAt) {
    const successor = await prisma.refreshToken.findUnique({ where: { tokenHash: nextTokenHash } })

    if (!successor || successor.revokedAt) {
      await prisma.refreshToken.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      })
      throw createHttpError(401, 'Refresh session is invalid')
    }

    if (Date.now() - record.revokedAt.getTime() > REFRESH_REPLAY_WINDOW_MS) {
      throw createHttpError(401, 'Refresh session is invalid')
    }

    nextExpiresAt = successor.expiresAt
  }

  if (!record.user.isActive) {
    throw createHttpError(403, 'Your account is inactive. Contact support to continue')
  }

  if (!record.revokedAt) {
    try {
      await prisma.$transaction([
        prisma.refreshToken.update({ where: { id: record.id }, data: { revokedAt: new Date() } }),
        prisma.refreshToken.create({
          data: { userId: record.userId, tokenHash: nextTokenHash, expiresAt: nextExpiresAt },
        }),
      ])
    } catch (error) {
      // Lost a race against the same token: its replacement exists already, so hand that out.
      const successor = await findSuccessor(nextTokenHash)
      if (!successor) {
        throw error
      }
      if (successor.revokedAt) {
        throw createHttpError(401, 'Refresh session is invalid')
      }
      nextExpiresAt = successor.expiresAt
    }
  }

  return {
    ...buildSessionResponse(record.user, signAccessToken(record.user), nextExpiresAt.toISOString()),
    refreshToken: nextRefreshToken,
  }
}

export {
  changePassword,
  buildRefreshCookieOptions,
  getAuthenticatedUser,
  getRefreshTokenFromRequest,
  login,
  logout,
  refreshSession,
  registerCustomer,
  releasePhoneOfUnfinishedSignUp,
  registerShopOwner,
}
