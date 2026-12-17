import crypto from 'crypto'

function createRefreshTokenValue(): string {
  return crypto.randomBytes(48).toString('hex')
}

/**
 * The token that replaces `value` when it is rotated. Derived rather than random so that a client
 * whose reply got lost can ask again and be given the same one (see `refreshSession`). Useless
 * without the server's secret.
 */
function createSuccessorTokenValue(value: string, secret: string): string {
  return crypto.createHmac('sha384', secret).update(`refresh-successor:${value}`).digest('hex')
}

function hashToken(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export { createRefreshTokenValue, createSuccessorTokenValue, hashToken }
