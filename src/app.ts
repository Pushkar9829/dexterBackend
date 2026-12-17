import { ifscRouter } from './modules/finance/accountMap.js'
import express, { Router } from 'express'
import cors from 'cors'
import helmet from 'helmet'
import { pinoHttp } from 'pino-http'
import { corsOrigins, env } from './config/env.js'
import { dbState, pingDb } from './db/connection.js'
import { logger } from './lib/logger.js'
import { auditMutations } from './middleware/audit.js'
import { liveMutations, liveRouter } from './modules/live/index.js'
import { stripMutationIds } from './middleware/stripIds.js'
import { authenticate } from './middleware/auth.js'
import { requestContext } from './middleware/context.js'
import { errorHandler, notFoundHandler } from './middleware/error.js'
import { metricsHandler, requestMetrics } from './middleware/metrics.js'
import { bankWebhookRouter } from './modules/payout/monthly/webhook.js'
import { blockFranchisee } from './middleware/rbac.js'
import { auditRouter } from './modules/audit/routes.js'
import { authRouter } from './modules/auth/routes.js'
import { categoriesRouter } from './modules/categories/routes.js'
import { mastersRouter } from './modules/masters/routes.js'
import { employeesRouter } from './modules/employees/routes.js'
import { filesRouter } from './modules/files/routes.js'
import { franchisesRouter } from './modules/franchises/routes.js'
import { netregRouter } from './modules/netreg/routes.js'
import { apnaAppRouter } from './modules/apnaapp/routes.js'
import { myDevicesRouter } from './modules/devices/push.js'
import { myRouter } from './modules/me/routes.js'
import { myPvcRouter } from './modules/legal/pvcRoutes.js'
import { rbacRouter } from './modules/rbac/routes.js'
import { accessRouter } from './modules/access/routes.js'
import { securityRouter } from './modules/security/routes.js'
import { settingsRouter } from './modules/settings/routes.js'
import { sitesRouter } from './modules/sites/routes.js'
import { fundingChangeRouter } from './modules/sites/fundingChange.js'
import { supportRouter } from './modules/support/routes.js'
import { exitsRouter, transfersRouter } from './modules/transfers/routes.js'
import { usersRouter } from './modules/users/routes.js'
import { notificationsRouter, workflowRouter } from './modules/workflow/routes.js'
import { setupConfigRouter } from './modules/setupcfg/routes.js'
import { opsDashRouter } from './modules/opsdash/routes.js'
import { siteMetaRouter } from './modules/sitemeta/routes.js'
import * as opsA from './modules/phases/operations.js'
import * as opsB from './modules/phases/operations2.js'
import * as business from './modules/phases/business.js'
import * as finance from './modules/phases/finance.js'

export const API_VERSION = '0.1.0'

export function createApp() {
  const app = express()
  app.disable('x-powered-by')
  app.set('trust proxy', env.TRUST_PROXY ? 1 : false)
  app.use(requestContext)
  app.use(requestMetrics)
  app.use(pinoHttp({ logger, genReqId: (req) => (req as any).id, autoLogging: { ignore: (req) => /\/health(\/ready)?$|^\/metrics$/.test(req.url?.split('?')[0] ?? '') } }))
  app.use(helmet())
  app.get('/metrics', metricsHandler) // Prometheus scrape (METRICS_TOKEN); not under the API prefix, no CORS
  app.use(cors({ origin: corsOrigins, credentials: true, exposedHeaders: ['X-Request-Id', 'RateLimit', 'RateLimit-Policy'] }))
  // signed webhooks are verified over the exact raw bytes → raw parser before the JSON parser
  app.use(`${env.API_PREFIX}/webhooks`, express.raw({ type: () => true, limit: '2mb' }))
  app.use(express.json({ limit: '1mb' }))
  app.use(auditMutations)
  app.use(liveMutations(env.API_PREFIX))
  app.use(stripMutationIds)

  const api = Router()
  api.get('/health', (_req, res) => {
    const db = dbState()
    res.status(db === 'connected' ? 200 : 503).json({ status: db === 'connected' ? 'ok' : 'degraded', db, version: API_VERSION, time: new Date().toISOString(), uptimeSeconds: Math.round(process.uptime()) })
  })
  /** Readiness: a real DB round-trip (load balancers / orchestrators route traffic only when this is 200). */
  api.get('/health/ready', async (_req, res) => {
    const ping = await pingDb()
    res.status(ping.ok ? 200 : 503).json({ status: ping.ok ? 'ready' : 'not-ready', db: ping.ok ? { ok: true, pingMs: ping.ms } : { ok: false, error: ping.error }, version: API_VERSION, time: new Date().toISOString() })
  })
  api.use('/webhooks', bankWebhookRouter) // HMAC-signed, no user session
  api.use('/auth', authRouter)
  api.use('/netreg', netregRouter) // network registrations: public activation-link routes, the rest authenticate + staff-only inside

  // everything below requires a live session
  api.use(authenticate)
  api.use('/live', blockFranchisee, liveRouter()) // real-time change feed (SSE) for the staff web panel
  api.use('/rbac', rbacRouter) // /rbac/me open to all roles; reads security-admin, writes Super Admin / Manage permissions
  api.use('/access', accessRouter) // unified permission catalogue + engine + Super Admin administration (RBAC phases 1-3)
  api.use('/categories', categoriesRouter)
  api.use('/masters', mastersRouter) // dynamic dropdown masters: read by every signed-in user; writes need system.categories
  api.use('/ifsc', ifscRouter()) // IFSC → bank / branch (UAT 07.12 §6)
  api.use('/files', filesRouter)
  api.use('/notifications', notificationsRouter)
  api.use('/my/devices', myDevicesRouter) // any signed-in user (before the franchise-only /my router)
  api.use('/my/pvc', myPvcRouter) // "My PVC": every signed-in user's own PVC (staff and franchisees), before the franchise-only /my router
  api.use('/my', myRouter)
  api.use('/support', supportRouter) // support tickets: any signed-in user (own tickets); desk = Super Admin / Admin / Sub-Admin

  // staff-only (Franchise users use the mobile app / self-service routes — routeBlock)
  api.use('/security', blockFranchisee, securityRouter)
  api.use('/audit', blockFranchisee, auditRouter)
  api.use('/users', blockFranchisee, usersRouter)
  api.use('/employees', blockFranchisee, employeesRouter)
  api.use('/franchises', blockFranchisee, franchisesRouter)
  api.use('/apna-app', blockFranchisee, apnaAppRouter) // Franchise View / Create / Edit / Delete
  api.use('/settings', blockFranchisee, settingsRouter) // company settings: GET any staff, PUT Super Admin / Admin
  api.use('/sites', blockFranchisee, sitesRouter)
  api.use('/site-funding-changes', blockFranchisee, fundingChangeRouter) // Site Master funding-model change control (maker-checker, effective date)
  api.use('/transfers', blockFranchisee, transfersRouter)
  api.use('/exits', blockFranchisee, exitsRouter)
  api.use('/workflow', blockFranchisee, workflowRouter)
  api.use('/setup-config', blockFranchisee, setupConfigRouter) // Setup SLA rules / escalation contacts / org units / schedules: GET staff, writes Super Admin / Admin

  api.use('/ops-dash', blockFranchisee, opsDashRouter) // Complaints › Operations dashboard work items: GET Complaints View, writes Complaints Edit
  api.use('/site-meta', blockFranchisee, siteMetaRouter) // Master Data custom fields / column prefs / reminders / per-user drafts

  // Phase 2-4 modules (each mounts its own routers with its own guards)
  opsA.mount(api)
  opsB.mount(api)
  business.mount(api)
  finance.mount(api)

  app.use(env.API_PREFIX, api)
  app.use(notFoundHandler)
  app.use(errorHandler)
  return app
}
