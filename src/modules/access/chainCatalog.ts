// Approval chains (RBAC phase 5) — the registry of every workflow whose steps are routed through a configurable chain.
//
// A chain = ordered steps. Each step is bound to one workflow transition ("binding", e.g. CBR Approve). The DEFAULT
// steps reproduce today's rule exactly: no role list, `alternatively` = the catalogue key · action(s) of the route
// guard the transition uses today (so the new engine answers like the phase-4 grants, which have parity with legacy),
// maker-checker on where the code has a maker-checker check. The Super Admin may then name roles (incl. custom roles),
// add sign-offs (multi-sign bindings only: several steps on one binding = several approvers before the transition
// runs), amount thresholds (chains with an amount only) and notification recipients. See docs/approval-chains.md.
import type { SectionKey } from './catalog.js'
import type { ChainAlt, ChainStep } from './model.js'

export type ChainBinding = {
  /** Transition name used by the code (the step's `step`). */
  step: string
  label: string
  /** Today's rule (documentation + UI). */
  legacy: string
  /** Default "alternatively" list = today's route guard (any of). */
  alternatively: ChainAlt[]
  /** The workflow code has a maker-checker check here — kept in every mode, the toggle cannot switch it off. */
  builtInMakerChecker: boolean
  /** The route has the record before the transition: extra sign-offs / thresholds can be configured. */
  multiSign?: boolean
  /** Baseline (global) action right also required on the `alternatively` path (legacy ceiling, when the ceiling is on). */
  ceiling?: string
}
export type ChainDef = {
  key: string
  section: SectionKey
  /** Catalogue key of the owning module. */
  module: string
  label: string
  description: string
  /** Amount of the record the thresholds compare with (null = no thresholds). */
  amount: string | null
  /** Users with the own-franchise data scope never act on staff steps (data-scope rule, unchanged). */
  staffOnly: boolean
  bindings: ChainBinding[]
  /**
   * Today's rule is a login-role list stored as data with its own editor (Finance approval chain, PVC policy —
   * approval-chains.md §6). The default steps take their role lists from that store at run time (default = exactly
   * today's data, no copy): the chain is NOT seeded and follows the store until the Super Admin saves it. Eligibility
   * is the role list (∪ alternatively) only — the Super Admin acts only when listed, as today.
   */
  legacyRoles?: { store: 'finance.approval-chain'; register: string } | { store: 'legal.pvc-policy' }
}

const A = (key: string, ...actions: string[]): ChainAlt[] => actions.map((action) => ({ key, action }))
const b = (step: string, label: string, legacy: string, alternatively: ChainAlt[], builtInMakerChecker: boolean, extra: Partial<ChainBinding> = {}): ChainBinding => ({ step, label, legacy, alternatively, builtInMakerChecker, ...extra })

const cash = (kind: 'cbr' | 'cash-loading', label: string): ChainDef => ({
  key: `ops.${kind}.record`,
  section: 'operations',
  module: `ops.${kind}`,
  label: `${label} record`,
  description: `Franchise / CRM submit → CRM verify (or submit for approval) → Admin approve → locked.`,
  amount: 'amountPaise',
  staffOnly: true,
  bindings: [
    b('Submit', 'Submit (on behalf of the franchise)', `requireOps('${label}', Submit | Create) — staff submit; the franchise submits its own record under Submit`, A(`ops.${kind}`, 'Submit', 'Create'), false),
    b('Verify', 'CRM verify / submit for approval', `requireOps('${label}', Verify); maker ≠ verifier`, A(`ops.${kind}`, 'Verify'), true),
    b('Approve', 'Admin approval', `requireOps('${label}', Approve); approver ≠ maker / verifier`, A(`ops.${kind}`, 'Approve'), true, { multiSign: true }),
  ],
})
const eod = (kind: 'routine-eod' | 'cash-audit-eod', label: string): ChainDef => ({
  key: `ops.${kind}.request`,
  section: 'operations',
  module: `ops.${kind}`,
  label: `${label} request`,
  description: 'Franchise / CRM request → CRM verify (docket) → vault events → cash acknowledged → Admin approve → locked.',
  amount: null,
  staffOnly: true,
  bindings: [
    b('Verify', 'CRM verify (docket)', `assertOps('${label}', Verify); maker ≠ verifier`, A(`ops.${kind}`, 'Verify'), true),
    b('Approve', 'Admin approval', `assertOps('${label}', Approve); approver ≠ maker / verifier`, A(`ops.${kind}`, 'Approve'), true),
  ],
})

/** Finance two-stage registers (finance_approval_chain): Submitted → Finance verification → final approval. */
const financeApproval = (register: string, module: string, label: string, extra = ''): ChainDef => ({
  key: `finance.approval.${register}`,
  section: 'finance',
  module,
  label: `${label} — Finance approval chain`,
  description: `Submitted → Finance verification → final approval${extra}. Maker, verifier and approver are three different people.`,
  amount: null,
  staffOnly: true,
  legacyRoles: { store: 'finance.approval-chain', register },
  bindings: [
    b('Verify', 'Finance verification', `finance_approval_chain ${register}.verify (stored login roles; default Finance Team); verifier ≠ maker`, [], true),
    b('Approve', 'Final approval', `finance_approval_chain ${register}.approve (stored login roles; default Super Admin, Admin); approver ≠ maker / verifier`, [], true),
  ],
})

export const CHAIN_DEFS: ChainDef[] = [
  cash('cbr', 'CBR'),
  cash('cash-loading', 'Cash Loading'),
  eod('routine-eod', 'Routine EOD'),
  eod('cash-audit-eod', 'Cash Audit EOD'),
  {
    key: 'ops.monthly-eod.month',
    section: 'operations',
    module: 'ops.monthly-eod',
    label: 'Monthly EOD (site · month)',
    description: 'Reconcile → verify (no mismatch days) → approve.',
    amount: null,
    staffOnly: true,
    bindings: [
      b('Verify', 'Verify month', "requireOps('Monthly EOD', Verify); verifier did no correction", A('ops.monthly-eod', 'Verify'), true),
      b('Approve', 'Approve month', "requireOps('Monthly EOD', Approve); approver ≠ verifier", A('ops.monthly-eod', 'Approve'), true),
    ],
  },
  {
    key: 'ops.alf.request',
    section: 'operations',
    module: 'ops.alf',
    label: 'ALF register (advance)',
    description: 'Franchise / staff request → verify → approve & disburse → recoveries → close.',
    amount: 'requestedAmountPaise',
    staffOnly: true,
    bindings: [
      b('Verify', 'Verify', "requireOps('ALF', Verify | Review); maker ≠ verifier", A('ops.alf', 'Verify', 'Review'), true),
      b('Approve', 'Approve & disburse', "requireOps('ALF', Approve); approver ≠ maker / verifier", A('ops.alf', 'Approve'), true, { multiSign: true }),
    ],
  },
  {
    key: 'ops.forecasting.cash',
    section: 'operations',
    module: 'ops.forecasting',
    label: 'BM / SF cash forecast',
    description: 'Prepared and submitted (Analyze) → approve / reject (bulk). The preparer is skipped (maker-checker).',
    amount: null,
    staffOnly: true,
    bindings: [b('Approve', 'Approve / reject', "requireOps('Forecasting', Approve); the preparer is skipped", A('ops.forecasting', 'Approve'), true)],
  },
  {
    key: 'ops.forecasting.alf',
    section: 'operations',
    module: 'ops.forecasting',
    label: 'ALF forecast',
    description: 'Submitted → approve / reject / reverse (bulk). The preparer is skipped on approve / reject.',
    amount: null,
    staffOnly: true,
    bindings: [b('Approve', 'Approve / reject / reverse', "requireOps('Forecasting', Approve)", A('ops.forecasting', 'Approve'), true)],
  },
  {
    key: 'ops.field-dispute.case',
    section: 'operations',
    module: 'ops.field-dispute',
    label: 'Failed transaction dispute',
    description: 'Raise → verify → process → approve → sent to bank → resolved → closed.',
    amount: 'amountPaise',
    staffOnly: true,
    bindings: [
      b('Verify', 'Verify', "opsGuard('Field Transaction Dispute', Verify); maker ≠ verifier", A('ops.field-dispute', 'Verify'), true),
      b('Process', 'Process', "opsGuard(…, Process); processor ≠ maker / verifier", A('ops.field-dispute', 'Process'), true),
      b('Approve', 'Approve', 'opsGuard(…, Approve); approver ≠ every earlier actor', A('ops.field-dispute', 'Approve'), true, { multiSign: true }),
    ],
  },
  {
    key: 'ops.chargeback.case',
    section: 'operations',
    module: 'ops.chargeback',
    label: 'Charge back dispute',
    description: 'Intake → data verified → franchise evidence → evidence check → financial review → approve → bank.',
    amount: 'disputeAmountPaise',
    staffOnly: true,
    bindings: [
      b('Review', 'Financial review', "opsGuard('Chargeback Dispute', Review); reviewer ≠ importer / evidence checker", A('ops.chargeback', 'Review'), true),
      b('Approve', 'Approve (or send back)', 'opsGuard(…, Approve); approver ≠ every earlier actor', A('ops.chargeback', 'Approve'), true, { multiSign: true }),
    ],
  },
  {
    key: 'ops.complaints.crm-check',
    section: 'operations',
    module: 'ops.complaints',
    label: 'Complaint — CRM check of the resolution',
    description: 'Operations resolves → CRM verifies (closed) or returns. Engineers in the assigned-only queue never verify.',
    amount: null,
    staffOnly: true,
    bindings: [b('Verify', 'CRM verify / close', "complaintGuard('verify') = Complaint · Verify; verifier ≠ resolver", A('ops.complaints', 'Verify'), true)],
  },
  {
    key: 'ops.penalty.decision',
    section: 'operations',
    module: 'ops.penalty',
    label: 'Non-TXN penalty decision',
    description: 'Operations enters the amount (Process) → Finance review (advisory) → approve / reject (bulk).',
    amount: null,
    staffOnly: true,
    bindings: [b('Approve', 'Approve / reject', "opsGuard('Penalty', Approve); decider ≠ amount maker", A('ops.penalty', 'Approve'), true)],
  },
  {
    key: 'ops.wla-indent.indent',
    section: 'operations',
    module: 'ops.wla-indent',
    label: 'Axis indent',
    description: 'Raise → review (advisory) → approve → issue / withdraw.',
    amount: 'indentAmountPaise',
    staffOnly: true,
    bindings: [
      b('Review', 'Review', "opsGuard('WLA Indent', Review) — advisory, not a gate", A('ops.wla-indent', 'Review'), false),
      b('Approve', 'Approve', 'opsGuard(…, Approve); approver ≠ creator / submitter', A('ops.wla-indent', 'Approve'), true, { multiSign: true }),
    ],
  },
  {
    key: 'ops.postal.outward',
    section: 'operations',
    module: 'ops.postal',
    label: 'Outward dak approval',
    description: 'Dispatch recorded → admin approval.',
    amount: null,
    staffOnly: true,
    bindings: [b('Approve', 'Admin approval', "opsGuard('Postal / Courier', Control); approver ≠ dispatcher", A('ops.postal', 'Control'), true, { multiSign: true })],
  },
  {
    key: 'projects.site-closure.fnf',
    section: 'projects',
    module: 'projects.site-closure',
    label: 'Site closure & FNF — final approval',
    description: 'Initiate → checklist → FNF → payment → request approval → final approval (site closed).',
    amount: 'fnf.netPaise',
    staffOnly: true,
    bindings: [b('Approve', 'Final approval', "requireAccess('projects.site-closure', Approve) [Super Admin, Admin]; approver ≠ initiator / FNF / payment / requester", A('projects.site-closure', 'Approve'), true, { multiSign: true })],
  },
  {
    key: 'hr.expenses.claim',
    section: 'hr',
    module: 'hr.expenses',
    label: 'HRMS expense claim',
    description: 'Submitted → Senior → HR → Admin → Finance → approved. Nobody signs two stages; the claimant never signs.',
    amount: 'amountPaise',
    staffOnly: true,
    bindings: [
      b('Senior', 'Senior manager', "requireRight('HRMS', Approve)", A('hr.attendance', 'Approve'), true),
      b('HR', 'HR', "requireRight('HRMS', Approve)", A('hr.attendance', 'Approve'), true),
      b('Admin', 'Admin', "HRMS Approve + hr.expense-admin-stage · Approve [Super Admin, Admin]", A('hr.expense-admin-stage', 'Approve'), true),
      b('Finance', 'Finance', "HRMS Approve + hr.expense-finance-stage · Approve [Super Admin, Admin, Finance Team]", A('hr.expense-finance-stage', 'Approve'), true),
    ],
  },
  {
    key: 'finance.payouts.batch',
    section: 'finance',
    module: 'finance.payouts',
    label: 'Monthly payout batch',
    description: 'Maker builds / submits the batch → checker approves (or rejects) → release (bank file).',
    amount: null,
    staffOnly: true,
    bindings: [
      b('Submit', 'Submit for approval', 'finance.payouts · Edit [SA, Admin, Sub-Admin, Finance] + baseline Edit', A('finance.payouts', 'Edit'), false, { ceiling: 'Edit' }),
      b('Approve', 'Approve / reject', 'finance.payouts · Approve [SA, Admin, Finance] + baseline Approve; checker ≠ maker / submitter', A('finance.payouts', 'Approve'), true, { ceiling: 'Approve', multiSign: true }),
      b('Release', 'Release (bank file)', 'finance.payouts · Approve + baseline Approve; releaser ≠ maker / submitter', A('finance.payouts', 'Approve'), true, { ceiling: 'Approve' }),
    ],
  },
  financeApproval('security-deposits', 'finance.sd', 'Security Deposit', ' (also the SD refund approval)'),
  financeApproval('clf', 'finance.clf', 'Cash Loading Funds (CLF)'),
  financeApproval('gst-invoices', 'finance.gst', 'GST invoices'),
  {
    key: 'legal.pvc.policy',
    section: 'legal',
    module: 'legal.pvc',
    label: 'PVC certificate — PVC policy roles',
    description: 'Submitted → verify (or reject) → final approval → locked. Modification requests: verifier or approver. Overrides / waivers: override roles.',
    amount: null,
    staffOnly: true,
    legacyRoles: { store: 'legal.pvc-policy' },
    bindings: [
      b('Verify', 'Verify (start / verify / reject)', 'PVC policy verifierRoles (stored login roles; default Legal Team); verifier ≠ submitter', [], true),
      b('Approve', 'Final approval', 'PVC policy approverRoles (default Super Admin, Admin, Project Head); approver ≠ submitter / verifier', [], true),
      b('Override', 'Override / waiver (grant, revoke)', 'PVC policy overrideRoles (default Super Admin, Admin)', [], false),
    ],
  },
]

export const chainDef = (key: string) => CHAIN_DEFS.find((c) => c.key === key)

/**
 * Exactly today's behaviour: one step per binding, today's guard as `alternatively`, today's maker-checker. Chains
 * with `legacyRoles` pass the stored role lists per binding (chains.ts defaultStepsOf reads them).
 */
export function defaultSteps(def: ChainDef, roleLists?: Record<string, string[]>): ChainStep[] {
  return def.bindings.map((x) => ({
    id: `${def.key}:${x.step}`.replace(/[^a-z0-9]+/gi, '-').toLowerCase(),
    step: x.step,
    label: x.label,
    roleKeys: [...new Set(roleLists?.[x.step] ?? [])],
    alternatively: x.alternatively.map((a) => ({ ...a })),
    minDistinctFromPrevious: x.builtInMakerChecker,
    minAmountPaise: null,
    notify: { roles: [], levels: [] },
  }))
}
/** Static defaults of the seeded chains (the `legacyRoles` chains are not seeded: their default is read at run time). */
export const defaultChains = (): Record<string, ChainStep[]> => Object.fromEntries(CHAIN_DEFS.filter((d) => !d.legacyRoles).map((d) => [d.key, defaultSteps(d)]))
