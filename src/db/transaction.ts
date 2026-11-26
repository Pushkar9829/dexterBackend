import mongoose, { type ClientSession } from 'mongoose'
import { AsyncLocalStorage } from 'node:async_hooks'
import { logger } from '../lib/logger.js'

type TxState = { session: ClientSession; afterCommit: (() => Promise<unknown> | unknown)[] }
const txStore = new AsyncLocalStorage<TxState>()

/** The session of the transaction currently running in this async context (if any). */
export const currentSession = (): ClientSession | undefined => txStore.getStore()?.session

/**
 * Run `fn` inside a MongoDB transaction (replica set required). Retries on transient errors
 * (driver `withTransaction`). Nested calls join the outer transaction. Model calls inside should
 * pass `sess()` so they participate.
 */
export async function withTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
  const outer = txStore.getStore()
  if (outer) return fn(outer.session)
  const session = await mongoose.startSession()
  const state: TxState = { session, afterCommit: [] }
  try {
    let result: T | undefined
    await session.withTransaction(async () => {
      state.afterCommit = [] // a retried attempt starts clean
      result = await txStore.run(state, () => fn(session))
    })
    for (const cb of state.afterCommit) {
      try {
        await cb()
      } catch (err) {
        logger.error({ err }, 'after-commit hook failed')
      }
    }
    return result as T
  } finally {
    await session.endSession()
  }
}

/** `{ session }` option for the current transaction, or `{}` outside one. */
export const sess = (): { session?: ClientSession } => {
  const s = txStore.getStore()
  return s ? { session: s.session } : {}
}

/** Run side effects (emails, pushes) only once the surrounding transaction committed; immediately when not in one. */
export async function afterCommit(cb: () => Promise<unknown> | unknown) {
  const s = txStore.getStore()
  if (s) s.afterCommit.push(cb)
  else await cb()
}
