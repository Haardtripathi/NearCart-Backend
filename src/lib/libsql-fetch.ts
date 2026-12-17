import { fetch as libsqlFetch, Request as LibsqlRequest } from '@libsql/isomorphic-fetch'

type Fetch = (request: Request) => Promise<Response>

const DROPPED_CONNECTION = /socket hang up|ECONNRESET|EPIPE|other side closed/i

/** True for a one-off request (no open transaction) made of nothing but SELECTs. */
function isReadOnlyPipeline(body: string): boolean {
  try {
    const { baton, requests } = JSON.parse(body) as {
      baton?: unknown
      requests?: Array<{ type: string; stmt?: { sql?: unknown } }>
    }
    return (
      !baton &&
      Array.isArray(requests) &&
      requests.some((entry) => entry.type === 'execute') &&
      requests.every(
        (entry) =>
          entry.type === 'close' ||
          (entry.type === 'execute' && typeof entry.stmt?.sql === 'string' && /^\s*SELECT\b/i.test(entry.stmt.sql)),
      )
    )
  } catch {
    return false
  }
}

/**
 * Turso now and then closes an idle keep-alive connection just as we reuse it, which failed an
 * innocent request with "socket hang up" (a 500 on GET /auth/me logged a customer out). Reads are
 * sent once more on a new connection. Writes never are: the first attempt may have been applied.
 */
export function createLibsqlFetch(send: Fetch = libsqlFetch as unknown as Fetch): Fetch {
  return async (request) => {
    if (!request.headers.get('content-type')?.includes('json')) {
      return send(request)
    }

    // Read once and rebuilt per attempt: a Request body can only be sent a single time.
    const body = await request.text()
    const attempt = () =>
      send(new LibsqlRequest(request.url, { method: request.method, headers: request.headers, body }) as Request)

    try {
      return await attempt()
    } catch (error) {
      const reason = error instanceof Error ? `${error.message} ${String(error.cause ?? '')}` : String(error)
      if (!DROPPED_CONNECTION.test(reason) || !isReadOnlyPipeline(body)) {
        throw error
      }
      return attempt()
    }
  }
}
