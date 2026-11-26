import mongoose, { Schema } from 'mongoose'
import { ACTIONS, APP_MODULES, DATA_SCOPES, MASTER_ACCESS_LEVELS, ROLES, type Action, type AppModule, type DataScope, type MasterAccess, type Role } from '../../config/constants.js'

/** One document per role: global action rights (the ceiling), Master Data access and data scope. */
export type RoleDefDoc = { role: Role; actions: Action[]; masterAccess: MasterAccess; dataScope: DataScope; system: boolean; updatedBy?: string; updatedAt?: Date }
const RoleDefSchema = new Schema<RoleDefDoc>(
  {
    role: { type: String, enum: ROLES, required: true, unique: true },
    actions: [{ type: String, enum: ACTIONS }],
    masterAccess: { type: String, enum: MASTER_ACCESS_LEVELS, required: true },
    dataScope: { type: String, enum: DATA_SCOPES, default: 'Company' },
    system: { type: Boolean, default: true },
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const RoleDef = mongoose.model<RoleDefDoc>('RoleDef', RoleDefSchema, 'roles')

/** Module rule per (module, role). Effective right = module rule AND global role right. */
export type ModuleRightDoc = { module: AppModule; role: Role; actions: Action[]; updatedBy?: string }
const ModuleRightSchema = new Schema<ModuleRightDoc>(
  {
    module: { type: String, enum: APP_MODULES, required: true },
    role: { type: String, enum: ROLES, required: true },
    actions: [{ type: String, enum: ACTIONS }],
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
ModuleRightSchema.index({ module: 1, role: 1 }, { unique: true })
export const ModuleRight = mongoose.model<ModuleRightDoc>('ModuleRight', ModuleRightSchema, 'module_rights')

/** Operations permission matrix + per-employee role mapping and overrides (opsData.ts). Enforced in Phase 2. */
export type OpsPermDoc = {
  _id: string
  matrix: Record<string, Record<string, string[]>>
  userRoles: Record<string, string[]>
  overrides: { id: string; employeeId: string; module: string; action: string; effect: 'Grant' | 'Revoke'; reason: string; by: string; at: Date }[]
  updatedBy?: string
}
const OpsPermSchema = new Schema<OpsPermDoc>(
  {
    _id: { type: String, default: 'default' },
    matrix: { type: Schema.Types.Mixed, default: {} },
    userRoles: { type: Schema.Types.Mixed, default: {} },
    overrides: [{ _id: false, id: String, employeeId: String, module: String, action: String, effect: { type: String, enum: ['Grant', 'Revoke'] }, reason: String, by: String, at: Date }],
    updatedBy: String,
  },
  { versionKey: false, minimize: false, timestamps: true },
)
export const OpsPermission = mongoose.model<OpsPermDoc>('OpsPermission', OpsPermSchema, 'ops_permissions')
