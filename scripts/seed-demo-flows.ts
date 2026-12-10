// Demo data through the REAL API: drives every module as the right personas so the demo database holds records in
// varied lifecycle states (drafts, returned, rejected → resubmitted, approved, locked + corrected, held / failed /
// released payouts, reopened complaints, …). Run AFTER `npm run seed`, against a running API:
//
//   npm run seed:demo                                   (http://localhost:4310/api/v1, all sections)
//   npm run seed:demo -- --base http://host:4310/api/v1
//   npm run seed:demo -- --only ops.cbr,fin.payout      (flow names: --list)
//   npm run seed:demo -- --list
//
// - Sign-in: demo personas (password Dexter@2026, device demo-web-device), OTP from the dev echo (EXPOSE_DEV_OTP=true).
//   Tokens are cached in .data/tmp/demo-tokens.json (one session per persona; scripts/demo/lib.ts).
// - Free-text fields carry the tag "DEMO". Idempotent-ish: each flow first looks for its DEMO record in the target state
//   and skips (DONE) when it is already there, so re-running continues / fills gaps instead of duplicating.
// - Refuses NODE_ENV=production unless --allow-prod.
import fs from 'node:fs'
import { BASE, arg, flag, http, printResults, results, type Flows } from './demo/lib.js'

if ((process.env.NODE_ENV ?? '').toLowerCase() === 'production' && !flag('allow-prod')) {
  console.error('Refusing to run with NODE_ENV=production: seed:demo creates demo records and moves workflows forward. Pass --allow-prod if you really mean it.')
  process.exit(2)
}

const SECTIONS = ['operations', 'operations2', 'business', 'business2', 'finance', 'platform', 'lifecycle'] as const
const loaded: { section: string; flows: Flows }[] = []
for (const s of SECTIONS) {
  if (!fs.existsSync(new URL(`./demo/${s}.ts`, import.meta.url))) continue
  const mod = (await import(`./demo/${s}.js`)) as { flows: Flows }
  loaded.push({ section: s, flows: mod.flows })
}
const all = loaded.flatMap((l) => Object.keys(l.flows).map((name) => ({ name, run: l.flows[name]! })))

if (flag('list') || flag('help')) {
  console.log('Usage: npx tsx scripts/seed-demo-flows.ts [--base <url>/api/v1] [--only a,b] [--allow-prod] [--verbose]')
  console.log(`Flows: ${all.map((f) => f.name).join(', ')}`)
  process.exit(0)
}
const only = arg('only')
const wanted = only ? only.split(',').map((s) => s.trim()).filter(Boolean) : undefined
if (wanted) for (const w of wanted) if (!all.some((f) => f.name === w || f.name.startsWith(`${w}.`))) {
  console.error(`Unknown flow "${w}". Known: ${all.map((f) => f.name).join(', ')}`)
  process.exit(2)
}
const selected = wanted ? all.filter((f) => wanted.some((w) => f.name === w || f.name.startsWith(`${w}.`))) : all

console.log(`Dexter ERP demo data — ${BASE} — flows: ${selected.map((f) => f.name).join(', ')}`)
const health = await http('GET', '/health').catch((e: Error) => ({ status: 0, text: e.message }) as any)
if (health.status !== 200) {
  console.error(`API not healthy: ${health.status} ${String(health.text ?? '').slice(0, 200)}`)
  process.exit(1)
}
for (const f of selected) {
  try {
    await f.run()
  } catch (e) {
    results.push({ flow: f.name, step: '(flow crashed)', outcome: 'FAIL', detail: (e as Error).stack ?? String(e) })
  }
}
// exitCode (not process.exit) — exiting with fetch keep-alive sockets still open trips a libuv assertion on Windows
process.exitCode = printResults() ? 1 : 0
