import { PrismaLibSql } from '@prisma/adapter-libsql'
import { PrismaClient } from '@prisma/client'

import env from '../config/env'
import { createLibsqlFetch } from './libsql-fetch'

const globalForPrisma = globalThis as typeof globalThis & {
  __nearkartPrisma?: PrismaClient
}

function createPrismaClient(): PrismaClient {
  const adapter = new PrismaLibSql({
    url: env.databaseUrl,
    // Only meaningful for a remote libSQL/Turso URL; harmless/unused for a local `file:` URL.
    ...(env.databaseAuthToken ? { authToken: env.databaseAuthToken } : {}),
    fetch: createLibsqlFetch(),
  })

  return new PrismaClient({
    adapter,
    // The 5 s default is too short for a slow moment on the server's network.
    transactionOptions: { maxWait: 10_000, timeout: 20_000 },
    log: env.nodeEnv === 'development' ? ['warn', 'error'] : ['error'],
  })
}

const prisma =
  globalForPrisma.__nearkartPrisma ||
  createPrismaClient()

if (env.nodeEnv !== 'production') {
  globalForPrisma.__nearkartPrisma = prisma
}

export default prisma
