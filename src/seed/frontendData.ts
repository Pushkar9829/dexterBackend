// Deterministic data generators ported 1:1 from the frontend mock stores so the backend seed produces the
// same franchises / network / sites / transfers as the UI showed:
//   frontend/src/data/franchises.ts (seedFranchises), data/applications.ts (LOCATIONS),
//   frontend/src/data/network.ts (people, seedNetwork, seedSites, seedPortability, seedCategories)
// Only the time-based uid() values of the frontend were replaced by deterministic ids.

export function rng(seed: number) {
  let s = seed
  return () => {
    s = (s * 9301 + 49297) % 233280
    return s / 233280
  }
}
const pick = <T>(r: () => number, a: readonly T[]): T => a[Math.floor(r() * a.length)]!

export const LOCATIONS: Record<string, { cities: string[]; circles: string[] }> = {
  Maharashtra: { cities: ['Pune', 'Mumbai', 'Nagpur', 'Nashik'], circles: ['Pune Zone', 'Mumbai Zone', 'Vidarbha Zone'] },
  Gujarat: { cities: ['Ahmedabad', 'Surat', 'Vadodara'], circles: ['Ahmedabad Zone', 'Surat Zone'] },
  Karnataka: { cities: ['Bengaluru', 'Mysuru', 'Hubballi'], circles: ['Bengaluru Zone', 'North Karnataka Zone'] },
  'Uttar Pradesh': { cities: ['Lucknow', 'Kanpur', 'Varanasi'], circles: ['Lucknow Zone', 'East UP Zone'] },
  Rajasthan: { cities: ['Jaipur', 'Jodhpur', 'Udaipur'], circles: ['Jaipur Zone', 'West Rajasthan Zone'] },
  'Madhya Pradesh': { cities: ['Indore', 'Bhopal', 'Gwalior'], circles: ['Indore Zone', 'Bhopal Zone'] },
  'West Bengal': { cities: ['Kolkata', 'Siliguri', 'Durgapur'], circles: ['Kolkata Zone', 'North Bengal Zone'] },
  'Tamil Nadu': { cities: ['Chennai', 'Coimbatore', 'Madurai'], circles: ['Chennai Zone', 'Kongu Zone'] },
  Delhi: { cities: ['New Delhi'], circles: ['Delhi Zone'] },
  Telangana: { cities: ['Hyderabad', 'Warangal'], circles: ['Hyderabad Zone'] },
}

export const STATE_CODE: Record<string, string> = {
  Maharashtra: 'MH', Gujarat: 'GJ', Karnataka: 'KA', 'Uttar Pradesh': 'UP', Rajasthan: 'RJ', 'Madhya Pradesh': 'MP',
  'West Bengal': 'WB', 'Tamil Nadu': 'TN', Delhi: 'DL', Telangana: 'TS',
}

type Tier = 'Super Master' | 'Master' | 'Franchise'
type KycStatus = 'Pending' | 'In review' | 'Verified'
type FrStatus = 'Active' | 'Inactive'
export type SeedFranchise = { id: string; name: string; tier: Tier; state: string; city: string; atms: number; kyc: KycStatus; status: FrStatus; owner: string; updatedAt: string }

export const OWNERS = ['Paras Dubey', 'Rohit Verma', 'Priya Nair', 'Meera Iyer', 'Arjun Sethi']
const HEAD: Omit<SeedFranchise, 'owner' | 'updatedAt'>[] = [
  { id: 'FR-MH-00124', name: 'Shree Sai Financial Services', tier: 'Master', state: 'Maharashtra', city: 'Pune', atms: 24, kyc: 'Verified', status: 'Active' },
  { id: 'FR-GJ-00218', name: 'Patel Cash Solutions', tier: 'Franchise', state: 'Gujarat', city: 'Ahmedabad', atms: 8, kyc: 'Pending', status: 'Active' },
  { id: 'FR-KA-00076', name: 'Namma ATM Network', tier: 'Super Master', state: 'Karnataka', city: 'Bengaluru', atms: 68, kyc: 'Verified', status: 'Active' },
  { id: 'FR-UP-00305', name: 'Awadh Banking Point', tier: 'Franchise', state: 'Uttar Pradesh', city: 'Lucknow', atms: 6, kyc: 'In review', status: 'Active' },
  { id: 'FR-TN-00142', name: 'Southern Cash Services', tier: 'Master', state: 'Tamil Nadu', city: 'Chennai', atms: 32, kyc: 'Verified', status: 'Active' },
  { id: 'FR-RJ-00267', name: 'Pink City Finserve', tier: 'Franchise', state: 'Rajasthan', city: 'Jaipur', atms: 5, kyc: 'Pending', status: 'Inactive' },
  { id: 'FR-DL-00091', name: 'Capital ATM Partners', tier: 'Master', state: 'Delhi', city: 'New Delhi', atms: 18, kyc: 'Verified', status: 'Active' },
  { id: 'FR-WB-00183', name: 'Bengal Rural Payments', tier: 'Franchise', state: 'West Bengal', city: 'Kolkata', atms: 9, kyc: 'In review', status: 'Active' },
  { id: 'FR-MP-00312', name: 'Malwa Financial Network', tier: 'Franchise', state: 'Madhya Pradesh', city: 'Indore', atms: 7, kyc: 'Verified', status: 'Active' },
  { id: 'FR-TS-00156', name: 'Deccan Cash Connect', tier: 'Master', state: 'Telangana', city: 'Hyderabad', atms: 21, kyc: 'Verified', status: 'Active' },
]
const PREFIX = ['Shree', 'Sai', 'Om', 'Laxmi', 'Ganesh', 'Royal', 'Metro', 'City', 'Rural', 'Prime', 'Apex', 'Unity', 'Bharat', 'Jan', 'Sahyog', 'Kisan', 'Nagar', 'Gram', 'Swastik', 'Pragati']
const SUFFIX = ['Financial Services', 'Cash Point', 'ATM Services', 'Payments', 'Finserve', 'Money Centre', 'Banking Point', 'Cash Solutions', 'Enterprises', 'Network']

/** 1,284 franchises: 24 Super Master · 186 Master · 1,074 Franchise. */
export function seedFranchises(): SeedFranchise[] {
  const r = rng(11)
  const states = Object.keys(STATE_CODE)
  const used = new Set(HEAD.map((h) => h.id))
  const out: SeedFranchise[] = []
  const base = new Date('2026-10-06T09:12:00+05:30').getTime()
  const quota: Record<Tier, number> = { 'Super Master': 24, Master: 186, Franchise: 1074 }
  HEAD.forEach((h) => quota[h.tier]--)
  const tiers: Tier[] = []
  ;(Object.keys(quota) as Tier[]).forEach((t) => tiers.push(...(Array(quota[t]).fill(t) as Tier[])))
  for (let i = tiers.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1))
    ;[tiers[i], tiers[j]] = [tiers[j]!, tiers[i]!]
  }
  const headPending = HEAD.filter((h) => h.kyc === 'Pending').length
  const headReview = HEAD.filter((h) => h.kyc === 'In review').length
  const headInactive = HEAD.filter((h) => h.status === 'Inactive').length
  let pending = 14 - headPending
  let review = 33 - headReview
  let inactive = 78 - headInactive
  HEAD.forEach((h, i) => out.push({ ...h, owner: OWNERS[0]!, updatedAt: new Date(base - i * 4.3 * 3600_000).toISOString() }))
  tiers.forEach((tier, i) => {
    const state = states[Math.floor(r() * states.length)]!
    const cities = LOCATIONS[state]!.cities
    let id = ''
    do id = `FR-${STATE_CODE[state]}-${String(10 + Math.floor(r() * 99_000)).padStart(5, '0')}`
    while (used.has(id))
    used.add(id)
    const n = HEAD.length + i
    const kyc: KycStatus = pending > 0 && n % 27 === 3 ? (pending--, 'Pending') : review > 0 && n % 13 === 5 ? (review--, 'In review') : 'Verified'
    const status: FrStatus = inactive > 0 && n % 16 === 7 ? (inactive--, 'Inactive') : 'Active'
    const atms = tier === 'Super Master' ? 40 + Math.floor(r() * 60) : tier === 'Master' ? 12 + Math.floor(r() * 30) : 2 + Math.floor(r() * 10)
    out.push({
      id,
      name: `${PREFIX[Math.floor(r() * PREFIX.length)]} ${SUFFIX[Math.floor(r() * SUFFIX.length)]}`,
      tier,
      state,
      city: cities[Math.floor(r() * cities.length)]!,
      atms,
      kyc,
      status,
      owner: OWNERS[n % OWNERS.length]!,
      updatedAt: new Date(base - n * 1.9 * 3600_000).toISOString(),
    })
  })
  return out
}

// ── People (team leaders, engineers, managers) ──
export type Person = { id: string; name: string; mobile: string; email: string; empCode?: string; department?: string; reportingManager?: string; type?: string }
const FIRST = ['Amit', 'Rahul', 'Suresh', 'Vikas', 'Neha', 'Pooja', 'Rakesh', 'Sanjay', 'Deepak', 'Anil', 'Kavita', 'Manoj', 'Ritu', 'Ajay', 'Sunil', 'Kiran']
const LAST = ['Sharma', 'Verma', 'Singh', 'Yadav', 'Gupta', 'Patel', 'Kumar', 'Mishra', 'Joshi', 'Chauhan', 'Rao', 'Nair']
function people(prefix: string, n: number, seed: number, extra: (r: () => number, i: number) => Partial<Person> = () => ({})): Person[] {
  const r = rng(seed)
  return Array.from({ length: n }, (_, i) => {
    const name = `${pick(r, FIRST)} ${pick(r, LAST)}`
    return { id: `${prefix}-${String(101 + i)}`, name, mobile: `9${Math.floor(100000000 + r() * 899999999)}`, email: `${name.toLowerCase().replace(' ', '.')}@dexterindia.in`, ...extra(r, i) }
  })
}
export const TEAM_LEADERS = people('TL', 8, 5, () => ({ department: 'Field Operations' }))
export const ENGINEERS = people('ENG', 24, 7, (r) => ({ type: pick(r, ['ATM', 'UPS', 'Network'] as const) }))
export const MANAGERS = people('RM', 10, 9, (r, i) => ({ empCode: `DX-EMP-${2040 + i}`, department: pick(r, ['Project', 'Operations', 'CRM']), reportingManager: 'Meera Iyer' }))

// ── Hierarchy / network ──
type EntityType = 'Individual' | 'Partnership' | 'Private Limited' | 'Firm'
const ENTITY_TYPES: EntityType[] = ['Individual', 'Partnership', 'Private Limited', 'Firm']
type ParentKind = 'SMF' | 'MF' | 'Company' | 'Team Leader'
type ParentRef = { kind: ParentKind; id: string; name: string }
export const COMPANY: ParentRef = { kind: 'Company', id: 'DEXTER', name: 'Dexter India (Direct Company)' }
const TIER_CODE: Record<Tier, string> = { 'Super Master': 'SMF', Master: 'MF', Franchise: 'FR' }
export type SeedNode = {
  frId: string; tier: Tier; code: string; partnerCode: string; entity: EntityType; parent: ParentRef; status: 'Active' | 'Inactive' | 'Hold'
  agreementNo: string; agreementDate: string; agreementValidTill: string; nocPending: boolean; reportingManager: string; assignedTeam: string
  history: { id: string; to: ParentRef; at: string; by: string; approvedBy: string; reason: string }[]
}

export function seedNetwork(frs: SeedFranchise[]): Record<string, SeedNode> {
  const r = rng(21)
  const smfs = frs.filter((f) => f.tier === 'Super Master')
  const mfs = frs.filter((f) => f.tier === 'Master')
  const nodes: Record<string, SeedNode> = {}
  const counters: Record<Tier, number> = { 'Super Master': 0, Master: 0, Franchise: 10000 }
  const ref = (f: SeedFranchise, kind: ParentKind): ParentRef => ({ kind, id: f.id, name: f.name })
  const base = new Date('2025-04-01').getTime()
  frs.forEach((f) => {
    counters[f.tier]++
    let parent: ParentRef = COMPANY
    if (f.tier === 'Master') parent = r() < 0.75 ? ref(pick(r, smfs), 'SMF') : COMPANY
    if (f.tier === 'Franchise') {
      const x = r()
      parent = x < 0.8 ? ref(pick(r, mfs), 'MF') : x < 0.9 ? { kind: 'Team Leader', ...pick(r, TEAM_LEADERS) } : COMPANY
      parent = { kind: parent.kind, id: parent.id, name: parent.name }
    }
    const ad = new Date(base + Math.floor(r() * 400) * 86400_000)
    const code = f.tier === 'Franchise' ? `FR-${counters.Franchise}` : `${TIER_CODE[f.tier]}-${String(counters[f.tier]).padStart(4, '0')}`
    nodes[f.id] = {
      frId: f.id,
      tier: f.tier,
      code,
      partnerCode: `PC-${STATE_CODE[f.state] ?? 'XX'}-${String(Math.floor(r() * 9000) + 1000)}`,
      entity: pick(r, ENTITY_TYPES),
      parent,
      status: f.status === 'Inactive' ? 'Inactive' : r() < 0.03 ? 'Hold' : 'Active',
      agreementNo: `AGR-${ad.getFullYear()}-${String(Math.floor(r() * 90000) + 10000)}`,
      agreementDate: ad.toISOString().slice(0, 10),
      agreementValidTill: new Date(ad.getTime() + 3 * 365 * 86400_000).toISOString().slice(0, 10),
      nocPending: r() < 0.06,
      reportingManager: pick(r, MANAGERS).name,
      assignedTeam: pick(r, ['CRM North', 'CRM West', 'CRM South', 'CRM East']),
      history: [{ id: `MAP-${f.id}-0`, to: parent, at: ad.toISOString(), by: 'CRM Team', approvedBy: 'Admin', reason: 'Initial onboarding mapping' }],
    }
  })
  return nodes
}

// ── Category masters ──
export type CategoryKey = 'projectTypes' | 'plans' | 'siteTypes' | 'settlementTypes' | 'machineTypes' | 'engineerTypes' | 'tisCreatedBy'
export type CategoryItem = { code: string; name: string; description?: string; category?: string; active: boolean }
export const seedCategories = (): Record<CategoryKey, CategoryItem[]> => ({
  projectTypes: [
    { code: 'HPY', name: 'HPY', active: true },
    { code: 'XYZ', name: 'XYZ', active: true },
    { code: 'BANK', name: 'BANK', active: true },
  ],
  plans: [
    { code: 'PL-01', name: 'Silver', category: 'Standard', active: true },
    { code: 'PL-02', name: 'Gold', category: 'Premium', active: true },
    { code: 'PL-03', name: 'Platinum', category: 'Premium', active: true },
  ],
  siteTypes: [
    { code: 'FFM', name: 'Full Funding Model', description: 'फुल फंडिंग मॉडल', active: true },
    { code: 'SF', name: 'Self Funding Model', description: 'सेल्फ फंडिंग मॉडल', active: true },
    { code: 'CRA', name: 'Cash Replacement Agency', description: 'कैश रिप्लेसमेंट एजेंसी', active: true },
    { code: 'BM', name: 'Business Model', description: 'बिजनेस मॉडल', active: true },
  ],
  settlementTypes: [
    { code: 'WLA', name: 'WLA Account', description: 'Current account opened in any designated bank', active: true },
    { code: 'AXIS', name: 'Axis Indent', description: "Through the parent company's Axis Bank account", active: true },
    { code: 'ICICI', name: 'ICICI Bank', description: 'ICICI Bank account via the SR process', active: true },
  ],
  machineTypes: [
    { code: 'NCR', name: 'NCR', active: true },
    { code: 'PERTO', name: 'Perto', active: true },
    { code: 'CRM', name: 'CRM', active: true },
  ],
  engineerTypes: [
    { code: 'ATM', name: 'ATM', active: true },
    { code: 'UPS', name: 'UPS', active: true },
    { code: 'NET', name: 'Network', active: true },
  ],
  tisCreatedBy: [
    { code: 'FR', name: 'Franchise (FR)', active: true },
    { code: 'MF', name: 'Master Franchise (MF)', active: true },
    { code: 'WLA', name: 'WLA Operator', active: true },
    { code: 'OTHER', name: 'Other', active: true },
  ],
})

// ── Site Master ──
export type StepStatus = 'Not Started' | 'Pending' | 'In Progress' | 'Email Submitted' | 'Completed' | 'On Hold'
export type Department = 'Project' | 'Legal' | 'Finance' | 'Operations' | 'Technical'
export const COMPLETION_STEPS: { key: string; label: string; dept: Department }[] = [
  { key: 'onboarding', label: 'Franchise Onboarding (Registration, KYC, Basic info)', dept: 'Project' },
  { key: 'projectMapping', label: 'Project Mapping (Project ID, Site ID, Type, Plan)', dept: 'Project' },
  { key: 'tis', label: 'TIS Creation', dept: 'Project' },
  { key: 'siteSetup', label: 'Site Setup, Installation & Signage', dept: 'Project' },
  { key: 'assetsDelivery', label: 'Assets Delivery', dept: 'Project' },
  { key: 'sdMapping', label: 'SD Mapping', dept: 'Finance' },
  { key: 'accountMapping', label: 'Account Mapping (WLA / Axis Indent / ICICI + Payout)', dept: 'Finance' },
  { key: 'legal', label: 'Legal Completion (LOI, Affidavit, Agreement, CLF, Apna App, KYC, PVC)', dept: 'Legal' },
  { key: 'engineerMapping', label: 'Engineer Mapping', dept: 'Technical' },
  { key: 'firstTxn', label: '1st Transaction Starting', dept: 'Operations' },
  { key: 'final', label: 'Final Project Completion + Inauguration Photos', dept: 'Project' },
]
export type LegalDocKey = 'LOI' | 'Affidavit' | 'Agreement' | 'KYC' | 'PVC'
export const LEGAL_SEQUENCE: LegalDocKey[] = ['LOI', 'Affidavit', 'Agreement', 'KYC', 'PVC']
export type LegalTrack = { upload: 'Uploaded' | 'Pending'; verification: 'Pending' | 'Verified' | 'Rejected' | 'Re-upload Required'; final: 'Complete' | 'Pending' }
const BANKS = ['HDFC Bank', 'Axis Bank', 'ICICI Bank', 'State Bank of India', 'Kotak Mahindra Bank', 'Bank of Baroda']
export const DEPT_USERS: Record<Department, string[]> = {
  Project: ['Rohit Verma', 'Arjun Sethi'],
  Legal: ['Meera Iyer', 'Kavita Rao'],
  Finance: ['Priya Nair', 'Sanjay Gupta'],
  Operations: ['Vikram Mehta', 'Deepak Joshi'],
  Technical: ['Manoj Kumar', 'Ajay Chauhan'],
}

export function seedSites(frsAll: SeedFranchise[]) {
  const r = rng(33)
  const frs = frsAll.filter((f) => f.tier === 'Franchise').slice(0, 140)
  const cats = seedCategories()
  const sites: any[] = []
  let siteNo = 1
  const today = new Date('2026-11-23').getTime()
  frs.forEach((f) => {
    const count = Math.max(1, Math.min(9, Math.round(f.atms / 2)))
    for (let k = 0; k < count; k++) {
      const n = siteNo++
      const progress = r()
      const doneCount = Math.floor(progress * (COMPLETION_STEPS.length + 1))
      const steps: Record<string, { status: StepStatus; assignedTo: string; since: string; remark?: string }> = {}
      COMPLETION_STEPS.forEach((s, i) => {
        const daysAgo = Math.floor(r() * 60) + 1
        let status: StepStatus = 'Not Started'
        if (i < doneCount) status = 'Completed'
        else if (i === doneCount) status = pick(r, ['Pending', 'In Progress', 'Email Submitted', 'On Hold', 'Pending'] as StepStatus[])
        else status = i === doneCount + 1 ? 'Pending' : 'Not Started'
        steps[s.key] = { status, assignedTo: pick(r, DEPT_USERS[s.dept]), since: new Date(today - daysAgo * 86400_000).toISOString(), remark: status === 'On Hold' ? 'Awaiting franchisee documents' : undefined }
      })
      const lt = (): LegalTrack => {
        const x = r()
        return x < 0.55 ? { upload: 'Uploaded', verification: 'Verified', final: 'Complete' } : x < 0.75 ? { upload: 'Uploaded', verification: 'Pending', final: 'Pending' } : x < 0.82 ? { upload: 'Uploaded', verification: 'Re-upload Required', final: 'Pending' } : { upload: 'Pending', verification: 'Pending', final: 'Pending' }
      }
      const legal = Object.fromEntries(LEGAL_SEQUENCE.map((d) => [d, lt()])) as Record<LegalDocKey, LegalTrack>
      const accDone = steps.accountMapping!.status === 'Completed'
      const st = pick(r, cats.settlementTypes).code
      const bank = st === 'AXIS' ? 'Axis Bank' : st === 'ICICI' ? 'ICICI Bank' : pick(r, BANKS)
      const eng = steps.engineerMapping!.status === 'Completed' ? pick(r, ENGINEERS) : undefined
      const mgr = pick(r, MANAGERS)
      const city = f.city
      const state = f.state
      const tisBy = pick(r, cats.tisCreatedBy)
      sites.push({
        siteId: `SITE-${STATE_CODE[state] ?? 'XX'}-${String(n).padStart(4, '0')}`,
        atmId: `DX${STATE_CODE[state] ?? 'XX'}${String(70000 + n * 7)}`,
        projectId: `PRJ-2026-${String(n).padStart(4, '0')}`,
        frId: f.id,
        projectType: pick(r, ['HPY', 'XYZ', 'BANK']),
        plan: pick(r, ['Silver', 'Gold', 'Platinum']),
        siteType: pick(r, ['FFM', 'SF', 'CRA', 'BM']),
        machineType: pick(r, ['NCR', 'Perto', 'CRM']),
        location: `${pick(r, ['Main Road', 'Market Yard', 'Bus Stand', 'Station Road', 'Chowk', 'Highway'])}, ${city}`,
        address: `Shop ${Math.floor(r() * 90) + 1}, ${pick(r, ['Gandhi Nagar', 'Shivaji Path', 'Nehru Colony', 'MG Road', 'Civil Lines'])}, ${city}`,
        state,
        district: city,
        pin: String(400000 + Math.floor(r() * 99999)),
        investment: (Math.floor(r() * 8) + 4) * 100000,
        operational: steps.firstTxn!.status === 'Completed',
        monthlyTxns: steps.firstTxn!.status === 'Completed' ? Math.floor(r() * 4000) + 400 : 0,
        account: accDone || r() < 0.4
          ? {
            type: st, bank, holder: f.name, accountNo: String(Math.floor(r() * 9e11) + 1e11), ifsc: `${bank.slice(0, 4).toUpperCase()}0${String(Math.floor(r() * 900000) + 100000)}`,
            branch: `${city} Main`, mappedOn: new Date(today - Math.floor(r() * 200) * 86400_000).toISOString().slice(0, 10), approval: accDone ? 'Approved' : 'Pending', settlement: accDone ? 'Active' : 'Pending',
          }
          : undefined,
        accountHistory: [],
        payout: accDone ? { bank: pick(r, BANKS), accountNo: String(Math.floor(r() * 9e11) + 1e11), ifsc: 'HDFC0001234', status: 'Mapped' } : { bank: '', accountNo: '', ifsc: '', status: 'Pending' },
        engineer: eng ? { engineerId: eng.id, name: eng.name, mobile: eng.mobile, type: eng.type ?? 'ATM', assignedOn: new Date(today - Math.floor(r() * 120) * 86400_000).toISOString().slice(0, 10), assignedBy: 'Manoj Kumar' } : undefined,
        engineerHistory: [],
        manager: { managerId: mgr.id, name: mgr.name, empCode: mgr.empCode ?? '', mobile: mgr.mobile, email: mgr.email, department: mgr.department ?? '', reportingManager: mgr.reportingManager ?? '', mappedOn: '2026-06-01' },
        managerHistory: [],
        tis: steps.tis!.status === 'Not Started'
          ? undefined
          : {
            createdBy: tisBy.name, otherName: tisBy.code === 'OTHER' ? 'Sharma Infra Services' : undefined, responsible: f.owner, createdOn: new Date(today - Math.floor(r() * 150) * 86400_000).toISOString().slice(0, 10),
            photos: Math.floor(r() * 6) + 2, verification: steps.tis!.status === 'Completed' ? 'Verified' : 'Pending', verifiedBy: steps.tis!.status === 'Completed' ? 'Rohit Verma' : undefined,
          },
        steps,
        legal,
        installation: steps.siteSetup!.status,
        updatedAt: new Date(today - Math.floor(r() * 30) * 86400_000).toISOString(),
      })
    }
  })
  return sites
}

// ── Transfers & exits ──
export function seedPortability(frs: SeedFranchise[]) {
  const smf = frs.filter((f) => f.tier === 'Super Master')
  const mf = frs.filter((f) => f.tier === 'Master')
  const fr = frs.filter((f) => f.tier === 'Franchise')
  const P = (f: SeedFranchise, kind: ParentKind): ParentRef => ({ kind, id: f.id, name: f.name })
  type Status = 'Pending' | 'Under Review' | 'Approved' | 'Rejected' | 'Completed'
  const mk = (i: number, type: string, subj: SeedFranchise, from: ParentRef, to: ParentRef, stage: number, status: Status) => ({
    transferId: `TRF-${String(1041 + i)}`, type, requestedOn: new Date(Date.UTC(2026, 9, 2 + i * 3)).toISOString(), requestedBy: 'Rohit Verma', requestedByUserId: 'USR-006', subjectIds: [subj.id], siteIds: [] as string[],
    scope: type.startsWith('SMF') ? 'Entire Network' : type.startsWith('MF') ? 'MF' : 'FR', current: from, next: to, reason: pick(rng(i + 3), ['Business restructuring', 'Franchisee request', 'Parent exiting the network', 'Territory realignment']),
    documents: { noc: stage > 1 ? 'NOC_signed.pdf' : undefined, requestLetter: 'Request_letter.pdf', supporting: [] as string[] }, emailRef: `CRM/${2026}/${400 + i}`, correspondence: 'Email thread with both parents attached',
    crmVerified: stage > 3, crmVerifiedBy: stage > 3 ? 'Vikram Mehta' : undefined, newParentAccepted: stage > 2,
    adminApproval: status === 'Approved' || status === 'Completed'
      ? { by: 'Paras Dubey', at: new Date(Date.UTC(2026, 9, 5 + i * 3)).toISOString(), decision: 'Approved', remark: 'Approved' }
      : status === 'Rejected' ? { by: 'Paras Dubey', at: new Date(Date.UTC(2026, 9, 5 + i * 3)).toISOString(), decision: 'Rejected', remark: 'NOC not valid' } : undefined,
    nocOverride: false, effectiveDate: new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10), stage, status,
    log: [{ at: new Date(Date.UTC(2026, 9, 2 + i * 3)).toISOString(), by: 'Rohit Verma', text: 'Transfer request raised' }],
  })
  const TL0 = TEAM_LEADERS[0]!
  return {
    transfers: [
      mk(0, 'FR to FR/MF', fr[3]!, P(mf[0]!, 'MF'), P(mf[1]!, 'MF'), 1, 'Pending'),
      mk(1, 'MF to MF', mf[2]!, P(smf[0]!, 'SMF'), P(smf[1]!, 'SMF'), 3, 'Under Review'),
      mk(2, 'SMF to Company', smf[2]!, COMPANY, COMPANY, 4, 'Under Review'),
      mk(3, 'MF to Company', mf[4]!, P(smf[3]!, 'SMF'), COMPANY, 6, 'Completed'),
      mk(4, 'FR to FR/MF', fr[9]!, P(mf[5]!, 'MF'), P(mf[6]!, 'MF'), 4, 'Rejected'),
      mk(5, 'SMF to Team Leader', smf[4]!, COMPANY, { kind: 'Team Leader', id: TL0.id, name: TL0.name }, 2, 'Pending'),
    ],
    exits: [
      { exitId: 'EXT-0201', frId: fr[12]!.id, tier: 'Franchise', requestedOn: '2026-10-28T10:00:00.000Z', requestedBy: 'Priya Nair', requestedByUserId: 'USR-004', reason: 'Closing business', settlementCleared: false, documentsReturned: false, nocIssued: false, status: 'Under Review', log: [{ at: '2026-10-28T10:00:00.000Z', by: 'Priya Nair', text: 'Exit requested' }] },
      { exitId: 'EXT-0202', frId: smf[5]!.id, tier: 'Super Master', requestedOn: '2026-11-04T10:00:00.000Z', requestedBy: 'Rohit Verma', requestedByUserId: 'USR-006', reason: 'Retirement', networkTo: COMPANY, settlementCleared: true, documentsReturned: true, nocIssued: false, status: 'Requested', log: [{ at: '2026-11-04T10:00:00.000Z', by: 'Rohit Verma', text: 'Exit requested' }] },
    ],
  }
}
