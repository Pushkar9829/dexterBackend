import { beforeAll, describe, expect, it } from 'vitest'
import { WorkTask } from '../src/modules/tasks/model.js'
import { riskOf, slaOf } from '../src/modules/tasks/service.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

// GET /tasks: due (IST buckets), assignee and sort=risk; /tasks/export.csv honours the same params + risk column.

useSeededDb()

let admin: string, ops: string, ph: string
const H = 3_600_000
const due = (h: number) => new Date(Date.now() + h * H).toISOString()
const istDay = (ms: number) => new Date(ms + 330 * 60_000).toISOString().slice(0, 10)
/** The v2 rule (taskExtras matchesDue), written out independently. */
function inBucket(t: { status: string; dueAt: string | Date }, b: string, now: number) {
  if (t.status === 'Closed') return false
  const d = new Date(t.dueAt).getTime()
  if (b === 'overdue') return d < now
  if (b === 'today') return istDay(d) === istDay(now)
  if (b === 'next48h') return d - now <= 48 * H
  return d - now <= 7 * 24 * H
}
/** First cell of each data row of a CSV export. */
const csvIds = (text: string) =>
  text
    .replace(/^ï»¿/, '')
    .split(/\r?\n/)
    .slice(1)
    .filter(Boolean)
    .map((l) => l.split(',')[0]!.replace(/^"|"$/g, ''))

beforeAll(async () => {
  ;[admin, ops, ph] = (await Promise.all([EMAIL.admin, EMAIL.ops, EMAIL.projectHead].map(async (e) => (await login(e)).token))) as [string, string, string]
  // a spread of due dates, priorities and assignees on top of the seed
  const mk = (title: string, h: number, priority: string, assigneeId?: string) => api().post(`${P}/tasks`).set(auth(admin)).send({ title, priority, department: 'Operations', dueAt: due(h), ...(assigneeId ? { assigneeId } : {}) })
  for (const [t, h, pr, who] of [['Filter test 1h', 1, 'Critical', 'EMP-003'], ['Filter test 30h', 30, 'Low', 'EMP-003'], ['Filter test 5d', 120, 'High', 'EMP-008'], ['Filter test 20d', 480, 'Medium', undefined]] as const) expect((await mk(t, h, pr, who)).status).toBe(201)
  // one overdue task (created in the past so its SLA is mostly used)
  await WorkTask.collection.updateOne({ title: 'Filter test 30h' }, { $set: { createdAt: new Date(Date.now() - 40 * H), dueAt: new Date(Date.now() - 2 * H), tatHours: 38 } })
})

describe('GET /tasks â€” due, assignee, sort=risk', () => {
  it('due buckets match the IST rule (open tasks only) and agree with the database', async () => {
    const all = await WorkTask.find({}, { status: 1, dueAt: 1, taskId: 1 }).lean()
    for (const b of ['today', 'next48h', 'week', 'overdue']) {
      const now = Date.now()
      const r = await api().get(`${P}/tasks?due=${b}&limit=200`).set(auth(admin))
      expect(r.status).toBe(200)
      for (const t of r.body.items) expect(inBucket(t, b, now)).toBe(true)
      expect(r.body.total).toBe(all.filter((t) => inBucket(t, b, now)).length)
    }
    const od = await api().get(`${P}/tasks?due=overdue&limit=200`).set(auth(admin))
    expect(od.body.items.some((t: any) => t.title === 'Filter test 30h')).toBe(true)
    const wk = await api().get(`${P}/tasks?due=week&limit=200`).set(auth(admin))
    expect(wk.body.items.some((t: any) => t.title === 'Filter test 5d')).toBe(true)
    expect(wk.body.items.some((t: any) => t.title === 'Filter test 20d')).toBe(false)
    expect((await api().get(`${P}/tasks?due=48h`).set(auth(admin))).status).toBe(400)
  })

  it('slaRisk=true = open tasks not yet overdue with under 120 minutes to due (server total)', async () => {
    const now = Date.now()
    const r = await api().get(`${P}/tasks?slaRisk=true&limit=200`).set(auth(admin))
    expect(r.status).toBe(200)
    const titles = r.body.items.map((t: any) => t.title)
    expect(titles).toContain('Filter test 1h')
    expect(titles).not.toContain('Filter test 30h') // overdue
    expect(titles).not.toContain('Filter test 5d')
    for (const t of r.body.items) {
      const left = Date.parse(t.dueAt) - now
      expect(t.status).not.toBe('Closed')
      expect(left).toBeGreaterThanOrEqual(-5_000)
      expect(left).toBeLessThan(120 * 60_000)
    }
    const all = await WorkTask.find({ status: { $ne: 'Closed' } }, { dueAt: 1 }).lean()
    expect(r.body.total).toBe(all.filter((t) => t.dueAt.getTime() >= now && t.dueAt.getTime() < now + 120 * 60_000).length)
    expect((await api().get(`${P}/tasks?slaRisk=true&status=Closed`).set(auth(admin))).body.total).toBe(0)
    expect((await api().get(`${P}/tasks?slaRisk=yes`).set(auth(admin))).status).toBe(400)
  })

  it('due combines with other filters (status Closed + due = nothing; text search keeps working)', async () => {
    expect((await api().get(`${P}/tasks?due=overdue&status=Closed`).set(auth(admin))).body.total).toBe(0)
    const r = await api().get(`${P}/tasks?due=week&q=Filter%20test`).set(auth(admin))
    expect(r.body.items.map((t: any) => t.title).sort()).toEqual(['Filter test 1h', 'Filter test 30h', 'Filter test 5d'])
  })

  it('assignee filters by employee id', async () => {
    const r = await api().get(`${P}/tasks?assignee=EMP-003&limit=200`).set(auth(admin))
    expect(r.status).toBe(200)
    expect(r.body.total).toBe(await WorkTask.countDocuments({ 'assignee.employeeId': 'EMP-003' }))
    expect(r.body.items.every((t: any) => t.assignee?.employeeId === 'EMP-003')).toBe(true)
    const open = await api().get(`${P}/tasks?assignee=EMP-003&open=true&due=next48h&limit=200`).set(auth(admin))
    expect(open.body.items.map((t: any) => t.title)).toEqual(expect.arrayContaining(['Filter test 1h', 'Filter test 30h']))
    expect(open.body.items.every((t: any) => t.assignee?.employeeId === 'EMP-003' && t.status !== 'Closed')).toBe(true)
    const none = await api().get(`${P}/tasks?assignee=none&limit=200`).set(auth(admin))
    expect(none.body.items.some((t: any) => t.title === 'Filter test 20d')).toBe(true)
    expect(none.body.items.every((t: any) => !t.assignee?.employeeId)).toBe(true)
    expect(none.body.total).toBe(await WorkTask.countDocuments({ 'assignee.employeeId': null }))
  })

  it('sort=risk pages on the server, highest first; the score is the v2 rule-based formula', async () => {
    const full = await api().get(`${P}/tasks?sort=risk&limit=200`).set(auth(admin))
    expect(full.status).toBe(200)
    const items = full.body.items as any[]
    expect(items.length).toBe(full.body.total)
    for (let i = 1; i < items.length; i++) {
      expect(items[i - 1].risk).toBeGreaterThanOrEqual(items[i].risk)
      if (items[i - 1].risk === items[i].risk) expect(Date.parse(items[i - 1].dueAt)).toBeLessThanOrEqual(Date.parse(items[i].dueAt))
    }
    // same score as the v2 formula: 62 Ã— SLA share + priority points + status points, clamped 5-97; closed = 0
    const pts: Record<string, number> = { Critical: 18, High: 10, Medium: 4, Low: 0 }
    for (const t of items) {
      const expected = t.status === 'Closed' ? 0 : Math.max(5, Math.min(97, Math.round(t.sla.pct * 62 + pts[t.priority]! + (t.status === 'Waiting/Blocked' ? 12 : t.status === 'Pending Approval' ? 8 : 0))))
      expect(t.risk).toBe(expected)
    }
    // paging: page 2 continues page 1 exactly
    const p1 = await api().get(`${P}/tasks?sort=risk&limit=3&page=1`).set(auth(admin))
    const p2 = await api().get(`${P}/tasks?sort=risk&limit=3&page=2`).set(auth(admin))
    expect([...p1.body.items, ...p2.body.items].map((t: any) => t.taskId)).toEqual(items.slice(0, 6).map((t) => t.taskId))
    expect(p1.body.total).toBe(full.body.total)
    // with filters: open + EMP-003 only, and the overdue low-priority task outranks the fresh critical one
    const f = await api().get(`${P}/tasks?sort=risk&assignee=EMP-003&open=true&limit=200`).set(auth(admin))
    const ids = f.body.items.map((t: any) => t.title)
    expect(ids.indexOf('Filter test 30h')).toBeLessThan(ids.indexOf('Filter test 1h'))
  })

  it('riskOf (server) equals the aggregation used for sorting', async () => {
    const docs = await WorkTask.find({}).lean()
    const now = Date.now()
    const r = await api().get(`${P}/tasks?sort=risk&limit=200`).set(auth(admin))
    const byId = new Map(docs.map((d) => [d.taskId, d]))
    for (const t of r.body.items) expect(Math.abs(riskOf(byId.get(t.taskId)! as any, now) - t.risk)).toBeLessThanOrEqual(1) // clock moved a few ms between calls
    expect(slaOf(docs[0]! as any, now).pct).toBeGreaterThanOrEqual(0)
  })
})

describe('GET /tasks/export.csv â€” list params + risk', () => {
  it('honours the same filters as the list, in the same order for sort=risk, with a risk column', async () => {
    const q = 'assignee=EMP-003&open=true&sort=risk'
    const list = await api().get(`${P}/tasks?${q}&limit=200`).set(auth(ph))
    const csv = await api().get(`${P}/tasks/export.csv?${q}`).set(auth(ph))
    expect(csv.status).toBe(200)
    expect(csv.headers['content-type']).toContain('text/csv')
    expect(csv.text.replace(/^ï»¿/, '').split(/\r?\n/)[0]).toContain('Risk (rule-based)')
    expect(csvIds(csv.text)).toEqual(list.body.items.map((t: any) => t.taskId))

    const due = await api().get(`${P}/tasks/export.csv?due=overdue`).set(auth(ph))
    const dueList = await api().get(`${P}/tasks?due=overdue&limit=200`).set(auth(ph))
    expect(csvIds(due.text).sort()).toEqual(dueList.body.items.map((t: any) => t.taskId).sort())
    // no filters = everything (unchanged behaviour)
    expect(csvIds((await api().get(`${P}/tasks/export.csv`).set(auth(ph))).text).length).toBe(await WorkTask.countDocuments({}))
    expect((await api().get(`${P}/tasks/export.csv?due=bogus`).set(auth(ph))).status).toBe(400)
  })

  it('still requires the Tasks â€º Export right (Operations Team can view but not export)', async () => {
    expect((await api().get(`${P}/tasks?limit=1`).set(auth(ops))).status).toBe(200)
    expect((await api().get(`${P}/tasks/export.csv`).set(auth(ops))).status).toBe(403)
  })
})
