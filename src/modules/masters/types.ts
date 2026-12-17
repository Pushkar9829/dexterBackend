// Masters (dynamic dropdowns) — registry types. One MasterDef per dropdown list; the registry (registry.ts) drives the
// insert-only seed, the API (/masters), server-side validation (lib/masters.ts) and the admin screen grouping.
// Design + wiring guide: docs/masters-design.md.

/** Sidebar section the list belongs to (admin screen groups by it). */
export const MASTER_SECTIONS = ['communication', 'franchise', 'projects', 'operations', 'finance', 'legal', 'hr', 'system'] as const
export type MasterSection = (typeof MASTER_SECTIONS)[number]
export const SECTION_TITLES: Record<MasterSection, string> = {
  communication: 'Communication Hub',
  franchise: 'Franchise Network',
  projects: 'Projects',
  operations: 'Operations',
  finance: 'Finance & Accounts',
  legal: 'Legal & Compliance',
  hr: 'HR Management',
  system: 'System Configuration',
}

/**
 * One seeded option. A plain string = value and label are the same text.
 * `value` is what records store and is never changed after seeding; `label` is what users see (admin can rename it).
 */
export type SeedValue =
  | string
  | {
      value: string
      label?: string
      /** reserved: code branches on this value — cannot be deactivated, value never changes (label still editable) */
      locked?: boolean
      /** parent option value (dependent lists, e.g. circle → state) */
      parent?: string
      description?: string
      /**
       * behaviour flags read by code (e.g. { dispatch: true }, { gstStateCode: '09' }). Common flags:
       * hideOnForm = not offered for NEW entries on forms (a record that stores it still shows / saves it);
       * <tags.field> = the form lists the value applies to (see MasterDef.tags).
       */
      meta?: Record<string, unknown>
    }

/** Where a master value is stored in records — powers "used by N records" (countDocuments({ [field]: value })). */
export type UsageSource = { collection: string; field: string; label?: string }

export type MasterDef = {
  /** unique key, camelCase, e.g. 'alfPurposes' */
  key: string
  title: string
  section: MasterSection
  /** module / screen group inside the section, e.g. 'Postal & Courier' */
  module: string
  description?: string
  /**
   * Class C list: the codes are fixed (code branches on every value). Admin can rename labels and reorder, but cannot
   * add, deactivate or change a value.
   */
  codesLocked?: boolean
  /** Reserved values inside an editable (class B*) list. */
  lockedCodes?: string[]
  /** Ordinary users with the module's Create right may add a value from the form ("+ Add", like the dak ComboAdd). */
  allowInlineAdd?: boolean
  /** Dependent list: each option names its parent option of this key (e.g. districts → states). */
  parentKey?: string
  /**
   * One master shared by several form lists: each value carries `meta[field]` = the list ids it applies to (e.g.
   * financeDocTypes meta.lists = ['vendorKyc', 'settlementWla']). Forms read it with a filter ({ field, value });
   * a value WITHOUT the tag applies to every list. The admin screen edits the tags with these options.
   */
  tags?: { field: string; title: string; options: { value: string; label: string }[] }
  /** Today's values (exact text of today's code consts, merged and de-duplicated). Inserted once, never re-inserted. */
  seed: SeedValue[]
  /**
   * Bump when `seed` changes after a key was first seeded: inserts the new values once (insert-only; existing /
   * deactivated values untouched) and fills seed `meta` flags that an existing row of the same value does not have yet
   * (a flag the admin already set — even to false — is never overwritten).
   */
  seedRev?: number
  usage?: UsageSource[]
  /**
   * Pre-existing Category key (before the registry): rows may lack `value`; records store this field of the row.
   * autoPrefix = auto code prefix when an item is added without a code (BNK-0001 …).
   */
  legacy?: { valueField: 'code' | 'name'; autoPrefix?: string }
  /** Inventory references (docs/dropdown-inventory.md) — fields that should read this master. */
  fields?: string[]
}
