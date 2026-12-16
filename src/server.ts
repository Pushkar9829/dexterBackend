import { createApp } from './app.js'
import { env } from './config/env.js'
import { connectDb, disconnectDb, isReplicaSet } from './db/connection.js'
import { startJobs, stopJobs } from './jobs/index.js'
import { logger } from './lib/logger.js'
import { ensureDefaultsOnStartup } from './seed/ensureDefaults.js'
import { ensureAccessModelOnStartup } from './modules/access/store.js'
import { enforceSingleSuperAdminOnStartup } from './modules/access/superAdmin.js'
import { provisionMissingErpIds } from './modules/franchises/service.js'
import { backfillDossiersFromApplications } from './modules/onboarding/service.js'

async function main() {
  await connectDb()
  if (!(await isReplicaSet())) logger.warn('MongoDB is not a replica set — transactions will fail. Start mongod with --replSet (see README).')
  // default records older databases may lack (insert-only, idempotent; see seed/ensureDefaults.ts)
  await ensureDefaultsOnStartup()
  // RBAC phases 1-2: one protected Super Admin (extras flagged, never changed) + access model built from the legacy
  // rights, insert-only (legacy collections are only read)
  await enforceSingleSuperAdminOnStartup()
  await ensureAccessModelOnStartup()
  await provisionMissingErpIds() // Sumit 146 Dexter ERP User ID for franchises created before it existed
  await backfillDossiersFromApplications() // empty dossier keys of already-approved franchises from their application (once each)
  const app = createApp()
  const server = app.listen(env.PORT, () => logger.info({ port: env.PORT, prefix: env.API_PREFIX }, 'Dexter ERP API listening'))
  startJobs()

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down')
    await stopJobs()
    server.close(async () => {
      await disconnectDb()
      process.exit(0)
    })
    setTimeout(() => process.exit(1), 10_000).unref()
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

main().catch((err) => {
  logger.fatal({ err }, 'failed to start')
  process.exit(1)
})
