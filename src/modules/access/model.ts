// Data model of the unified access engine (RBAC phases 2-3). New collections only — the legacy collections
// (roles, module_rights, ops_permissions, project_settings.functionalRoles) are read, never written, by the migration.
import mongoose, { Schema } from 'mongoose'

export const ACCESS_DATA_SCOPES = ['Company', 'Department', 'Region', 'Team', 'Own Franchise'] as const
export type AccessDataScope = (typeof ACCESS_DATA_SCOPES)[number]
export const ROLE_KINDS = ['login', 'ops', 'project', 'custom'] as const
export type RoleKind = (typeof ROLE_KINDS)[number]

/** A role as data. `key` of a login role = the login role name (users.role); ops / project roles are `ops:<name>` / `project:<name>`. */
export type AccessRoleDoc = {
  key: string
  name: string
  description?: string
  department?: string
  /** Hierarchy (reports-to). Display / organisation only — permissions are NOT inherited from the parent. */
  parentRole?: string
  level: number
  panels: string[]
  dataScope: AccessDataScope
  /** The legacy data scope / Master Data level of a login role, kept for exact reference. */
  legacyDataScope?: string
  masterAccess?: string
  kind: RoleKind
  system: boolean
  active: boolean
  createdBy?: string
  updatedBy?: string
  createdAt?: Date
  updatedAt?: Date
}
const RoleSchema = new Schema<AccessRoleDoc>(
  {
    key: { type: String, required: true, unique: true, trim: true },
    name: { type: String, required: true, trim: true },
    description: String,
    department: String,
    parentRole: String,
    level: { type: Number, default: 5 },
    panels: { type: [String], default: ['web'] },
    dataScope: { type: String, enum: ACCESS_DATA_SCOPES, default: 'Company' },
    legacyDataScope: String,
    masterAccess: String,
    kind: { type: String, enum: ROLE_KINDS, required: true },
    system: { type: Boolean, default: false },
    active: { type: Boolean, default: true },
    createdBy: String,
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const AccessRole = mongoose.model<AccessRoleDoc>('AccessRole', RoleSchema, 'access_roles')

/** role × catalogue key → allowed actions. */
export type AccessGrantDoc = { roleKey: string; key: string; actions: string[]; updatedBy?: string; updatedAt?: Date }
const GrantSchema = new Schema<AccessGrantDoc>(
  { roleKey: { type: String, required: true }, key: { type: String, required: true }, actions: { type: [String], default: [] }, updatedBy: String },
  { versionKey: false, timestamps: true },
)
GrantSchema.index({ roleKey: 1, key: 1 }, { unique: true })
export const AccessGrant = mongoose.model<AccessGrantDoc>('AccessGrant', GrantSchema, 'access_grants')

export type AccessOverride = {
  id: string
  key: string
  action: string
  effect: 'Grant' | 'Revoke'
  reason: string
  by: string
  at: Date
  expiresAt?: Date
  /** id of the legacy Operations override this entry was migrated / synced from */
  legacyId?: string
}
/** Per-user access: extra roles (on top of the login role), per-user overrides. */
export type AccessUserDoc = {
  userId: string
  roles: string[]
  /** Groups where the login role's grants are ignored because an explicit mapping exists (legacy: explicit Operations mapping wins). */
  replaceLoginRole: string[]
  overrides: AccessOverride[]
  updatedBy?: string
  updatedAt?: Date
}
const OverrideSchema = new Schema<AccessOverride>(
  { id: String, key: String, action: String, effect: { type: String, enum: ['Grant', 'Revoke'] }, reason: String, by: String, at: Date, expiresAt: Date, legacyId: String },
  { _id: false },
)
const UserSchema = new Schema<AccessUserDoc>(
  {
    userId: { type: String, required: true, unique: true },
    roles: { type: [String], default: [] },
    replaceLoginRole: { type: [String], default: [] },
    overrides: { type: [OverrideSchema], default: [] },
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const AccessUser = mongoose.model<AccessUserDoc>('AccessUser', UserSchema, 'access_users')

export type Snapshot = {
  roles: Omit<AccessRoleDoc, 'createdAt' | 'updatedAt'>[]
  grants: Record<string, Record<string, string[]>>
  users: Omit<AccessUserDoc, 'updatedAt'>[]
}
export type VersionChange = { type: 'grant' | 'role' | 'user' | 'settings'; ref: string; before?: unknown; after?: unknown }
export type AccessVersionDoc = {
  version: number
  at: Date
  by: { userId: string; name: string; role: string }
  kind: 'migration' | 'grants' | 'role' | 'user' | 'rollback' | 'sync'
  reason: string
  changes: VersionChange[]
  snapshot: Snapshot
  rolledBackTo?: number
}
const VersionSchema = new Schema<AccessVersionDoc>(
  {
    version: { type: Number, required: true, unique: true },
    at: { type: Date, default: () => new Date() },
    by: { userId: String, name: String, role: String },
    kind: { type: String, required: true },
    reason: { type: String, required: true },
    changes: { type: Schema.Types.Mixed, default: [] },
    snapshot: { type: Schema.Types.Mixed, required: true },
    rolledBackTo: Number,
  },
  { versionKey: false, minimize: false },
)
export const AccessVersion = mongoose.model<AccessVersionDoc>('AccessVersion', VersionSchema, 'access_versions')

export const ENGINE_MODES = ['legacy', 'shadow', 'new'] as const
export type EngineMode = (typeof ENGINE_MODES)[number]
/** Engine settings (feature flag) — a DB document, never an .env edit. */
export type AccessSettingsDoc = { _id: string; engine: EngineMode; ceiling: boolean; migratedAt?: Date; updatedBy?: string; updatedAt?: Date }
const SettingsSchema = new Schema<AccessSettingsDoc>(
  { _id: String, engine: { type: String, enum: ENGINE_MODES, default: 'legacy' }, ceiling: { type: Boolean, default: true }, migratedAt: Date, updatedBy: String },
  { versionKey: false, timestamps: true },
)
export const AccessSettings = mongoose.model<AccessSettingsDoc>('AccessSettings', SettingsSchema, 'access_settings')

/** Super Admin transfer awaiting OTP confirmation. */
export type SaTransferDoc = { transferId: string; fromUserId: string; toUserId: string; reason?: string; status: 'Pending' | 'Confirmed' | 'Cancelled' | 'Expired'; expiresAt: Date; confirmedAt?: Date; createdAt?: Date }
const TransferSchema = new Schema<SaTransferDoc>(
  {
    transferId: { type: String, required: true, unique: true },
    fromUserId: { type: String, required: true },
    toUserId: { type: String, required: true },
    reason: String,
    status: { type: String, enum: ['Pending', 'Confirmed', 'Cancelled', 'Expired'], default: 'Pending' },
    expiresAt: { type: Date, required: true },
    confirmedAt: Date,
  },
  { versionKey: false, timestamps: true },
)
export const SaTransfer = mongoose.model<SaTransferDoc>('SaTransfer', TransferSchema, 'access_sa_transfers')

/** Shadow-mode mismatches (legacy decision ≠ new engine decision), kept 30 days. */
export type ShadowLogDoc = { at: Date; userId: string; role: string; key: string; action: string; legacy: boolean; engine: boolean; source: string }
const ShadowSchema = new Schema<ShadowLogDoc>(
  { at: { type: Date, default: () => new Date() }, userId: String, role: String, key: String, action: String, legacy: Boolean, engine: Boolean, source: String },
  { versionKey: false },
)
ShadowSchema.index({ at: 1 }, { expireAfterSeconds: 30 * 24 * 3600 })
export const AccessShadowLog = mongoose.model<ShadowLogDoc>('AccessShadowLog', ShadowSchema, 'access_shadow_log')
