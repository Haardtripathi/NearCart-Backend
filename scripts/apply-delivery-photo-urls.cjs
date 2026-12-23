require('dotenv/config')

const { createClient } = require('@libsql/client')

const columnName = 'deliveryProofPhotoUrls'
const applyConfirmation = process.env.APPLY_DELIVERY_PHOTO_URLS_MIGRATION === 'apply'

function isSupportedDatabaseUrl(value) {
  return typeof value === 'string' && (/^file:/i.test(value) || /^libsql:\/\//i.test(value) || /^https:\/\//i.test(value))
}

async function main() {
  const url = process.env.DATABASE_URL
  if (!isSupportedDatabaseUrl(url)) {
    throw new Error('Set DATABASE_URL to a local file: database or the configured libSQL database.')
  }

  const isLocalFile = /^file:/i.test(url)
  if (!applyConfirmation && (!isLocalFile || process.env.NODE_ENV !== 'test')) {
    throw new Error(
      'Refusing to alter the database. Use NODE_ENV=test with a disposable file: URL, or set ' +
        'APPLY_DELIVERY_PHOTO_URLS_MIGRATION=apply for an intentional deployment migration.',
    )
  }

  const client = createClient({
    url,
    ...(process.env.DATABASE_AUTH_TOKEN ? { authToken: process.env.DATABASE_AUTH_TOKEN } : {}),
  })

  try {
    const tables = await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'Order'")
    if (tables.rows.length === 0) {
      throw new Error('The database does not contain NearCart tables; refusing to apply this schema update.')
    }

    const table = await client.execute('PRAGMA table_info("Order")')
    const hasColumn = table.rows.some((row) => row.name === columnName)

    if (hasColumn) {
      console.log(`"Order"."${columnName}" is already present.`)
      return
    }

    try {
      await client.execute(`ALTER TABLE "Order" ADD COLUMN "${columnName}" JSONB`)
      console.log(`Added nullable "Order"."${columnName}".`)
    } catch (error) {
      // Two deployment workers may check the schema together. Treat the loser as an idempotent
      // success only when the column can now be observed; preserve all other database errors.
      const updatedTable = await client.execute('PRAGMA table_info("Order")')
      if (updatedTable.rows.some((row) => row.name === columnName)) {
        console.log(`"Order"."${columnName}" was added by another migration process.`)
        return
      }
      throw error
    }
  } finally {
    await client.close()
  }
}

main().catch((error) => {
  console.error(`Delivery photo schema update failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
