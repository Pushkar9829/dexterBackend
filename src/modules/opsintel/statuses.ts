// Common status vocabulary (Operations spec §18). Each module keeps its own stored status values (no rename in the
// database); this maps them onto the common set so lists and reports can show / filter one vocabulary.
//   Draft · Submitted · Pending Verification · Returned for Correction · Verified · Pending Approval · Approved ·
//   Rejected · In Progress · Overdue · Resolved · Closed · Locked
export const COMMON_STATUSES = ['Draft', 'Submitted', 'Pending Verification', 'Returned for Correction', 'Verified', 'Pending Approval', 'Approved', 'Rejected', 'In Progress', 'Overdue', 'Resolved', 'Closed', 'Locked'] as const
export type CommonStatus = (typeof COMMON_STATUSES)[number]

/** Module status → common status. A value missing here maps to itself when it is already a common status. */
export const STATUS_MAP: Record<string, Record<string, CommonStatus>> = {
  // CBR / Cash Loading: "Pending Verification" is the submitted state; Pending Approval means CRM verified it;
  // Approved records are locked (separate flag) → Locked.
  CBR: { Draft: 'Draft', 'Pending Verification': 'Submitted', 'Returned for Correction': 'Returned for Correction', 'Pending Approval': 'Verified', Approved: 'Locked', Rejected: 'Rejected' },
  'Cash Loading': { Draft: 'Draft', 'Pending Verification': 'Submitted', 'Returned for Correction': 'Returned for Correction', 'Pending Approval': 'Verified', Approved: 'Locked', Rejected: 'Rejected' },
  ALF: { Draft: 'Draft', Submitted: 'Submitted', Verified: 'Verified', Approved: 'Approved', Recovered: 'Resolved', Closed: 'Closed', Rejected: 'Rejected' },
  EOD: { 'In Progress': 'In Progress', 'Pending Verification': 'Pending Verification', 'Returned for Correction': 'Returned for Correction', Verified: 'Verified', 'Pending Approval': 'Pending Approval', Locked: 'Locked', Rejected: 'Rejected' },
  'WLA Statement': { 'Pending Verification': 'Pending Verification', Accepted: 'Verified', Processed: 'Closed', Returned: 'Returned for Correction', Rejected: 'Rejected', Replaced: 'Closed', Withdrawn: 'Closed' },
  'TDS Letter': { Active: 'Approved', Superseded: 'Closed', Withdrawn: 'Closed' },
  'Transaction Data': { 'Pending Verification': 'Pending Verification', Verified: 'Verified', Rejected: 'Rejected' },
  'Chargeback Dispute': {
    'Awaiting Franchise Response': 'In Progress', Escalated: 'Overdue', 'Evidence Submitted': 'Pending Verification', 'Evidence Verified': 'Verified', 'Pending Approval': 'Pending Approval', Approved: 'Approved', 'Submitted to Bank': 'In Progress', Closed: 'Closed',
  },
  'Field Transaction Dispute': { Draft: 'Draft', 'Pending Verification': 'Pending Verification', 'Returned for Correction': 'Returned for Correction', Verified: 'Verified', Processed: 'In Progress', 'Pending Approval': 'Pending Approval', 'Sent to Bank': 'In Progress', Closed: 'Closed', Rejected: 'Rejected' },
  Complaint: { Open: 'In Progress', Resolved: 'Resolved', Closed: 'Closed' },
}

/** Common status of a module's stored status (locked CBR / Cash Loading records are Locked). */
export function statusGroupOf(module: string, status: string | undefined, opts: { locked?: boolean } = {}): CommonStatus | '' {
  if (!status) return ''
  if (opts.locked) return 'Locked'
  const hit = STATUS_MAP[module]?.[status]
  if (hit) return hit
  return (COMMON_STATUSES as readonly string[]).includes(status) ? (status as CommonStatus) : 'In Progress'
}

/** Stored values of a module that map to a common status (for list filters: ?commonStatus=Verified). */
export function statusesFor(module: string, common: CommonStatus): string[] {
  const m = STATUS_MAP[module] ?? {}
  const out = Object.entries(m).filter(([, c]) => c === common).map(([s]) => s)
  return out.length ? out : [common]
}
