// Client 08.12.2026: the franchise PPT images went from 15 slots to 10 (one image each). This remaps every stored
// 15-slot array to the 10-slot order and drops the 5 removed views (terrace right / left / opposite / back view and
// satellite view): onboarding_applications.form.images and franchises.dossier.images.
//
//   npm run migrate:images-10              → dry run (counts only) on the database named in MONGO_URI
//   npm run migrate:images-10 -- --apply   → write the change
//   add --force to run against a non-local database (Render / AWS at deploy time)
//
// Re-runnable: only arrays longer than 10 are touched, so a second run changes nothing.
import mongoose from 'mongoose'
import { env } from '../src/config/env.js'
import { connectDb, disconnectDb } from '../src/db/connection.js'
import { DOSSIER_LIMITS, imagesOf } from '../src/modules/franchises/dossier.js'

const apply = process.argv.includes('--apply')
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(env.MONGO_URI) && !process.argv.includes('--force')) {
  console.error('Refusing: MONGO_URI is not a local database. Pass --force to run it on a deployed database.')
  process.exit(1)
}

async function main() {
  await connectDb(env.MONGO_URI)
  const db = mongoose.connection.db!
  const where = `${mongoose.connection.host}:${mongoose.connection.port}/${mongoose.connection.name}`
  const n = DOSSIER_LIMITS.images
  const jobs = [
    { coll: 'onboarding_applications', path: 'form.images', id: 'appId' },
    { coll: 'franchises', path: 'dossier.images', id: 'frId' },
  ]
  for (const j of jobs) {
    const docs = await db.collection(j.coll).find({ [`${j.path}.${n}`]: { $exists: true } }, { projection: { [j.id]: 1, [j.path]: 1 } }).toArray()
    let dropped = 0
    for (const d of docs) {
      const old = j.path.split('.').reduce<any>((o, k) => o?.[k], d) as unknown[]
      const next = imagesOf(old)
      dropped += old.filter(Boolean).length - next.filter(Boolean).length
      if (apply) await db.collection(j.coll).updateOne({ _id: d._id }, { $set: { [j.path]: next } })
    }
    console.log(`[${where}] ${j.coll}.${j.path}: ${docs.length} record(s) with 15 slots${docs.length ? ` (${dropped} image(s) in the dropped views)` : ''}${apply ? ' → remapped to 10' : ' (dry run)'}`)
  }
  if (!apply) console.log('Dry run only. Re-run with --apply to write.')
}

try {
  await main()
} finally {
  await disconnectDb()
}
