import { schedule } from 'node-cron'

import { tellWaitingAreas } from '../services/area-requests.service'

let isRunning = false

/** Tells customers that a shop delivers to them now. One small query when nobody waits. */
export function registerAreaRequests(): void {
  schedule('5-59/10 * * * *', () => {
    if (isRunning) return
    isRunning = true
    tellWaitingAreas()
      .then((sent) => {
        if (sent > 0) console.log(`[area-requests] Told ${sent} customer(s) that a shop delivers to them.`)
      })
      .catch((error) => console.warn('[area-requests] Unexpected error', error))
      .finally(() => {
        isRunning = false
      })
  })

  console.log('[area-requests] Registered (every 10 minutes).')
}
