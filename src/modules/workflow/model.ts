import mongoose, { Schema } from 'mongoose'

export const WF_MODULES = ['Operations', 'CBR', 'Cash Loading', 'ALF', 'EOD', 'WLA Statement', 'TDS Letter', 'Transaction Data', 'Postal & Courier', 'Reconciliation', 'Complaint', 'Projects', 'Site Installation', 'Onboarding', 'Legal', 'Finance', 'Work Management', 'Reports & MIS', 'HRMS', 'Franchise', 'Master Data'] as const
export type WfModule = (typeof WF_MODULES)[number]
export const WF_EVENTS = ['Submit', 'Verify', 'Approve', 'Reject', 'Return', 'Pending', 'Due', 'Overdue', 'Assign', 'Close'] as const
export type WfEvent = (typeof WF_EVENTS)[number]
export const PRIORITIES = ['Low', 'Medium', 'High', 'Critical'] as const
export type Priority = (typeof PRIORITIES)[number]
export const TEMPLATE_TO = ['Assigned Employee', 'Hierarchy L1', 'Hierarchy L2', 'Hierarchy L3', 'Approver', 'Franchise'] as const
export const TEMPLATE_TIMING = ['Immediate', 'Before due date', 'On due date', 'After overdue', 'Scheduled'] as const
export const TEMPLATE_VARS = ['{Module_Name}', '{Record_ID}', '{Site_ID}', '{ATM_ID}', '{Site_LOI_Number}', '{Franchise_Name}', '{Employee_Name}', '{Assigned_To}', '{Approver_Name}', '{Submission_Date}', '{Due_Date}', '{Pending_Days}', '{Current_Status}', '{Pending_Action}', '{Escalation_Level}', '{Portal_Link}', '{Task_ID}', '{Task_Title}', '{Escalation_Designation}', '{Escalated_By}', '{Escalation_Reason}', '{Email_Subject}']

// ── Email templates (versioned) ──
export type TemplateVersion = { version: number; at: Date; by: string; subject: string; body: string; to: string; cc: string[]; bcc: string[]; note?: string }
export type EmailTemplateDoc = {
  code: string
  name: string
  module: WfModule
  event: WfEvent
  subject: string
  body: string
  to: (typeof TEMPLATE_TO)[number]
  cc: string[]
  bcc: string[]
  escalationLevel: number
  timing: (typeof TEMPLATE_TIMING)[number]
  reminderEveryHours: number
  /** Extra To recipients: e-mail addresses or employee ids (EMP-…). */
  toList?: string[]
  /** Hierarchy-based CC: Assigned Employee / Hierarchy L1–L3 / Approver / Franchise resolved per record. */
  ccRoles?: string[]
  /** Also send the alert as a mobile push to the recipients' devices (default on). */
  push?: boolean
  version: number
  status: 'Active' | 'Inactive'
  history: TemplateVersion[]
  updatedBy?: string
}
const TemplateSchema = new Schema<EmailTemplateDoc>(
  {
    code: { type: String, required: true, unique: true, uppercase: true, trim: true },
    name: { type: String, required: true },
    module: { type: String, enum: WF_MODULES, required: true },
    event: { type: String, enum: WF_EVENTS, required: true },
    subject: { type: String, required: true },
    body: { type: String, required: true },
    to: { type: String, enum: TEMPLATE_TO, required: true },
    cc: { type: [String], default: [] },
    bcc: { type: [String], default: [] },
    escalationLevel: { type: Number, min: 0, max: 5, default: 1 },
    timing: { type: String, enum: TEMPLATE_TIMING, default: 'Immediate' },
    reminderEveryHours: { type: Number, default: 24 },
    toList: { type: [String], default: [] },
    ccRoles: { type: [String], default: [] },
    push: { type: Boolean, default: true },
    version: { type: Number, default: 1 },
    status: { type: String, enum: ['Active', 'Inactive'], default: 'Active' },
    history: [{ _id: false, version: Number, at: Date, by: String, subject: String, body: String, to: String, cc: [String], bcc: [String], note: String }],
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
TemplateSchema.index({ module: 1, event: 1, status: 1 })
export const EmailTemplate = mongoose.model<EmailTemplateDoc>('EmailTemplate', TemplateSchema)

// ── Tasks ──
export const TASK_STATUSES = ['Pending', 'In Progress', 'Completed', 'Overdue', 'Cancelled'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]
export type TaskDoc = {
  taskId: string
  module: WfModule
  refId: string
  siteId?: string
  atmId?: string
  frId?: string
  title: string
  assignedTo: string // employee id
  assignedBy: string
  createdAt: Date
  dueAt: Date
  priority: Priority
  status: TaskStatus
  escalationLevel: number
  remarks?: string
  completedAt?: Date
  emailRefs: string[]
  history: { at: Date; by: string; text: string }[]
}
const TaskSchema = new Schema<TaskDoc>(
  {
    taskId: { type: String, required: true, unique: true },
    module: { type: String, enum: WF_MODULES, required: true, index: true },
    refId: { type: String, required: true, index: true },
    siteId: String,
    atmId: String,
    frId: { type: String, index: true },
    title: { type: String, required: true },
    assignedTo: { type: String, required: true, index: true },
    assignedBy: String,
    createdAt: { type: Date, default: () => new Date() },
    dueAt: { type: Date, required: true, index: true },
    priority: { type: String, enum: PRIORITIES, default: 'Medium' },
    status: { type: String, enum: TASK_STATUSES, default: 'Pending', index: true },
    escalationLevel: { type: Number, default: 1 },
    remarks: String,
    completedAt: Date,
    emailRefs: { type: [String], default: [] },
    history: [{ _id: false, at: Date, by: String, text: String }],
  },
  { versionKey: false },
)
export const Task = mongoose.model<TaskDoc>('Task', TaskSchema)

// ── Email log ──
export type EmailLogDoc = {
  emailId: string
  at: Date
  templateCode: string
  templateVersion: number
  module: string
  refId: string
  event: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  body: string
  status: 'Sent' | 'Failed' | 'Pending'
  provider?: string
  providerId?: string
  error?: string
  taskId?: string
}
const EmailLogSchema = new Schema<EmailLogDoc>(
  {
    emailId: { type: String, required: true, unique: true },
    at: { type: Date, default: () => new Date(), index: true },
    templateCode: String,
    templateVersion: Number,
    module: { type: String, index: true },
    refId: { type: String, index: true },
    event: String,
    to: [String],
    cc: [String],
    bcc: [String],
    subject: String,
    body: String,
    status: { type: String, enum: ['Sent', 'Failed', 'Pending'], default: 'Pending' },
    provider: String,
    providerId: String,
    error: String,
    taskId: String,
  },
  { versionKey: false },
)
export const EmailLog = mongoose.model<EmailLogDoc>('EmailLog', EmailLogSchema, 'email_log')

// ── In-app notifications ──
export type NotificationDoc = { notificationId: string; at: Date; to: string; userId?: string; channel: 'In-app' | 'Mobile push' | 'Email'; module: string; refId: string; text: string; read: boolean; readAt?: Date }
const NotificationSchema = new Schema<NotificationDoc>(
  {
    notificationId: { type: String, required: true, unique: true },
    at: { type: Date, default: () => new Date(), index: true },
    to: { type: String, index: true }, // email address of the recipient
    userId: { type: String, index: true },
    channel: { type: String, enum: ['In-app', 'Mobile push', 'Email'], default: 'In-app' },
    module: String,
    refId: String,
    text: String,
    read: { type: Boolean, default: false },
    readAt: Date,
  },
  { versionKey: false },
)
export const Notification = mongoose.model<NotificationDoc>('Notification', NotificationSchema)

// ── Escalation rules + module owners (workflow config singleton) ──
export type EscalationRule = { module: string; level: number; designation: string; afterHours: number }
export type WorkflowConfigDoc = { _id: string; escalation: EscalationRule[]; moduleOwners: Record<string, string>; approverEmployeeId: string; updatedBy?: string }
const WorkflowConfigSchema = new Schema<WorkflowConfigDoc>(
  {
    _id: { type: String, default: 'default' },
    escalation: [{ _id: false, module: String, level: Number, designation: String, afterHours: Number }],
    moduleOwners: { type: Schema.Types.Mixed, default: {} },
    approverEmployeeId: { type: String, default: 'EMP-002' },
    updatedBy: String,
  },
  { versionKey: false, minimize: false, timestamps: true },
)
export const WorkflowConfig = mongoose.model<WorkflowConfigDoc>('WorkflowConfig', WorkflowConfigSchema, 'workflow_config')
