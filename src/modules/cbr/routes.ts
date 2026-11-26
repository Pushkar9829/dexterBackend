import { Router } from 'express'
import { blockFranchisee } from '../../middleware/rbac.js'
import { makeDailyRouter } from './daily.js'
import { makeCashSelfRouter, makeCashStaffRouter } from './routesFactory.js'
import { cbrEngine } from './service.js'

/** /cbr — CBR Master register (staff) + daily denomination-wise CBR. */
export const cbrRouter = Router()
cbrRouter.use('/daily', blockFranchisee, makeDailyRouter())
cbrRouter.use(makeCashStaffRouter(cbrEngine))

/** /my/cbr — franchise self-service. */
export const cbrSelfRouter = Router()
cbrSelfRouter.use('/daily', makeDailyRouter())
cbrSelfRouter.use(makeCashSelfRouter(cbrEngine))
