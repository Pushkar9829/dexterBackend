// Dashboard summary (frontend data/dashboard.ts) and system notices (data/notices.ts) from live collections.
import { DAY } from '../../lib/misc.js'
import { AuditLog } from '../audit/model.js'
import { Broadcast, BroadcastDelivery } from '../broadcast/model.js'
import { Employee } from '../employees/model.js'
import { Franchise } from '../franchises/model.js'
import { HrmsExpenseClaim } from '../hrms/model.js'
import { LegalDocument } from '../legal/model.js'
import { KycCase, OnboardingApplication } from '../onboarding/model.js'
import { SiteInstallation } from '../projects/model.js'
import { Site } from '../sites/model.js'
import { WorkTask } from '../tasks/model.js'
import { User } from '../users/model.js'
import { Notification, Task } from '../workflow/model.js'
import { optionalCollection } from './service.js'

async function countIn(candidates: string[], filter: Record<string, unknown>) {
  const col = await optionalCollection(candidates)
  return col ? col.countDocuments(filter) : null
}
async function sumIn(candidates: string[], field: string, filter: Record<string, unknown> = {}) {
  const col = await optionalCollection(candidates)
  if (!col) return null
  const r = await col.aggregate([{ $match: filter }, { $group: { _id: null, s: { $sum: `$${field}` } } }]).toArray()
  return (r[0]?.s as number | undefined) ?? 0
}

export async function staffSummary() {
  const monthAgo = new Date(Date.now() - 30 * DAY)
  const [users, usersPrev, franchises, sites, operational, legal, installs, apps, kyc, claims, broadcasts, wfOpen, workOpen, frPending] = await Promise.all([
    User.countDocuments({ status: 'Active', role: { $ne: 'Franchisee' } }),
    User.countDocuments({ status: 'Active', role: { $ne: 'Franchisee' }, createdAt: { $lt: monthAgo } }),
    Franchise.countDocuments({ status: 'Active' }),
    Site.countDocuments(),
    Site.countDocuments({ operational: true }),
    LegalDocument.countDocuments({ status: 'Under Review' }),
    SiteInstallation.countDocuments({ status: 'Pending Admin Approval' }),
    OnboardingApplication.countDocuments({ status: { $in: ['Under review', 'KYC pending'] } }),
    KycCase.countDocuments({ status: 'Under Verification' }),
    HrmsExpenseClaim.countDocuments({ status: 'Pending' }),
    Broadcast.countDocuments({ status: 'Pending Approval' }),
    Task.countDocuments({ status: { $in: ['Pending', 'In Progress', 'Overdue'] } }),
    WorkTask.countDocuments({ status: { $ne: 'Closed' } }),
    // franchises created from applications wait for the network approval (Admin approvals › Franchises)
    Franchise.countDocuments({ status: 'Pending Approval' }),
  ])
  const complaintsOpen = await countIn(['complaints'], { status: 'Open' })
  const cbrOpen = await countIn(['cbr_records'], { status: { $in: ['Pending Verification', 'Returned for Correction', 'Pending Approval'] } })
  const eodOpen = await countIn(['eod_records'], { status: { $in: ['In Progress', 'Pending Verification', 'Returned for Correction', 'Verified', 'Pending Approval'] } })
  const loadingOpen = await countIn(['cash_loading_records'], { status: { $in: ['Pending Verification', 'Returned for Correction', 'Pending Approval'] } })
  const pendingApprovals = legal + installs + apps + kyc + claims + broadcasts + frPending
  const activities = await AuditLog.find({ category: { $in: ['data', 'workflow'] } }, { at: 1, action: 1, entity: 1, ref: 1, outcome: 1, 'actor.name': 1 }).sort('-at').limit(10).lean()
  return {
    kpis: [
      { key: 'users', title: 'Total Users', value: users, trendPct: usersPrev ? Math.round(((users - usersPrev) / usersPrev) * 1000) / 10 : 0, caption: 'Active employees' },
      { key: 'franchises', title: 'Franchises', value: franchises, caption: 'Active franchise partners' },
      { key: 'approvals', title: 'Pending Approvals', value: pendingApprovals, caption: 'Requires attention' },
      { key: 'complaints', title: 'Open Complaints', value: complaintsOpen, caption: complaintsOpen === null ? 'Complaints module not available' : 'Tickets raised' },
      { key: 'atms', title: 'Total ATMs', value: sites, caption: `${operational} operational` },
      { key: 'tasks', title: 'Active Tasks', value: wfOpen + workOpen, caption: `${workOpen} work items · ${wfOpen} workflow` },
    ],
    approvals: { legal, installations: installs, applications: apps, franchises: frPending, kyc, expenseClaims: claims, broadcasts },
    tickets: [
      { name: 'Complaints', value: complaintsOpen },
      { name: 'CBR', value: cbrOpen },
      { name: 'EOD', value: eodOpen },
      { name: 'Cash Loading', value: loadingOpen },
    ],
    finance: [
      { label: 'Payouts (Total)', amountPaise: await sumIn(['payout_batches'], 'net') },
      { label: 'Security Deposit', amountPaise: await sumIn(['security_deposits', 'sd_records'], 'amountPaise') },
      { label: 'Expense claims approved', amountPaise: (await HrmsExpenseClaim.aggregate([{ $match: { status: 'Approved' } }, { $group: { _id: null, s: { $sum: '$amountPaise' } } }]))[0]?.s ?? 0 },
    ],
    activities: activities.map((a) => ({ at: a.at, activity: `${a.action} · ${a.ref}`, module: a.entity, by: a.actor?.name, status: a.outcome === 'success' ? 'Completed' : 'Failed' })),
    asOf: new Date(),
  }
}

/** Franchisee dashboard: own franchise only. */
export async function franchiseeSummary(frId: string, userId: string) {
  const [fr, sites, operational, legalPending, installs, unread] = await Promise.all([
    Franchise.findOne({ frId }, { frId: 1, name: 1, tier: 1, status: 1, kyc: 1, atms: 1 }).lean(),
    Site.countDocuments({ frId }),
    Site.countDocuments({ frId, operational: true }),
    LegalDocument.countDocuments({ frId, status: { $in: ['Action Required', 'Resubmission Required'] } }),
    SiteInstallation.countDocuments({ frId, status: { $in: ['In Progress', 'Correction Requested', 'Rejected by Admin', 'Reopened'] } }),
    BroadcastDelivery.countDocuments({ userId, readAt: { $exists: false } }),
  ])
  return { franchise: fr, sites, operational, legalActionsPending: legalPending, installationsInProgress: installs, unreadBroadcasts: unread, asOf: new Date() }
}

const TYPE_OF: Record<string, string> = { Onboarding: 'Application', 'Work Management': 'Assignment', Complaint: 'Complaint', EOD: 'EOD', Legal: 'Stage', 'Site Installation': 'Stage', Projects: 'Stage', HRMS: 'Reminder', Broadcast: 'Reminder', Email: 'Reminder' }

/** System notices for the current user (notifications projected to the frontend Notice shape). */
export async function noticesFor(userId: string, opts: { unread?: boolean; limit: number }) {
  const u = await User.findOne({ userId }, { email: 1, employeeId: 1 }).lean()
  const e = u?.employeeId ? await Employee.findOne({ employeeId: u.employeeId }, { email: 1 }).lean() : null
  const filter = { $or: [{ userId }, { to: { $in: [u?.email, e?.email].filter(Boolean) } }], ...(opts.unread ? { read: false } : {}) }
  const [rows, unread] = await Promise.all([Notification.find(filter).sort('-at').limit(opts.limit).lean(), Notification.countDocuments({ ...filter, read: false })])
  return {
    unread,
    items: rows.map((n) => ({ id: n.notificationId, at: n.at, type: /overdue|escalat/i.test(n.text) ? 'Escalation' : /kyc/i.test(n.text) ? 'KYC' : (TYPE_OF[n.module] ?? 'Reminder'), title: n.text.split(':')[0], details: n.text, module: n.module, refId: n.refId, read: n.read })),
  }
}
