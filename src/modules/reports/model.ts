import mongoose, { Schema } from 'mongoose'
import { softDeletePlugin, type SoftDeleteFields } from '../../db/softDelete.js'

// Reports hub (frontend data/reportsHub.ts), financial report sheets (reportsFinancial.ts, reportsDlr.ts).

/** Financial report sheets — imported Excel sheets stored as typed string cells (per the frontend). */
export const SHEETS = ['bs', 'axis-icd', 'clf', 'sd', 'ffm-eod', 'overage-deposit', 'dlr2', 'dlr3'] as const
export type SheetId = (typeof SHEETS)[number]
export const SHEET_NAMES: Record<SheetId, string> = { bs: 'BS', 'axis-icd': 'Axis & ICD', clf: 'CLF', sd: 'SD', 'ffm-eod': 'FFM EOD', 'overage-deposit': 'Overage deposit', dlr2: 'DLR2', dlr3: 'DLR3' }
export type SheetRowDoc = {
  sheet: SheetId
  rowId: string
  atmId?: string
  siteId?: string
  frId?: string
  data: Record<string, string>
  version: number
  history: { version: number; at: Date; by: string; changes: { key: string; before: string; after: string }[] }[]
  createdBy: string
  updatedBy?: string
  createdAt: Date
  updatedAt: Date
}
const SheetRowSchema = new Schema<SheetRowDoc>(
  {
    sheet: { type: String, enum: SHEETS, required: true },
    rowId: { type: String, required: true },
    atmId: { type: String, index: true },
    siteId: String,
    frId: { type: String, index: true },
    data: { type: Schema.Types.Mixed, default: {} },
    version: { type: Number, default: 1 },
    history: [{ _id: false, version: Number, at: Date, by: String, changes: [{ _id: false, key: String, before: String, after: String }] }],
    createdBy: String,
    updatedBy: String,
  },
  { versionKey: false, timestamps: true, minimize: false },
)
SheetRowSchema.index({ sheet: 1, rowId: 1 }, { unique: true })
SheetRowSchema.plugin(softDeletePlugin)
export const ReportSheetRow = mongoose.model<SheetRowDoc & SoftDeleteFields>('ReportSheetRow', SheetRowSchema, 'report_sheet_rows')

export type SavedViewDoc = { viewId: string; name: string; reportId: string; category: string; range: string; query: string; ownerUserId: string; by: string; createdAt: Date }
const SavedViewSchema = new Schema<SavedViewDoc>({ viewId: { type: String, unique: true }, name: String, reportId: String, category: String, range: String, query: String, ownerUserId: { type: String, index: true }, by: String }, { versionKey: false, timestamps: true })
export const ReportSavedView = mongoose.model<SavedViewDoc>('ReportSavedView', SavedViewSchema, 'report_saved_views')

export type ScheduleDoc = { scheduleId: string; reportId: string; frequency: 'Daily' | 'Weekly' | 'Monthly'; time: string; recipients: string[]; format: '.csv' | '.xlsx'; active: boolean; createdBy: string; createdByName: string; lastRunAt?: Date; lastRunRows?: number; createdAt: Date; updatedAt: Date }
const ScheduleSchema = new Schema<ScheduleDoc>({ scheduleId: { type: String, unique: true }, reportId: String, frequency: { type: String, enum: ['Daily', 'Weekly', 'Monthly'] }, time: String, recipients: [String], format: { type: String, enum: ['.csv', '.xlsx'], default: '.csv' }, active: { type: Boolean, default: true }, createdBy: String, createdByName: String, lastRunAt: Date, lastRunRows: Number }, { versionKey: false, timestamps: true })
ScheduleSchema.plugin(softDeletePlugin)
export const ReportSchedule = mongoose.model<ScheduleDoc & SoftDeleteFields>('ReportSchedule', ScheduleSchema, 'report_schedules')
