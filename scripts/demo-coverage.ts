// Demo-data coverage: each collection's document count + the schema fields never filled in any document.
//   npx tsx --env-file=.env scripts/demo-coverage.ts
import mongoose from 'mongoose'
import '../src/app.js' // registers every model
import { connectDb, disconnectDb } from '../src/db/connection.js'
await connectDb()
const db = mongoose.connection.db!
const cols = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort()
const rows: string[] = []
for (const name of cols) {
  const n = await db.collection(name).countDocuments()
  // schema paths from the mongoose model bound to this collection
  const model = Object.values(mongoose.models).find((m) => m.collection.collectionName === name)
  const missing: string[] = []
  if (model && n) {
    const paths = Object.keys(model.schema.paths).filter((p) => !['_id', '__v', 'createdAt', 'updatedAt'].includes(p) && !p.includes('.'))
    for (const p of paths) {
      const filled = await db.collection(name).countDocuments({ [p]: { $exists: true, $nin: [null, '', []] } })
      if (filled === 0) missing.push(p)
    }
  }
  rows.push(`${String(n).padStart(6)}  ${name}${missing.length ? '  EMPTY FIELDS: ' + missing.join(',') : ''}`)
}
console.log(rows.join('\n'))
await disconnectDb()
