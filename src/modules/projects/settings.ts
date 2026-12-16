// Projects / Site Installation rules stored in settings (Site spec §6.2, §8.4, §11, §16):
// completion dependencies per model, mandatory installation stages per model, reminder schedule,
// photo upload rules and the per-employee functional roles (Project / CRM / Onboarding Executive).
import mongoose, { Schema } from 'mongoose'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import { Employee } from '../employees/model.js'
import { DEFAULT_PROJECT_USER_ROLES, type ProjectFunctionalRole } from '../rbac/defaults.js'
import { syncAccessLater } from '../rbac/service.js'
import { COMPLETION_STEPS } from '../sites/model.js'

export const SITE_MODELS = ['FFM', 'SF', 'CRA', 'BM'] as const
export const INSTALL_STAGE_KEYS = ['readiness', 'equipment', 'activation', 'documentation'] as const
export type InstallStageKey = (typeof INSTALL_STAGE_KEYS)[number]
export const PHOTO_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'] as const

export type ProjectSettings = {
  _id: string
  /** Mandatory Site Master completion steps (COMPLETION_STEPS keys): default + optional per-model override. */
  completion: { default: string[]; byModel: Record<string, string[]> }
  /** Mandatory installation stages per model (a stage that is not mandatory never blocks submission). */
  stages: { default: InstallStageKey[]; byModel: Record<string, InstallStageKey[]> }
  /** Task reminders for Site Installation: N days before the due date, and on the due date. */
  reminders: { beforeDueDays: number; onDue: boolean; franchiseReminder: boolean }
  /** Photo rules: allowed file types, max size, max active photos per checklist item, required angles per item. */
  photo: { mimes: string[]; maxSizeKb: number; maxPerItem: number; requiredAngles: Record<string, string[]> }
  /** Functional roles per employee id (never derived from designation). */
  functionalRoles: Record<string, ProjectFunctionalRole[]>
  /** Record-level scope: staff without full Master Data access see only sites assigned to them. */
  scopeAssignedOnly: boolean
  version: number
  updatedBy?: string
  updatedAt?: Date
}

export const DEFAULT_PROJECT_SETTINGS: Omit<ProjectSettings, '_id'> = {
  completion: { default: COMPLETION_STEPS.map((c) => c.key), byModel: {} },
  stages: { default: [...INSTALL_STAGE_KEYS], byModel: {} },
  reminders: { beforeDueDays: 1, onDue: true, franchiseReminder: true },
  photo: { mimes: ['image/jpeg', 'image/png'], maxSizeKb: 10 * 1024, maxPerItem: 10, requiredAngles: {} },
  functionalRoles: DEFAULT_PROJECT_USER_ROLES,
  scopeAssignedOnly: true,
  version: 1,
}

const schema = new Schema<ProjectSettings>(
  {
    _id: String,
    completion: { type: Schema.Types.Mixed },
    stages: { type: Schema.Types.Mixed },
    reminders: { type: Schema.Types.Mixed },
    photo: { type: Schema.Types.Mixed },
    functionalRoles: { type: Schema.Types.Mixed },
    scopeAssignedOnly: Boolean,
    version: { type: Number, default: 1 },
    updatedBy: String,
  },
  { versionKey: false, timestamps: true, minimize: false },
)
export const ProjectSettingsModel = (mongoose.models.ProjectSettings as mongoose.Model<ProjectSettings>) ?? mongoose.model<ProjectSettings>('ProjectSettings', schema, 'project_settings')

/** Stored settings merged over the defaults (a missing block always falls back to today's behaviour). */
export async function getProjectSettings(): Promise<ProjectSettings> {
  const s = await ProjectSettingsModel.findById('default', null, sess()).lean<ProjectSettings>()
  const d = DEFAULT_PROJECT_SETTINGS
  return {
    _id: 'default',
    completion: { ...d.completion, ...(s?.completion ?? {}) },
    stages: { ...d.stages, ...(s?.stages ?? {}) },
    reminders: { ...d.reminders, ...(s?.reminders ?? {}) },
    photo: { ...d.photo, ...(s?.photo ?? {}) },
    functionalRoles: s?.functionalRoles ?? d.functionalRoles,
    scopeAssignedOnly: s?.scopeAssignedOnly ?? d.scopeAssignedOnly,
    version: s?.version ?? 1,
    updatedBy: s?.updatedBy,
    updatedAt: s?.updatedAt,
  }
}

/** Mandatory completion step keys for a model. */
export const completionStepsFor = (s: Pick<ProjectSettings, 'completion'>, model?: string) => {
  const keys = (model && s.completion.byModel[model]?.length ? s.completion.byModel[model] : s.completion.default) ?? []
  const valid = keys.filter((k) => COMPLETION_STEPS.some((c) => c.key === k))
  return valid.length ? valid : COMPLETION_STEPS.map((c) => c.key)
}
/** Mandatory installation stages for a model. */
export const mandatoryStagesFor = (s: Pick<ProjectSettings, 'stages'>, model?: string): InstallStageKey[] =>
  (model && s.stages.byModel[model]?.length ? s.stages.byModel[model] : s.stages.default) ?? [...INSTALL_STAGE_KEYS]

export type SettingsPatch = Partial<Pick<ProjectSettings, 'completion' | 'stages' | 'reminders' | 'photo' | 'scopeAssignedOnly'>>

export async function setProjectSettings(patch: SettingsPatch) {
  return withTransaction(async () => {
    const before = await getProjectSettings()
    const stepKeys = new Set(COMPLETION_STEPS.map((c) => c.key))
    if (patch.completion) {
      for (const keys of [patch.completion.default, ...Object.values(patch.completion.byModel ?? {})]) {
        if (!keys?.length) throw badRequest('At least one mandatory completion step is required', undefined, 'COMPLETION_EMPTY')
        const bad = keys.find((k) => !stepKeys.has(k))
        if (bad) throw badRequest(`Unknown completion step: ${bad}`, undefined, 'INVALID_STEP')
      }
    }
    if (patch.stages) for (const keys of [patch.stages.default, ...Object.values(patch.stages.byModel ?? {})]) if (!keys?.length) throw badRequest('At least one installation stage must be mandatory', undefined, 'STAGES_EMPTY')
    const next = { ...before, ...patch, version: before.version + 1, updatedBy: currentActor().name }
    const { _id: _i, updatedAt: _u, ...doc } = next
    const after = await ProjectSettingsModel.findOneAndUpdate({ _id: 'default' }, doc, { upsert: true, new: true, ...sess() }).lean()
    await audit({ entity: 'ProjectSettings', ref: 'default', action: 'Projects / installation rules changed', before, after })
    return getProjectSettings()
  })
}

/** Assign functional roles to an employee (audited). */
export async function setFunctionalRoles(employeeId: string, roles: ProjectFunctionalRole[]) {
  return withTransaction(async () => {
    const e = await Employee.findOne({ employeeId }, { employeeId: 1, status: 1 }, sess()).lean()
    if (!e) throw badRequest(`Employee ${employeeId} not found`, undefined, 'EMPLOYEE_NOT_FOUND')
    if (e.status !== 'Active' && roles.length) throw badRequest(`Employee ${employeeId} has exited`, undefined, 'EMPLOYEE_EXITED')
    const s = await getProjectSettings()
    const before = s.functionalRoles[employeeId] ?? []
    const functionalRoles = { ...s.functionalRoles, [employeeId]: [...new Set(roles)] }
    if (!roles.length) delete functionalRoles[employeeId]
    const { _id: _i, updatedAt: _u, ...doc } = s
    await ProjectSettingsModel.findOneAndUpdate({ _id: 'default' }, { ...doc, functionalRoles, updatedBy: currentActor().name }, { upsert: true, new: true, ...sess() })
    await audit({ entity: 'ProjectSettings', ref: employeeId, action: 'Project functional roles mapped', before: { roles: before }, after: { roles } })
    await syncAccessLater((st) => st.syncUserFromLegacy(employeeId, `Legacy edit: project functional roles of ${employeeId}`))
    return { employeeId, roles: functionalRoles[employeeId] ?? [] }
  })
}
