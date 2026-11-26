import { Router } from 'express'
import { makeCashSelfRouter, makeCashStaffRouter } from '../cbr/routesFactory.js'
import { clEngine } from './service.js'

/** /cash-loading — Cash Loading Master register (staff). */
export const cashLoadingRouter = Router()
cashLoadingRouter.use(makeCashStaffRouter(clEngine))

/** /my/cash-loading — franchise self-service. */
export const cashLoadingSelfRouter = Router()
cashLoadingSelfRouter.use(makeCashSelfRouter(clEngine))
