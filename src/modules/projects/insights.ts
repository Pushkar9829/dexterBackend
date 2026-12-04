// Rule-based Site Master AI overview on the server (Site spec §4.3, §7.2-§7.3, §9.2): lifecycle counts with the
// spec's "Incomplete" definition, pending / delay analysis, recommendations, monthly + quarterly trend and KPIs for a
// reporting period. Reads only the records the user may see; every run is written to the AI log.
import { DAY } from '../../lib/misc.js'
import { AI_RULE_VERSION, logAiRun } from './aiLog.js'
import { LIFECYCLES, SiteInstallation, type InstallDoc } from './model.js'
import { scopeFilter, scopeOfActor } from './roles.js'
import { projectRows } from './service.js'

const PENDING_MODULE: Record<string, string> = {
  'Legal – Incomplete': 'Legal', 'Agreement – Incomplete': 'Legal', 'Site Installation – Incomplete': 'Site Installation', 'Documentation – Incomplete': 'Documentation', 'Account Setup – Incomplete': 'Finance',
}
const monthKey = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
const quarterKey = (d: Date) => `${d.getUTCFullYear()}-Q${Math.floor(d.getUTCMonth() / 3) + 1}`
const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null)

export async function projectInsights(opts: { days?: number; from?: string; to?: string; log?: boolean } = {}) {
  const now = Date.now()
  const to = opts.to ? new Date(`${opts.to}T23:59:59.999Z`) : new Date(now)
  const from = opts.from ? new Date(`${opts.from}T00:00:00.000Z`) : new Date(to.getTime() - (opts.days ?? 90) * DAY)
  const scope = await scopeOfActor()
  const rows = await projectRows({}, { scoped: true })
  const installs = await SiteInstallation.find(scopeFilter(scope), { versions: 1, history: 1, startedAt: 1, submittedAt: 1, approvedAt: 1, status: 1, siteId: 1, executive: 1, crmExecutive: 1 }).lean<InstallDoc[]>()

  const lifecycle = Object.fromEntries(LIFECYCLES.map((l) => [l, rows.filter((r) => r.lifecycle === l).length])) as Record<(typeof LIFECYCLES)[number], number>
  const pending: Record<string, number> = {}
  rows.forEach((r) => r.pending.forEach((c) => (pending[c] = (pending[c] ?? 0) + 1)))
  const overdue = rows.filter((r) => r.overdue)
  const blocked = rows.filter((r) => r.blocked)

  const lateDays = (r: (typeof rows)[number]) => (r.targetDate ? Math.max(0, Math.floor((now - new Date(r.targetDate).getTime()) / DAY)) : 0)
  const recommendations = rows
    .filter((r) => r.lifecycle === 'Incomplete')
    .map((r) => {
      const late = r.overdue ? lateDays(r) : 0
      const priority = r.blocked || late > 30 ? 'High' : late > 0 ? 'Medium' : 'Low'
      const first = r.pending[0]
      return { siteId: r.siteId, loiNumber: r.loiNumber, franchise: r.franchise, pending: r.pending, module: first ? PENDING_MODULE[first] : '—', nextAction: first ? `Close "${first}" in ${PENDING_MODULE[first]}` : 'Review the record', responsible: r.installation?.crmExecutive && first === 'Site Installation – Incomplete' ? r.installation.crmExecutive : r.executive, priority, daysLate: late }
    })
    .sort((a, b) => ({ High: 0, Medium: 1, Low: 2 })[a.priority as 'High'] - ({ High: 0, Medium: 1, Low: 2 })[b.priority as 'High'] || b.daysLate - a.daysLate)

  // completions = first Admin approval of an installation
  const approvedAt = (r: InstallDoc) => (r.versions?.[0]?.approvedAt ? new Date(r.versions[0].approvedAt) : r.approvedAt ? new Date(r.approvedAt) : undefined)
  const monthly: Record<string, number> = {}
  const quarterly: Record<string, number> = {}
  for (let i = 11; i >= 0; i--) monthly[monthKey(new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() - i, 1)))] = 0
  for (let i = 7; i >= 0; i--) quarterly[quarterKey(new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() - i * 3, 1)))] = 0
  for (const r of installs) {
    const at = approvedAt(r)
    if (!at) continue
    if (monthKey(at) in monthly) monthly[monthKey(at)]!++
    if (quarterKey(at) in quarterly) quarterly[quarterKey(at)]!++
  }

  const inPeriod = (d?: Date | string) => !!d && new Date(d) >= from && new Date(d) <= to
  const approvedIn = installs.filter((r) => inPeriod(approvedAt(r)))
  const startedIn = installs.filter((r) => inPeriod(r.startedAt))
  const decisions = installs.flatMap((r) => (r.history ?? []).filter((h) => inPeriod(h.at) && (h.action === 'Admin rejected' || h.action.startsWith('Admin approved'))))
  const rejections = decisions.filter((h) => h.action === 'Admin rejected').length
  const kpis = {
    siteCompletionPct: rows.length ? Math.round((lifecycle.Completed / rows.length) * 100) : 0,
    installationCompletionPct: startedIn.length ? Math.round((startedIn.filter((r) => r.status === 'Approved').length / startedIn.length) * 100) : null,
    approvalTatDays: avg(approvedIn.filter((r) => r.submittedAt).map((r) => (approvedAt(r)!.getTime() - new Date(r.submittedAt!).getTime()) / DAY)),
    installTatDays: avg(approvedIn.map((r) => (approvedAt(r)!.getTime() - new Date(r.startedAt).getTime()) / DAY)),
    overdue: overdue.length,
    rejectionRatePct: decisions.length ? Math.round((rejections / decisions.length) * 100) : null,
    completedInPeriod: approvedIn.length,
    startedInPeriod: startedIn.length,
  }
  const byExec = new Map<string, { name: string; sites: number; completed: number; incomplete: number }>()
  for (const r of rows) {
    const e = byExec.get(r.executive) ?? { name: r.executive, sites: 0, completed: 0, incomplete: 0 }
    e.sites++
    if (r.lifecycle === 'Completed') e.completed++
    if (r.lifecycle === 'Incomplete') e.incomplete++
    byExec.set(r.executive, e)
  }
  const topModule = Object.entries(pending).sort((a, b) => b[1] - a[1])[0]
  const summary = `${lifecycle.Incomplete} of ${rows.length} project(s) are incomplete (one or more mandatory activities or approvals pending)${topModule ? `; the most common gap is ${topModule[0]} (${topModule[1]})` : ''}. ${overdue.length} project(s) are past their target date and ${blocked.length} are blocked. ${recommendations.filter((r) => r.priority === 'High').length} high-priority action(s) recommended.`
  const out = {
    period: { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10), days: Math.round((to.getTime() - from.getTime()) / DAY) },
    refreshedAt: new Date().toISOString(),
    source: 'Live · Site Master + Site Installation',
    scope: scope ? 'Assigned sites' : 'All sites',
    ruleVersion: AI_RULE_VERSION,
    total: rows.length,
    lifecycle,
    overdue: overdue.length,
    blocked: blocked.length,
    pending,
    recommendations: recommendations.slice(0, 25),
    trend: { monthly: Object.entries(monthly).map(([k, n]) => ({ period: k, completed: n })), quarterly: Object.entries(quarterly).map(([k, n]) => ({ period: k, completed: n })) },
    kpis,
    employees: [...byExec.values()].sort((a, b) => b.sites - a.sites).slice(0, 15),
    summary,
  }
  if (opts.log !== false) {
    const run = await logAiRun({ kind: 'site-master-overview', inputs: { period: out.period, scope: out.scope, records: { sites: rows.length, installations: installs.length } }, outputs: { summary, lifecycle, overdue: out.overdue, pending, recommendations: out.recommendations.slice(0, 10).map((r) => ({ siteId: r.siteId, priority: r.priority, nextAction: r.nextAction, responsible: r.responsible })) } })
    return { ...out, runId: run.runId }
  }
  return { ...out, runId: undefined as string | undefined }
}
