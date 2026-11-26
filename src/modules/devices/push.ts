// Push device-token registry: every signed-in user (staff or franchise, web or mobile app) registers the FCM / APNs
// token of the device it is using; pushes go to registered tokens, users without a token fall back to the
// `user:<userId>` topic (which the mobile app also subscribes to).
import { Router } from 'express'
import mongoose, { Schema } from 'mongoose'
import { z } from 'zod'
import { sess, withTransaction } from '../../db/transaction.js'
import { notFound } from '../../lib/errors.js'
import { validate } from '../../lib/validate.js'
import { audit } from '../audit/service.js'

export type PushTokenDoc = { token: string; userId: string; platform: 'Android' | 'iOS' | 'Web'; deviceId?: string; appVersion?: string; active: boolean; registeredAt: Date; lastSeenAt: Date }
const PushTokenSchema = new Schema<PushTokenDoc>(
  {
    token: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    platform: { type: String, enum: ['Android', 'iOS', 'Web'], required: true },
    deviceId: String,
    appVersion: String,
    active: { type: Boolean, default: true, index: true },
    registeredAt: Date,
    lastSeenAt: Date,
  },
  { versionKey: false },
)
export const PushToken = mongoose.model<PushTokenDoc>('PushToken', PushTokenSchema, 'push_tokens')

/** Tokens to send to for the given users; users without an active token are returned as `user:<id>` topics. */
export async function pushTargets(userIds: string[]): Promise<{ tokens: string[]; topics: string[] }> {
  const ids = [...new Set(userIds.filter(Boolean))]
  if (!ids.length) return { tokens: [], topics: [] }
  const rows = await PushToken.find({ userId: { $in: ids }, active: true }, { token: 1, userId: 1 }, sess()).lean()
  const withToken = new Set(rows.map((r) => r.userId))
  return { tokens: rows.map((r) => r.token), topics: ids.filter((id) => !withToken.has(id)).map((id) => `user:${id}`) }
}

const tokenZ = z.string().trim().min(20).max(4096)
/** /my/devices — open to every signed-in user (mounted before the franchise-only /my router). */
export const myDevicesRouter = Router()
myDevicesRouter.get('/push-tokens', async (req, res) => {
  const items = await PushToken.find({ userId: req.auth!.userId, active: true }, { _id: 0, token: 1, platform: 1, deviceId: 1, appVersion: 1, registeredAt: 1, lastSeenAt: 1 }).sort({ lastSeenAt: -1 }).lean()
  res.json({ items: items.map((t) => ({ ...t, token: `…${t.token.slice(-12)}` })) })
})
myDevicesRouter.post('/push-token', validate({ body: z.object({ token: tokenZ, platform: z.enum(['Android', 'iOS', 'Web']), deviceId: z.string().trim().max(120).optional(), appVersion: z.string().trim().max(40).optional() }) }), async (req, res) => {
  const b = req.valid.body
  const userId = req.auth!.userId
  const out = await withTransaction(async () => {
    const prev = await PushToken.findOne({ token: b.token }, null, sess()).lean()
    const now = new Date()
    // a token belongs to one device → re-registering it under another user moves it (the device changed hands)
    await PushToken.updateOne({ token: b.token }, { $set: { userId, platform: b.platform, deviceId: b.deviceId ?? req.header('x-device-id') ?? undefined, appVersion: b.appVersion, active: true, lastSeenAt: now }, $setOnInsert: { registeredAt: now } }, { upsert: true, ...sess() })
    const created = !prev || prev.userId !== userId || !prev.active
    if (created) await audit({ category: 'security', entity: 'PushToken', ref: `${userId}/…${b.token.slice(-12)}`, action: prev && prev.userId !== userId ? 'Push token moved to this user' : 'Push token registered', detail: `${b.platform}${b.deviceId ? ` · ${b.deviceId}` : ''}` })
    return { registered: true, created, platform: b.platform }
  })
  res.status(out.created ? 201 : 200).json(out)
})
myDevicesRouter.delete('/push-token', validate({ body: z.object({ token: tokenZ }).partial().optional(), query: z.object({ token: tokenZ.optional() }) }), async (req, res) => {
  const token = req.valid.body?.token ?? req.valid.query.token
  if (!token) {
    // no token → unregister every token of this user (sign-out everywhere)
    const r = await PushToken.updateMany({ userId: req.auth!.userId, active: true }, { active: false })
    await audit({ category: 'security', entity: 'PushToken', ref: req.auth!.userId, action: 'All push tokens unregistered', detail: `${r.modifiedCount} token(s)` })
    return res.status(204).end()
  }
  const r = await PushToken.updateOne({ token, userId: req.auth!.userId, active: true }, { active: false })
  if (!r.modifiedCount) throw notFound('Push token')
  await audit({ category: 'security', entity: 'PushToken', ref: `${req.auth!.userId}/…${token.slice(-12)}`, action: 'Push token unregistered' })
  res.status(204).end()
})
