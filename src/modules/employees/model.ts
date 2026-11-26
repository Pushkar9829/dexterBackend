import mongoose, { Schema } from 'mongoose'

/** Organisation hierarchy used by the workflow engine (frontend data/workflow.ts Employee). */
export type EmployeeDoc = {
  employeeId: string
  name: string
  email: string
  mobile?: string
  designation: string
  department: string
  reportsTo?: string
  status: 'Active' | 'Exited'
  replacedBy?: string
  exitedAt?: Date
  exitReason?: string
  userId?: string
  emailHistory: { email: string; from: string; to?: string }[]
  reportsToHistory: { from?: string; to?: string; at: Date; by: string; reason?: string }[]
  createdAt: Date
  updatedAt: Date
}

const EmployeeSchema = new Schema<EmployeeDoc>(
  {
    employeeId: { type: String, required: true, unique: true },
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    mobile: String,
    designation: { type: String, required: true },
    department: { type: String, required: true, index: true },
    reportsTo: { type: String, index: true },
    status: { type: String, enum: ['Active', 'Exited'], default: 'Active', index: true },
    replacedBy: String,
    exitedAt: Date,
    exitReason: String,
    userId: { type: String, index: true, sparse: true },
    emailHistory: [{ _id: false, email: String, from: String, to: String }],
    reportsToHistory: [{ _id: false, from: String, to: String, at: Date, by: String, reason: String }],
  },
  { versionKey: false, timestamps: true },
)
export const Employee = mongoose.model<EmployeeDoc>('Employee', EmployeeSchema)
