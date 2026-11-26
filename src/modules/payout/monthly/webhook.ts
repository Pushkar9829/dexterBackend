// Bank status webhook (no user session): the bank / payout provider posts item statuses for released payout lines.
// Authenticated by an HMAC-SHA256 signature over the RAW body (BANK_WEBHOOK_SECRET, see providers/bankpayout.ts);
// the app mounts express.raw() on /webhooks so the exact bytes are verified. Applying a status is idempotent
// (reconciled lines are skipped), so provider retries are safe.
import { createHash } from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import { env } from '../../../config/env.js'
import { AppError, badRequest } from '../../../lib/errors.js'
import { logger } from '../../../lib/logger.js'
import { bankPayout, verifyWebhookSignature, type BankItemStatus } from '../../../providers/bankpayout.js'
import { BankWebhookEvent, PayoutLine } from './model.js'
import { applyBankStatus } from './service.js'

const genericBody = z.object({
  batchId: z.string().optional(),
  results: z.array(z.object({ ref: z.string().min(1).max(40), status: z.enum(['Credited', 'Failed', 'Pending']), utr: z.string().max(40).optional(), reason: z.string().max(200).optional(), at: z.string().max(40).optional(), attempt: z.number().int().min(1).max(9999).optional(), providerPayoutId: z.string().max(60).optional() })).min(1).max(20000),
})

export const bankWebhookRouter = Router()

bankWebhookRouter.post('/bank-payout', async (req, res) => {
  const raw = req.body
  if (!Buffer.isBuffer(raw) || !raw.length) throw badRequest('Empty webhook body', undefined, 'EMPTY_BODY')
  const provider = bankPayout()
  const scheme = provider.webhookScheme ?? 'generic'
  const check = verifyWebhookSignature({ scheme, rawBody: raw, headers: req.headers, secret: env.BANK_WEBHOOK_SECRET, toleranceSec: env.BANK_WEBHOOK_TOLERANCE_SEC })
  if (!check.ok) {
    logger.warn({ reason: check.reason, ip: req.ip, provider: provider.name }, 'bank webhook rejected')
    if (check.reason === 'NO_SECRET') throw new AppError(503, 'WEBHOOK_DISABLED', 'Bank webhook is not configured (BANK_WEBHOOK_SECRET)')
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed', { reason: check.reason })
  }
  let body: unknown
  try {
    body = JSON.parse(raw.toString('utf8'))
  } catch {
    throw badRequest('Webhook body is not JSON', undefined, 'INVALID_JSON')
  }
  let results: BankItemStatus[]
  if (provider.parseWebhook) results = provider.parseWebhook(body)
  else {
    const p = genericBody.safeParse(body)
    if (!p.success) throw badRequest('Invalid webhook payload', p.error.flatten(), 'VALIDATION_ERROR')
    results = p.data.results.map((r) => ({ ...r, at: r.at ?? new Date().toISOString() }))
  }
  // de-duplicate deliveries: provider event id (X-Razorpay-Event-Id / X-Bank-Event-Id), else a hash of the signed body
  const hdr = req.headers['x-bank-event-id']
  const eventId = `${provider.name}:${provider.webhookEventId?.(req.headers) ?? ((Array.isArray(hdr) ? hdr[0] : hdr)?.trim() || createHash('sha256').update(raw).digest('hex'))}`
  try {
    await BankWebhookEvent.create({ eventId, provider: provider.name })
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      logger.info({ eventId }, 'duplicate bank webhook event ignored')
      res.json({ received: results.length, duplicate: true, applied: [], skipped: [], unknownRefs: [] })
      return
    }
    throw err
  }
  // line ids are globally unique → find each item's batch (the payload's batchId is not trusted for routing)
  const lines = await PayoutLine.find({ lineId: { $in: results.map((r) => r.ref) } }, { lineId: 1, batchId: 1 }).lean()
  const batchOf = new Map(lines.map((l) => [l.lineId, l.batchId]))
  const byBatch = new Map<string, BankItemStatus[]>()
  const unknown: string[] = []
  for (const r of results) {
    const b = batchOf.get(r.ref)
    if (!b) unknown.push(r.ref)
    else byBatch.set(b, [...(byBatch.get(b) ?? []), r])
  }
  const applied: Awaited<ReturnType<typeof applyBankStatus>>[] = []
  const skipped: { batchId: string; reason: string }[] = []
  for (const [batchId, items] of byBatch) {
    try {
      applied.push(await applyBankStatus(batchId, items, 'provider'))
    } catch (err) {
      if (err instanceof AppError && err.status < 500) skipped.push({ batchId, reason: err.message })
      else {
        await BankWebhookEvent.deleteOne({ eventId }).catch(() => undefined) // let the provider's retry be processed
        throw err
      }
    }
  }
  res.json({ received: results.length, applied, skipped, unknownRefs: unknown })
})
