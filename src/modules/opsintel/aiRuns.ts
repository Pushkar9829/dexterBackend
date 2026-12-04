// Server-side AI audit trail (Operations spec §15.3): every AI run — server AI Overview, complaint advice and the
// rules-based browser analyses — is stored with the module, an inputs summary, the outputs, the rule / model version,
// the user and the time, plus user feedback. The AI stays read-only: a run never changes a business record.
import { Router } from 'express'
import mongoose, { Schema } from 'mongoose'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { currentActor } from '../../lib/context.js'
import { notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { audit } from '../audit/service.js'
import { opsGuard } from './shared.js'

export const AI_FEEDBACK = ['Useful', 'Not useful', 'Incorrect'] as const
export type AiOutput = { severity?: string; area?: string; text: string; refs?: string[] }
export type AiRunDoc = {
  runId: string
  module: string
  capability: string
  period?: string
  source: 'Server' | 'Browser'
  provider: string
  model: string
  ruleVersion: string
  inputsSummary: string
  inputCount: number
  outputs: AiOutput[]
  outputCount: number
  by: string
  byName: string
  byRole: string
  at: Date
  feedback: { at: Date; by: string; byName: string; rating: (typeof AI_FEEDBACK)[number]; note?: string }[]
}
const AiRunSchema = new Schema<AiRunDoc>(
  {
    runId: { type: String, required: true, unique: true },
    module: { type: String, index: true },
    capability: { type: String, index: true },
    period: String,
    source: { type: String, enum: ['Server', 'Browser'] },
    provider: String,
    model: String,
    ruleVersion: String,
    inputsSummary: String,
    inputCount: Number,
    outputs: [{ _id: false, severity: String, area: String, text: String, refs: [String] }],
    outputCount: Number,
    by: { type: String, index: true },
    byName: String,
    byRole: String,
    at: { type: Date, index: true },
    feedback: [{ _id: false, at: Date, by: String, byName: String, rating: String, note: String }],
  },
  { versionKey: false },
)
export const AiRun = mongoose.model<AiRunDoc>('AiRun', AiRunSchema, 'ai_runs')

/** Rule-set version of the server-side facts / rules (bump when overviewFacts or the rules provider changes). */
export const SERVER_RULE_VERSION = 'ops-facts v2 (2026-12-04)'

/** Store one AI run (never throws into the caller: logging must not break the AI read). */
export async function recordAiRun(r: Omit<AiRunDoc, 'runId' | 'by' | 'byName' | 'byRole' | 'at' | 'feedback' | 'outputCount'> & { at?: Date }) {
  try {
    const a = currentActor()
    const runId = await nextId('AIR', 6)
    const outputs = r.outputs.slice(0, 200).map((o) => ({ ...o, text: String(o.text).slice(0, 1000) }))
    await AiRun.create({ ...r, runId, outputs, outputCount: r.outputs.length, inputsSummary: r.inputsSummary.slice(0, 2000), by: a.userId, byName: a.name, byRole: a.role, at: r.at ?? new Date(), feedback: [] })
    return runId
  } catch {
    return undefined
  }
}

export const aiRunsRouter = Router()
const VIEW = opsGuard('AI Overview', ['View'])
const runBody = z.object({
  module: z.string().trim().min(2).max(60).default('AI Overview'),
  capability: z.string().trim().min(2).max(120),
  period: z.string().max(60).optional(),
  model: z.string().trim().min(2).max(80),
  ruleVersion: z.string().trim().max(80).default(''),
  inputsSummary: z.string().max(2000).default(''),
  inputCount: z.number().int().min(0).max(10_000_000),
  outputs: z.array(z.object({ severity: z.string().max(20).optional(), area: z.string().max(80).optional(), text: z.string().max(1000), refs: z.array(z.string().max(60)).max(20).optional() })).max(200).default([]),
  outputCount: z.number().int().min(0).optional(),
})

/** Browser-side (rules) AI runs are posted here so the audit trail lives on the server. */
aiRunsRouter.post('/', VIEW, validate({ body: z.object({ runs: z.array(runBody).min(1).max(20) }) }), async (req, res) => {
  const ids: string[] = []
  for (const r of req.valid.body.runs) {
    const id = await recordAiRun({ ...r, source: 'Browser', provider: 'rules-browser', outputs: r.outputs })
    if (id) {
      if (r.outputCount !== undefined) await AiRun.updateOne({ runId: id }, { outputCount: r.outputCount })
      ids.push(id)
    }
  }
  res.status(201).json({ created: ids })
})

const listQuery = paginationQuery.extend({ module: z.string().optional(), capability: z.string().optional(), source: z.enum(['Server', 'Browser']).optional(), by: z.string().optional() })
aiRunsRouter.get('/', VIEW, validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(AiRun, { ...pickFilters(q, ['module', 'capability', 'source', 'by']), ...textFilter(q.q, ['runId', 'capability', 'byName', 'model']) }, q, { defaultSort: '-at', projection: { _id: 0 } }))
})
aiRunsRouter.get('/:id', VIEW, async (req, res) => {
  const r = await AiRun.findOne({ runId: String(req.params.id) }, { _id: 0 }).lean()
  if (!r) throw notFound('AI run')
  res.json(r)
})
aiRunsRouter.post('/:id/feedback', VIEW, validate({ body: z.object({ rating: z.enum(AI_FEEDBACK), note: z.string().trim().max(500).optional() }) }), async (req, res) => {
  const a = currentActor()
  const fb = { at: new Date(), by: a.userId, byName: a.name, ...req.valid.body }
  const r = await AiRun.findOneAndUpdate({ runId: String(req.params.id) }, { $push: { feedback: fb } }, { new: true, projection: { _id: 0 } }).lean()
  if (!r) throw notFound('AI run')
  await audit({ entity: 'AiRun', ref: r.runId, action: 'AI output feedback', detail: `${fb.rating}${fb.note ? ` — ${fb.note}` : ''}` })
  res.json(r)
})
