import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cachedLookup } from '../../src/utils/dnsCache'

type Reply = (error: Error | null, address: string, family?: number) => void

describe('name lookups', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const setup = (delays: Array<number | Error>) => {
    let calls = 0
    const lookup = cachedLookup(((_host: string, _options: unknown, reply: Reply) => {
      const next = delays[calls++] ?? 0
      const n = calls
      if (next instanceof Error) setTimeout(() => reply(next, ''), 1)
      else setTimeout(() => reply(null, `10.0.0.${n}`, 4), next)
    }) as never)
    const ask = (host = 'db.example') => new Promise((resolve, reject) => lookup(host, {}, (error, address) => (error ? reject(error) : resolve(address))))
    return { ask, calls: () => calls }
  }

  it('asks again after a second when the first question is lost', async () => {
    const { ask, calls } = setup([5_000, 10])
    const answer = ask()
    await vi.advanceTimersByTimeAsync(1_020)
    expect(await answer).toBe('10.0.0.2')
    expect(calls()).toBe(2)
  })

  it('reuses a known address, renews an old one in the background, and survives a failed renewal', async () => {
    const { ask, calls } = setup([10, 5_000, 5_000, new Error('EAI_AGAIN')])
    const first = ask()
    const together = ask()
    await vi.advanceTimersByTimeAsync(20)
    expect(await first).toBe('10.0.0.1')
    expect(await together).toBe('10.0.0.1')
    expect(calls()).toBe(1)

    await vi.advanceTimersByTimeAsync(61_000)
    const old = ask()
    await vi.advanceTimersByTimeAsync(1)
    expect(await old).toBe('10.0.0.1')
    await vi.advanceTimersByTimeAsync(6_000)
    await vi.advanceTimersByTimeAsync(61_000)
    const again = ask()
    await vi.advanceTimersByTimeAsync(2)
    expect(await again).toMatch(/^10\.0\.0\./)
  })

  it('passes the error on when there is no known address', async () => {
    const { ask } = setup([new Error('ENOTFOUND')])
    const answer = expect(ask()).rejects.toThrow('ENOTFOUND')
    await vi.advanceTimersByTimeAsync(5)
    await answer
  })

  it('does not touch plain addresses', async () => {
    const { ask, calls } = setup([0, 0])
    for (let i = 0; i < 2; i++) {
      const answer = ask('127.0.0.1')
      await vi.advanceTimersByTimeAsync(1)
      await answer
    }
    expect(calls()).toBe(2)
  })
})
