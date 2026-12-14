// Client 13.12.2026: police verification person types became FR / MF / SMF / Employee / Vendor. This moves every
// stored old type to the new one (pvc persons and the PVC policy's applicable types).
//
//   npx tsx --env-file-if-exists=.env scripts/migrate-pvc-types.ts              → dry run (counts only)
//   npx tsx --env-file-if-exists=.env scripts/migrate-pvc-types.ts --apply      → write the change
//   add --force to run against a non-local database (AWS at deploy time)
//
// Re-runnable: only old values are touched, so a second run changes nothing.
import mongoose from 'mongoose'
import { env } from '../src/config/env.js'
import { connectDb, disconnectDb } from '../src/db/connection.js'
import { LEGACY_PERSON_TYPE, PERSON_TYPES, PvcPerson, PvcPolicy } from '../src/modules/legal/pvcModel.js'

const apply = process.argv.includes('--apply')
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(env.MONGO_URI) && !process.argv.includes('--force')) {
  console.error('Refusing: MONGO_URI is not a local database. Pass --force to run it on a deployed database.')
  process.exit(1)
}

async function main() {
  await connectDb(env.MONGO_URI)
  const where = `${mongoose.connection.host}:${mongoose.connection.port}/${mongoose.connection.name}`
  const persons = PvcPerson.collection
  for (const [from, to] of Object.entries(LEGACY_PERSON_TYPE)) {
    const n = await persons.countDocuments({ personType: from })
    if (n && apply) await persons.updateMany({ personType: from }, { $set: { personType: to } })
    if (n) console.log(`[${where}] pvc persons ${from} → ${to}: ${n}${apply ? '' : ' (dry run)'}`)
  }
  const policies = await PvcPolicy.collection.find({}).toArray()
  for (const p of policies) {
    const old = (p.applicablePersonTypes ?? []) as string[]
    const next = [...new Set(old.map((t) => LEGACY_PERSON_TYPE[t] ?? t))].filter((t) => (PERSON_TYPES as readonly string[]).includes(t))
    if (old.join() === next.join()) continue
    console.log(`[${where}] pvc policy ${p._id}: ${old.join(', ')} → ${next.join(', ')}${apply ? '' : ' (dry run)'}`)
    if (apply) await PvcPolicy.collection.updateOne({ _id: p._id }, { $set: { applicablePersonTypes: next } })
  }
  await disconnectDb()
}
main().catch(async (e) => {
  console.error(e)
  await disconnectDb()
  process.exit(1)
})
