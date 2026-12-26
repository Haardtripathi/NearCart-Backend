import dns, { type LookupAddress, type LookupOptions } from 'node:dns'
import { isIP } from 'node:net'

type Callback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void
type Lookup = (hostname: string, options: LookupOptions, callback: Callback) => void
type Answer = { address: string | LookupAddress[]; family?: number }

const FRESH_MS = 60_000
const USABLE_MS = 60 * 60_000
const ASK_AGAIN_MS = 1_000

/**
 * About 1 in 25 name lookups on the live server gets no answer and is only repeated by the system
 * after 5 seconds. That is as long as a database transaction may take, so orders and logins failed
 * with a 500. Known addresses are reused (and renewed in the background), and a question without
 * an answer is asked again after one second.
 */
export function cachedLookup(lookup: Lookup, now: () => number = Date.now) {
  const known = new Map<string, Answer & { at: number }>()
  const asking = new Map<string, Promise<Answer>>()

  const ask = (key: string, hostname: string, options: LookupOptions): Promise<Answer> => {
    const running = asking.get(key)
    if (running) return running

    const question = new Promise<Answer>((resolve, reject) => {
      let open = 1
      const once = () =>
        lookup(hostname, options, (error, address, family) => {
          open -= 1
          if (!error) {
            clearTimeout(again)
            known.set(key, { address, family, at: now() })
            resolve({ address, family })
          } else if (open === 0) {
            clearTimeout(again)
            reject(error)
          }
        })
      const again = setTimeout(() => {
        open += 1
        once()
      }, ASK_AGAIN_MS)
      once()
    }).finally(() => asking.delete(key))
    asking.set(key, question)
    return question
  }

  return (hostname: string, given: LookupOptions | number | Callback | undefined, done?: Callback): void => {
    const callback = (typeof given === 'function' ? given : done)!
    const options: LookupOptions = typeof given === 'number' ? { family: given } : typeof given === 'object' && given ? given : {}
    if (!hostname || hostname === 'localhost' || isIP(hostname)) return lookup(hostname, options, callback)

    const key = JSON.stringify([hostname, options.family, options.all, options.hints, options.order, options.verbatim])
    const answer = known.get(key)
    const age = answer ? now() - answer.at : Infinity
    if (age >= FRESH_MS) {
      const question = ask(key, hostname, options)
      if (age >= USABLE_MS) {
        question.then(
          ({ address, family }) => callback(null, address, family),
          (error: NodeJS.ErrnoException) => callback(error, options.all ? [] : ''),
        )
        return
      }
      question.catch(() => undefined)
    }
    // Node expects the answer later, never during the call.
    process.nextTick(callback, null, answer!.address, answer!.family)
  }
}

/** Every outgoing connection of this process goes through the cache from here on. */
export function installDnsCache(): void {
  dns.lookup = Object.assign(cachedLookup(dns.lookup.bind(dns) as unknown as Lookup), { __promisify__: dns.promises.lookup }) as unknown as typeof dns.lookup
}
