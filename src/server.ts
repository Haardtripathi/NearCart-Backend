import 'dotenv/config'

import app from './app'
import env from './config/env'
import prisma from './lib/prisma'
import { installDnsCache } from './utils/dnsCache'
import { ensureBootstrapAdmin } from './services/bootstrap.service'
import { registerInventorySyncRetrySweep } from './jobs/inventory-sync-retry-sweep'
import { registerIssuePhotoCleanup } from './jobs/issue-photo-cleanup'
import { registerShopOpenReminder } from './jobs/shop-open-reminder'
import { registerAreaRequests } from './jobs/area-requests'
import { registerStockAlerts } from './jobs/stock-alerts'

async function startServer(): Promise<void> {
  installDnsCache()

  try {
    await ensureBootstrapAdmin()
  } catch (error) {
    // Don't let a transient DB/network hiccup during admin bootstrap take down the whole
    // process — the HTTP server (health checks, and any DB-independent routes) should still
    // come up. ensureBootstrapAdmin() is safe to retry on a later restart.
    console.error(
      '[NearKart] Admin bootstrap failed (continuing to start the server anyway):',
      error,
    )
  }

  try {
    const server = app.listen(env.port, () => {
      console.log(`${env.appName} listening on port ${env.port}`)
      registerInventorySyncRetrySweep()
      registerIssuePhotoCleanup()
      registerShopOpenReminder()
      registerStockAlerts()
      registerAreaRequests()
    })

    // The phone apps keep a connection open and send on it every 10 to 15 seconds. Node closes an idle
    // one after 5 seconds, sometimes just as a request arrives: a driver's photo then failed with "Can't
    // reach NearCart". The header limit has to be a little longer than the idle limit.
    server.keepAliveTimeout = 75_000
    server.headersTimeout = 80_000

    const shutdown = (signal: NodeJS.Signals): void => {
      console.log(`[NearKart] ${signal} received. Closing HTTP server.`)

      server.close((error) => {
        void prisma
          .$disconnect()
          .catch((disconnectError) => {
            console.error(
              '[NearKart] Error while disconnecting Prisma during shutdown',
              disconnectError,
            )
          })
          .finally(() => {
            if (error) {
              console.error('[NearKart] Error while closing HTTP server', error)
              process.exit(1)
            }

            process.exit(0)
          })
      })
    }

    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  } catch (error) {
    console.error('Failed to start NearKart backend', error)
    process.exit(1)
  }
}

void startServer()
