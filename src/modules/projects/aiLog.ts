// Server-side AI log for Project / Site Master AI insights (Site spec §7.3, §10 AI_Overview_Log).
// Same document shape as the Operations AI-run log ({ module, kind, inputs, outputs, version, by, at, feedback })
// so the two can be merged later. The "AI" here is rule-based; nothing calls an external AI service.
import mongoose, { Schema } from 'mongoose'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'

export const AI_RULE_VERSION = 'projects-ai-rules-1.0'

export type AiFeedback = { rating: 'Helpful' | 'Not helpful'; comment?: string; by: string; byUserId: string; at: Date }
export type AiLogDoc = {
  runId: string
  module: string
  kind: string
  inputs: Record<string, unknown>
  outputs: Record<string, unknown>
  version: string
  by: { userId: string; name: string; role: string }
  at: Date
  feedback: AiFeedback[]
}
const schema = new Schema<AiLogDoc>(
  {
    runId: { type: String, required: true, unique: true },
    module: { type: String, index: true },
    kind: { type: String, index: true },
    inputs: { type: Schema.Types.Mixed, default: {} },
    outputs: { type: Schema.Types.Mixed, default: {} },
    version: String,
    by: new Schema({ userId: String, name: String, role: String }, { _id: false }),
    at: { type: Date, default: () => new Date(), index: true },
    feedback: [{ _id: false, rating: { type: String, enum: ['Helpful', 'Not helpful'] }, comment: String, by: String, byUserId: String, at: Date }],
  },
  { versionKey: false, minimize: false },
)
export const ProjectAiLog = (mongoose.models.ProjectAiLog as mongoose.Model<AiLogDoc>) ?? mongoose.model<AiLogDoc>('ProjectAiLog', schema, 'project_ai_log')

/** Persist one AI run (inputs = data references / filters / period, outputs = summary + sections shown). */
export async function logAiRun(input: { module?: string; kind: string; inputs: Record<string, unknown>; outputs: Record<string, unknown>; version?: string }) {
  return withTransaction(async () => {
    const a = currentActor()
    const [doc] = await ProjectAiLog.create(
      [{ runId: await nextId('AIP', 6), module: input.module ?? 'Projects', kind: input.kind, inputs: input.inputs, outputs: input.outputs, version: input.version ?? AI_RULE_VERSION, by: { userId: a.userId, name: a.name, role: a.role }, at: new Date(), feedback: [] }],
      sess(),
    )
    return doc!.toObject()
  })
}

export async function addAiFeedback(runId: string, fb: { rating: AiFeedback['rating']; comment?: string }) {
  return withTransaction(async () => {
    const doc = await ProjectAiLog.findOne({ runId }, null, sess())
    if (!doc) throw notFound('AI run')
    const a = currentActor()
    doc.feedback.push({ ...fb, by: a.name, byUserId: a.userId, at: new Date() })
    await doc.save(sess())
    await audit({ entity: 'ProjectAiLog', ref: runId, action: `AI feedback: ${fb.rating}`, detail: fb.comment })
    return doc.toObject()
  })
}
