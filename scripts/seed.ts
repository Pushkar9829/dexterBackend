// Seed the configured MongoDB with Phase 1 demo data.
//   npm run seed            → wipe the database named in MONGO_URI and seed it again
//   npm run seed -- --keep  → only insert what is missing (config upserts, no wipe)
import mongoose from 'mongoose'
import { env, isProd } from '../src/config/env.js'
import { connectDb, disconnectDb } from '../src/db/connection.js'
import { DEMO_PASSWORD, seedAll } from '../src/seed/index.js'

const keep = process.argv.includes('--keep')
if (isProd && !process.argv.includes('--force')) {
  console.error('Refusing to seed with NODE_ENV=production (pass --force if you really mean it).')
  process.exit(1)
}

const uri = env.MONGO_URI
await connectDb(uri)
console.log(`Seeding ${mongoose.connection.host}:${mongoose.connection.port}/${mongoose.connection.name}${keep ? ' (keep existing)' : ' (reset)'} ...`)
const counts = await seedAll({ reset: !keep })
console.log('Seeded:', counts)
console.log(`Demo password for all personas: ${DEMO_PASSWORD}  (e.g. admin@dexterindia.com)`)
await disconnectDb()
