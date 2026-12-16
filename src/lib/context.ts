import { AsyncLocalStorage } from 'node:async_hooks'
import type { Role } from '../config/constants.js'

export type Actor = { userId: string; name: string; role: Role | 'System'; employeeId?: string; franchiseId?: string; ownFranchiseOnly?: boolean }
export type RequestContext = {
  requestId: string
  ip?: string
  userAgent?: string
  deviceId?: string
  actor?: Actor
  auditWritten?: boolean
}

const als = new AsyncLocalStorage<RequestContext>()

export const runWithContext = <T>(ctx: RequestContext, fn: () => T) => als.run(ctx, fn)
export const getContext = (): RequestContext | undefined => als.getStore()
export const SYSTEM_ACTOR: Actor = { userId: 'SYSTEM', name: 'System', role: 'System' }
export const currentActor = (): Actor => als.getStore()?.actor ?? SYSTEM_ACTOR
