import mongoose, { Schema } from 'mongoose'
import { sess } from './transaction.js'

const CounterSchema = new Schema({ _id: { type: String, required: true }, seq: { type: Number, default: 0 } }, { versionKey: false })
export const Counter = mongoose.model<{ _id: string; seq: number }>('Counter', CounterSchema)

/** Atomically allocate the next number in a named sequence (e.g. "TRF" → 1047). */
export async function nextSeq(name: string, startAt = 0): Promise<number> {
  const doc = await Counter.findOneAndUpdate({ _id: name }, [{ $set: { seq: { $add: [{ $ifNull: ['$seq', startAt] }, 1] } } }], { upsert: true, new: true, ...sess() })
  return doc!.seq
}

/** Next business id like `TRF-1047` / `USR-012`. */
export async function nextId(prefix: string, pad = 4, startAt = 0) {
  const n = await nextSeq(prefix, startAt)
  return `${prefix}-${String(n).padStart(pad, '0')}`
}

/** Make sure a counter is at least `value` (used by the seed so new ids continue after seeded ones). */
export async function bumpCounter(name: string, value: number) {
  await Counter.updateOne({ _id: name }, { $max: { seq: value } }, { upsert: true })
}
