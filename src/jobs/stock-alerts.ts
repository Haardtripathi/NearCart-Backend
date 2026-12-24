import { schedule } from 'node-cron'

import { sendStockAlerts } from '../services/stock-alerts.service'

let isRunning = false

/** Tells customers that a sold-out item they wait for is back. One small query when nobody waits. */
export function registerStockAlerts(): void {
  schedule('*/10 * * * *', () => {
    if (isRunning) return
    isRunning = true
    sendStockAlerts()
      .then((sent) => {
        if (sent > 0) console.log(`[stock-alerts] Told ${sent} customer(s) that an item is back.`)
      })
      .catch((error) => console.warn('[stock-alerts] Unexpected error', error))
      .finally(() => {
        isRunning = false
      })
  })

  console.log('[stock-alerts] Registered (every 10 minutes).')
}
