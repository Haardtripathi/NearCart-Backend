import { Request } from '@libsql/isomorphic-fetch'
import { describe, expect, it, vi } from 'vitest'

import { createLibsqlFetch } from '../../src/lib/libsql-fetch'

const pipeline = (requests: unknown[], baton?: string) =>
  new Request('http://db.test/v2/pipeline', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baton, requests }),
  }) as never

const select = { type: 'execute', stmt: { sql: 'SELECT 1' } }
const reply = { ok: true } as never

describe('createLibsqlFetch', () => {
  it('sends a dropped read once more, with the same body', async () => {
    const bodies: string[] = []
    const send = vi.fn(async (request: { text: () => Promise<string> }) => {
      bodies.push(await request.text())
      if (bodies.length === 1) throw new Error('request failed, reason: socket hang up')
      return reply
    })
    await expect(createLibsqlFetch(send as never)(pipeline([select, { type: 'close' }]))).resolves.toBe(reply)
    expect(bodies[0]).toBe(bodies[1])
    expect(bodies).toHaveLength(2)
  })

  it.each([
    ['a write', [{ type: 'execute', stmt: { sql: 'UPDATE "Order" SET status = ?' } }], undefined],
    ['a read mixed with a write', [select, { type: 'execute', stmt: { sql: 'INSERT INTO x VALUES (1)' } }], undefined],
    ['a batch', [{ type: 'batch', batch: {} }], undefined],
    ['a read inside an open transaction', [select], 'baton-1'],
  ])('never repeats %s', async (_label, requests, baton) => {
    const send = vi.fn().mockRejectedValue(new Error('socket hang up'))
    await expect(createLibsqlFetch(send)(pipeline(requests, baton))).rejects.toThrow('socket hang up')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('does not retry other failures', async () => {
    const send = vi.fn().mockRejectedValue(new Error('getaddrinfo EAI_AGAIN'))
    await expect(createLibsqlFetch(send)(pipeline([select]))).rejects.toThrow('EAI_AGAIN')
    expect(send).toHaveBeenCalledTimes(1)
  })
})
