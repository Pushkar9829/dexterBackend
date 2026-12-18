// Switch the access engine (legacy | shadow | new) from the server — the same change as Access control › Settings
// (Super Admin, PUT /access/settings): stored in access_settings and written to the audit log with the reason.
// Restart the API afterwards (each process caches the access state).
// Run: node --env-file=.env dist/scripts/set-access-engine.js <legacy|shadow|new> "<reason>" [--force on production]
import mongoose from 'mongoose'
import { isProd } from '../src/config/env.js'
import { connectDb, disconnectDb } from '../src/db/connection.js'
import { ENGINE_MODES, type EngineMode } from '../src/modules/access/model.js'
import { getAccessSettings, setAccessSettings } from '../src/modules/access/store.js'

const [mode, reason] = process.argv.slice(2).filter((a) => a !== '--force')
if (!ENGINE_MODES.includes(mode as EngineMode) || !reason?.trim()) {
  console.error(`Usage: set-access-engine.js <${ENGINE_MODES.join('|')}> "<reason>" [--force]`)
  process.exit(1)
}
if (isProd && !process.argv.includes('--force')) {
  console.error('Production environment: pass --force to change the access engine.')
  process.exit(1)
}
await connectDb()
const before = await getAccessSettings()
console.log(`Access engine on ${mongoose.connection.name}: ${before.engine ?? 'legacy'}`)
if (before.engine === mode) {
  console.log('Already set — nothing changed.')
} else {
  const after = await setAccessSettings({ engine: mode as EngineMode }, reason.trim())
  console.log(`Now: ${after.engine}`)
}
await disconnectDb()
