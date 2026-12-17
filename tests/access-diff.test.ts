import { describe, expect, it } from 'vitest'
import { diffSnapshots } from '../src/modules/access/store.js'

// Field order differs between a stored snapshot and a fresh read; that must not count as a change.
describe('access version diff', () => {
  const role = { key: 'Admin', name: 'Admin', level: 2, panels: ['web'], dataScope: 'Company', active: true }
  const reordered = { active: true, dataScope: 'Company', panels: ['web'], level: 2, name: 'Admin', key: 'Admin' }

  it('ignores field order in roles, users and chains', () => {
    const a = { roles: [role], grants: {}, users: [{ userId: 'U1', extraRoles: ['x'], overrides: [] }], chains: { c: { steps: [{ a: 1, b: 2 }] } } }
    const b = { roles: [reordered], grants: {}, users: [{ overrides: [], extraRoles: ['x'], userId: 'U1' }], chains: { c: { steps: [{ b: 2, a: 1 }] } } }
    expect(diffSnapshots(a as never, b as never)).toEqual([])
  })

  it('still reports a real change', () => {
    const a = { roles: [role], grants: { Admin: { 'comm.email': ['View', 'Delete'] } }, users: [], chains: {} }
    const b = { roles: [{ ...reordered, level: 3 }], grants: { Admin: { 'comm.email': ['View'] } }, users: [], chains: {} }
    const out = diffSnapshots(a as never, b as never)
    expect(out.map((c) => `${c.type}:${c.ref}`).sort()).toEqual(['grant:Admin · comm.email', 'role:Admin'])
  })
})
