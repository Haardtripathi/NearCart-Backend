import type { Request, RequestHandler } from 'express'
import rateLimit, { ipKeyGenerator, type Options } from 'express-rate-limit'
import { RedisStore } from 'rate-limit-redis'

import { getRedisClient } from '../config/redis'

type PartialOptions = Partial<Options>

/**
 * Builds an express-rate-limit middleware. Uses a Redis-backed store when
 * REDIS_URL is configured (shared across instances in production);
 * otherwise falls back to express-rate-limit's built-in in-memory store so
 * limiting still works for a single-instance/local dev setup without Redis
 * running.
 *
 * Known limitation (shared with the sibling Inventory app's own reference
 * rate limiter): if REDIS_URL is configured but Redis becomes unreachable
 * after startup, requests to these routes will error until Redis recovers.
 * There is no per-request fail-open fallback — acceptable for now since the
 * failure mode is "Redis is down", which is already an ops-visible incident.
 *
 * `name` must be unique per limiter instance — it becomes the Redis key
 * prefix. Previously this was derived from `windowMs`, which every limiter
 * below set to the same 15-minute value; that made every limiter share one
 * Redis counter per IP (e.g. browsing the public catalog would burn down a
 * user's login-attempt budget). Each call site now passes its own name so
 * counters stay independent.
 */
function buildRateLimiter(name: string, options: PartialOptions): RequestHandler {
  const redis = getRedisClient()

  return rateLimit({
    standardHeaders: true,
    legacyHeaders: false,
    ...options,
    ...(redis
      ? {
          store: new RedisStore({
            prefix: `rl:${name}:`,
            sendCommand: (...args: string[]) =>
              redis.call(args[0] as string, ...args.slice(1)) as Promise<
                number | number[]
              >,
          }),
        }
      : {}),
  })
}

const networkAndEmail = (request: Request) =>
  `${ipKeyGenerator(request.ip ?? '')}|${String(request.body?.email ?? '').trim().toLowerCase().slice(0, 200)}`

/**
 * Register, login and deleting an account. Many phones share one internet address (mobile networks,
 * an office Wi-Fi) and must not use up each other's tries, so the tight limit counts per network AND
 * address; the wide one stops somebody trying many addresses.
 */
const authRateLimiter = [
  buildRateLimiter('auth-network', {
    windowMs: 15 * 60 * 1000,
    max: 300,
    message: {
      success: false,
      message: 'Too many attempts from this network. Please try again in a few minutes.',
    },
  }),
  buildRateLimiter('auth', {
    windowMs: 15 * 60 * 1000,
    max: 20,
    keyGenerator: (request) => request.auth?.userId ?? networkAndEmail(request),
    message: {
      success: false,
      message: 'Too many attempts. Please try again in a few minutes.',
    },
  }),
]

/** Checkout: 30 orders in 15 minutes per customer (signed in by then). */
const orderCreateRateLimiter = buildRateLimiter('order-create', {
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: (request) => request.auth!.userId,
  message: {
    success: false,
    message: 'Too many orders in a short time. Please wait a few minutes.',
  },
})

/** Sending and checking email codes, per customer. The codes have their own cooldown as well. */
const otpRateLimiter = buildRateLimiter('otp', {
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (request) => request.auth!.userId,
  message: {
    success: false,
    message: 'Too many verification code requests. Please try again later.',
  },
})

/** "Forgot password?", also counted per network and address. */
const passwordRateLimiter = buildRateLimiter('password', {
  windowMs: 15 * 60 * 1000,
  max: 15,
  keyGenerator: networkAndEmail,
  message: {
    success: false,
    message: 'Too many tries. Please wait a few minutes and try again.',
  },
})

/**
 * Limiter for the location/maps proxy: every call costs Google Maps quota.
 */
const locationRateLimiter = buildRateLimiter('public-api', {
  windowMs: 15 * 60 * 1000,
  max: 120,
  message: {
    success: false,
    message: 'Too many requests. Please try again later.',
  },
})

/**
 * Limiter for browsing shops and products. Customers on one mobile network or Wi-Fi often share a
 * single IP, and typing one search sends several requests, so this only stops scripted traffic.
 */
const publicApiRateLimiter = buildRateLimiter('public-browse', {
  windowMs: 15 * 60 * 1000,
  max: 900,
  message: {
    success: false,
    message: 'Too many requests. Please try again later.',
  },
})

const orderPhotoRateLimiter = buildRateLimiter('order-photos', {
  windowMs: 15 * 60 * 1000,
  max: 40,
  keyGenerator: (request) => request.auth!.userId,
  message: { success: false, message: 'Too many photos. Please try again later.' },
})

// Every photo costs money, every list is up to 30 searches.
const listPhotoRateLimiter = buildRateLimiter('list-photos', {
  windowMs: 24 * 60 * 60 * 1000,
  max: 15,
  keyGenerator: (request) => request.auth!.userId,
  message: { success: false, message: 'That was a lot of photos for one day. Type your list instead.' },
})

const shoppingListRateLimiter = buildRateLimiter('shopping-lists', {
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: (request) => request.auth!.userId,
  message: { success: false, message: 'Too many tries. Please wait a few minutes.' },
})

export {
  listPhotoRateLimiter,
  shoppingListRateLimiter,
  orderPhotoRateLimiter,
  authRateLimiter,
  locationRateLimiter,
  orderCreateRateLimiter,
  otpRateLimiter,
  passwordRateLimiter,
  publicApiRateLimiter,
}
