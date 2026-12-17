import mongoose, { Schema } from 'mongoose'

// Work Management tasks (frontend data/tasks.ts, tasksCommand.ts). Separate from the workflow engine's
// system tasks (collection "tasks"); these are manual / routine work items with SLA, evidence and approval.

export const TASK_PRIORITIES = ['Critical', 'High', 'Medium', 'Low'] as const
export const TASK_STATUSES = ['New', 'Assigned', 'In Progress', 'Pending Approval', 'Waiting/Blocked', 'Closed'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]
export const DEPTS = ['Sales', 'Franchise', 'Verification', 'Finance', 'Legal', 'Operations', 'Projects', 'Support'] as const
export const REGIONS = ['West', 'North', 'South', 'East'] as const
export const TASK_KINDS = ['Ad-hoc', 'Daily Routine', 'Monthly'] as const
export type PersonRef = { employeeId?: string; name: string }
export type WorkTaskDoc = {
  taskId: string
  title: string
  description: string
  expectedOutcome: string
  priority: (typeof TASK_PRIORITIES)[number]
  status: TaskStatus
  /** Masters: 'departments' (admin-editable; DEPTS is part of its seed). */
  department: string
  region: (typeof REGIONS)[number]
  kind: (typeof TASK_KINDS)[number]
  source: string
  entityId?: string
  entityLabel: string
  assignee?: PersonRef
  owner: PersonRef & { userId: string }
  reviewer?: PersonRef
  approver?: PersonRef
  tatHours: number
  dueAt: Date
  closedAt?: Date
  parentId?: string
  subtask: boolean
  depLabel?: string
  blockedBy: string[]
  approved: boolean
  evidence: { evId: string; name: string; fileId?: string; type: string; size: number; label: string; by: string; at: Date; verified: boolean; verifiedBy?: string }[]
  comments: { commentId: string; by: string; byUserId: string; role: string; at: Date; text: string; mentions: string[] }[]
  audit: { at: Date; kind: string; title: string; detail: string; by: string }[]
  createdAt: Date
  updatedAt: Date
}
const Person = () => new Schema({ employeeId: String, name: String }, { _id: false })
const WorkTaskSchema = new Schema<WorkTaskDoc>(
  {
    taskId: { type: String, required: true, unique: true },
    title: { type: String, required: true },
    description: String,
    expectedOutcome: String,
    priority: { type: String, enum: TASK_PRIORITIES, default: 'Medium', index: true },
    status: { type: String, enum: TASK_STATUSES, required: true, index: true },
    department: { type: String, index: true },
    region: { type: String, enum: REGIONS, index: true },
    kind: { type: String, enum: TASK_KINDS, default: 'Ad-hoc' },
    source: { type: String, default: 'Manual' },
    entityId: { type: String, index: true },
    entityLabel: String,
    assignee: Person(),
    owner: new Schema({ employeeId: String, name: String, userId: String }, { _id: false }),
    reviewer: Person(),
    approver: Person(),
    tatHours: Number,
    dueAt: { type: Date, index: true },
    closedAt: Date,
    parentId: { type: String, index: true },
    subtask: { type: Boolean, default: false },
    depLabel: String,
    blockedBy: [String],
    approved: { type: Boolean, default: false },
    evidence: [{ _id: false, evId: String, name: String, fileId: String, type: { type: String }, size: Number, label: String, by: String, at: Date, verified: Boolean, verifiedBy: String }],
    comments: [{ _id: false, commentId: String, by: String, byUserId: String, role: String, at: Date, text: String, mentions: [String] }],
    audit: [{ _id: false, at: Date, kind: String, title: String, detail: String, by: String }],
  },
  { versionKey: false, timestamps: true },
)
WorkTaskSchema.index({ 'assignee.employeeId': 1, status: 1 })
WorkTaskSchema.index({ 'approver.employeeId': 1, status: 1 })
export const WorkTask = mongoose.model<WorkTaskDoc>('WorkTask', WorkTaskSchema, 'work_tasks')
