import type { ErrorRequestHandler } from 'express'
import { ZodError } from 'zod'

import type { HttpError } from '../types/http'
import { buildMeta } from '../utils/response'

/**
 * One readable sentence for a failed validation: the first problem, in the schema's own words when
 * it has any ("City is required"), else naming the field — never just "Invalid request payload",
 * which is what people saw on screen.
 */
function describeValidationError(error: ZodError): string {
  const issue = error.issues[0]
  if (!issue) return 'Please check the details and try again.'
  if (!/^(invalid|too (big|small)|expected|unrecognized|required|string must|number must|array must)/i.test(issue.message)) {
    return issue.message
  }
  const field = issue.path.filter((part) => typeof part === 'string').pop()
  if (!field) return 'Please check the details and try again.'
  const label = String(field).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
  return `Please check the ${label}.`
}

/**
 * The database refused a duplicate that passed the service's own check — the same form sent twice
 * at once (a double tap on Sign up). Not a server fault, so not a 500. Matched on the text as well
 * as the code: the libSQL adapter sometimes passes SQLite's error through untranslated.
 */
function describeDuplicate(error: unknown): string | null {
  const { code, message = '', meta } = (error ?? {}) as { code?: unknown; message?: string; meta?: unknown }
  if (code !== 'P2002' && !/unique constraint failed/i.test(message)) return null
  const where = `${message} ${JSON.stringify(meta ?? null)}`
  if (/email/i.test(where)) return 'An account with this email already exists'
  if (/phone/i.test(where)) return 'An account with this phone number already exists'
  return 'This was already saved. Refresh to see it.'
}

const errorHandler: ErrorRequestHandler = (error, request, response, _next) => {
  if (error instanceof ZodError) {
    response.status(400).json({
      success: false,
      message: describeValidationError(error),
      issues: error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
      meta: buildMeta(),
    })
    return
  }

  const duplicate = describeDuplicate(error)
  if (duplicate && typeof (error as HttpError).status !== 'number') {
    console.warn(`[NearKart] Duplicate refused on ${request.method} ${request.originalUrl}`)
    response.status(409).json({ success: false, message: duplicate, meta: buildMeta() })
    return
  }

  const httpError = error as HttpError
  // `status` is only ever set by createHttpError()/cors.ts — i.e. an error a route/service
  // deliberately raised with a message that's safe to show a client. Anything else (a raw
  // Prisma/driver/library exception, a bug) is "unknown" and must not have its raw .message
  // echoed back to the client — that can leak internal details (DB error text and hostname,
  // etc.). Not gated on NODE_ENV: the live server runs as `development` (plain-HTTP cookies), so
  // a gate leaked the Turso hostname to customers. The full error is in the server log.
  const isKnownHttpError = typeof httpError.status === 'number'
  const statusCode =
    httpError.status ||
    (response.statusCode >= 400 ? response.statusCode : 500)

  if (statusCode >= 500) {
    // Always log server errors server-side. This used to be gated on `nodeEnv !== 'production'`,
    // which meant production 500s left no server-side trace at all — the raw error message sent
    // to the client was the only record of what happened.
    console.error(`[NearKart] Unhandled error on ${request.method} ${request.originalUrl}`, error)
  }

  const clientMessage =
    isKnownHttpError || statusCode < 500
      ? httpError.message || 'Internal Server Error'
      : 'Something went wrong on our side. Please try again.'

  response.status(statusCode).json({
    success: false,
    message: clientMessage,
    ...(httpError.details ? { details: httpError.details } : {}),
    meta: buildMeta(),
  })
}

export default errorHandler
