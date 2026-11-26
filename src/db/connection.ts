import mongoose from 'mongoose'
import { env } from '../config/env.js'
import { logger } from '../lib/logger.js'

mongoose.set('strictQuery', true)

export async function connectDb(uri: string = env.MONGO_URI) {
  if (mongoose.connection.readyState === 1) return mongoose.connection
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10_000, autoIndex: true })
  logger.info({ db: mongoose.connection.name }, 'MongoDB connected')
  return mongoose.connection
}

export async function disconnectDb() {
  await mongoose.disconnect()
}

/** True when the connected server is a replica-set member (needed for transactions). */
export async function isReplicaSet() {
  const db = mongoose.connection.db
  if (!db) return false
  const hello = await db.admin().command({ hello: 1 })
  return Boolean(hello.setName)
}

/** Round-trip ping (readiness probe): latency in ms, or an error message. Never throws. */
export async function pingDb(timeoutMs = 2000): Promise<{ ok: true; ms: number } | { ok: false; error: string }> {
  const db = mongoose.connection.db
  if (!db || mongoose.connection.readyState !== 1) return { ok: false, error: `not connected (${dbState()})` }
  const t0 = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([db.admin().ping(), new Promise((_, rej) => (timer = setTimeout(() => rej(new Error('ping timeout')), timeoutMs)))])
    return { ok: true, ms: Date.now() - t0 }
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  } finally {
    clearTimeout(timer)
  }
}

export const dbState = () => (['disconnected', 'connected', 'connecting', 'disconnecting'][mongoose.connection.readyState] ?? 'unknown')
