import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { MailMessage } from '../src/modules/mail/model.js'
import { User } from '../src/modules/users/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let legal: string, sub: string, ops: string, mis: string
const uid: Record<string, string> = {}
beforeAll(async () => {
  ;[legal, sub, ops, mis] = (await Promise.all([EMAIL.legal, EMAIL.subAdmin, EMAIL.ops, EMAIL.mis].map(async (e) => (await login(e)).token))) as [string, string, string, string]
  for (const [k, e] of Object.entries({ legal: EMAIL.legal, sub: EMAIL.subAdmin, ops: EMAIL.ops, mis: EMAIL.mis })) uid[k] = (await User.findOne({ email: e }).lean())!.userId
})
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)
const ids = (r: { body: { items: { mailId: string; subject: string }[] } }) => r.body.items.map((m) => m.subject)
const inboxCopy = async (token: string, subject: string) => (await api().get(`${P}/mail`).query({ folder: 'inbox', q: subject }).set(auth(token))).body.items.find((m: any) => m.subject === subject)

describe('mail: server-side assigned / mentions / filters', () => {
  beforeAll(async () => {
    // Arjun Sethi = sub-admin, Vikram Mehta = ops
    await api().post(`${P}/mail/send`).set(auth(legal)).send({ to: [EMAIL.subAdmin], cc: [EMAIL.ops], subject: 'MF Agreement review', body: 'Hi @arjun, please check. Looping in vikram  MEHTA for the stamp paper. — Kavita Rao', attachments: [{ name: 'draft.pdf', size: 2048 }] }).expect(201)
    await api().post(`${P}/mail/send`).set(auth(legal)).send({ to: [EMAIL.ops], subject: 'MF Payout query', body: 'Payout for October @arjunx is pending', priority: 'High', link: { module: 'Finance', refId: 'FIN-PAY-0001' } }).expect(201)
    await api().post(`${P}/mail/send`).set(auth(legal)).send({ to: [EMAIL.ops], subject: 'MF Complaint follow up', body: 'Re the ATM complaint', priority: 'Low', link: { module: 'Complaint', refId: 'CMP-009999' } }).expect(201)
  })

  it('mentions=me: @first-name or full name, computed at delivery; never the sender', async () => {
    expect(ids(await api().get(`${P}/mail`).query({ folder: 'inbox', mentions: 'me', q: 'MF ' }).set(auth(sub)))).toEqual(['MF Agreement review'])
    expect(ids(await api().get(`${P}/mail`).query({ folder: 'inbox', mentions: 'me', q: 'MF ' }).set(auth(ops)))).toEqual(['MF Agreement review'])
    expect((await api().get(`${P}/mail`).query({ folder: 'sent', mentions: 'me', q: 'MF ' }).set(auth(legal))).body.total).toBe(0)
    const copy = await MailMessage.findOne({ ownerUserId: uid.sub, subject: 'MF Agreement review' }).lean()
    expect(copy!.mentions.sort()).toEqual([uid.ops, uid.sub].sort())
    expect(copy!.mentionsScanned).toBe(true)
  })

  it('mentions=me backfills older mail lazily', async () => {
    await MailMessage.collection.insertOne({ mailId: 'ML-LEGACY1', ownerUserId: uid.sub, folder: 'inbox', threadId: 'ML-LEGACY1', fromName: 'Old', fromEmail: 'old@dexterindia.in', to: [EMAIL.subAdmin], cc: [], bcc: [], subject: 'MF legacy note', body: '<p>Thanks @Arjun</p>', at: new Date(), read: false, starred: false, archived: false, deleted: false, priority: 'Normal', department: '', status: 'Open', attachments: [], externalRecipients: [] })
    const r = await api().get(`${P}/mail`).query({ folder: 'inbox', mentions: 'me', q: 'MF ' }).set(auth(sub))
    expect(ids(r).sort()).toEqual(['MF Agreement review', 'MF legacy note'])
    expect((await MailMessage.findOne({ mailId: 'ML-LEGACY1' }).lean())!.mentionsScanned).toBe(true)
  })

  it('assigned=me: in To, or explicitly assigned (all copies; assignee without a copy gets one)', async () => {
    expect(ids(await api().get(`${P}/mail`).query({ folder: 'inbox', assigned: 'me', q: 'MF Agreement' }).set(auth(sub)))).toEqual(['MF Agreement review'])
    expect((await api().get(`${P}/mail`).query({ folder: 'inbox', assigned: 'me', q: 'MF Agreement' }).set(auth(ops))).body.total).toBe(0) // cc only
    const opsCopy = await inboxCopy(ops, 'MF Agreement review')
    expect((await api().patch(`${P}/mail/${opsCopy.mailId}`).set(auth(ops)).send({ assignedTo: 'USR-NOPE' })).body.error.code).toBe('ASSIGNEE_NOT_FOUND')
    const a = await api().patch(`${P}/mail/${opsCopy.mailId}`).set(auth(ops)).send({ assignedTo: uid.mis })
    expect(a.status).toBe(200)
    expect(a.body.assignedTo).toBe(uid.mis)
    // the MIS user was not a recipient: an inbox copy appears, flagged as assigned
    const misList = await api().get(`${P}/mail`).query({ folder: 'inbox', assigned: 'me', q: 'MF Agreement' }).set(auth(mis))
    expect(ids(misList)).toEqual(['MF Agreement review'])
    expect(misList.body.items[0].read).toBe(false)
    // every copy (sender's too) carries the assignee
    expect((await MailMessage.find({ subject: 'MF Agreement review' }).lean()).every((m) => m.assignedTo === uid.mis)).toBe(true)
    expect(await AuditLog.countDocuments({ entity: 'Mail', ref: opsCopy.mailId, action: /assigned to/ })).toBe(1)
    // reassign to ops, by employee id (people picker) → shows in ops' assigned list
    expect((await api().patch(`${P}/mail/${opsCopy.mailId}`).set(auth(ops)).send({ assignedTo: 'EMP-003' })).body.assignedTo).toBe(uid.ops)
    expect(ids(await api().get(`${P}/mail`).query({ folder: 'inbox', assigned: 'me', q: 'MF Agreement' }).set(auth(ops)))).toEqual(['MF Agreement review'])
    await api().patch(`${P}/mail/${opsCopy.mailId}`).set(auth(ops)).send({ assignedTo: null }).expect(200)
    expect((await MailMessage.find({ subject: 'MF Agreement review' }).lean()).some((m) => m.assignedTo)).toBe(false)
  })

  it('has attachments, tracker type, date range and server sorts', async () => {
    const sent = (q: Record<string, string>) => api().get(`${P}/mail`).query({ folder: 'sent', q: 'MF ', ...q }).set(auth(legal))
    expect(ids(await sent({ att: 'true' }))).toEqual(['MF Agreement review'])
    expect(ids(await sent({ att: 'false' })).sort()).toEqual(['MF Complaint follow up', 'MF Payout query'])
    expect(ids(await sent({ tracker: 'FIN' }))).toEqual(['MF Payout query'])
    expect(ids(await sent({ tracker: 'ATM' }))).toEqual(['MF Complaint follow up'])
    expect((await sent({ tracker: 'LEG' })).body.total).toBe(0)
    expect((await sent({ from: istToday(), to: istToday() })).body.total).toBe(3)
    expect((await sent({ from: '2099-01-01' })).body.total).toBe(0)
    expect((await sent({ to: '2000-01-01' })).body.total).toBe(0)
    expect(ids(await sent({ sort: 'priority' }))).toEqual(['MF Payout query', 'MF Agreement review', 'MF Complaint follow up'])
    expect((await api().get(`${P}/mail`).query({ tracker: 'XYZ' }).set(auth(legal))).status).toBe(400)
    // unread first
    const inbox = await api().get(`${P}/mail`).query({ folder: 'inbox', q: 'MF ', sort: 'unread' }).set(auth(ops))
    const reads = inbox.body.items.map((m: any) => m.read)
    expect(reads).toEqual([...reads].sort((x: boolean, y: boolean) => Number(x) - Number(y)))
  })
})

describe('mail: link and follow-up after send (PATCH /mail/:id)', () => {
  it('links / unlinks a received mail to a record, audited; validates like the composer', async () => {
    await api().post(`${P}/mail/send`).set(auth(legal)).send({ to: [EMAIL.subAdmin], subject: 'LK Site NOC', body: 'NOC attached' }).expect(201)
    const m = await inboxCopy(sub, 'LK Site NOC')
    expect((await api().patch(`${P}/mail/${m.mailId}`).set(auth(sub)).send({ link: { module: '', refId: 'CMP-1' } })).status).toBe(400)
    expect((await api().patch(`${P}/mail/${m.mailId}`).set(auth(sub)).send({ link: { module: 'Complaint', refId: 'x'.repeat(81) } })).status).toBe(400)
    expect((await api().patch(`${P}/mail/${m.mailId}`).set(auth(sub)).send({ link: { module: 'Complaint' } })).status).toBe(400)
    const r = await api().patch(`${P}/mail/${m.mailId}`).set(auth(sub)).send({ link: { module: 'Legal', refId: ' LEG-NOC-7 ' } })
    expect(r.status).toBe(200)
    expect(r.body.link).toEqual({ module: 'Legal', refId: 'LEG-NOC-7' })
    // per copy: the sender's copy is untouched; the record timeline and the tracker filter see it
    expect((await MailMessage.findOne({ ownerUserId: uid.legal, subject: 'LK Site NOC' }).lean())!.link).toBeUndefined()
    expect((await api().get(`${P}/mail/cases/LEG-NOC-7`).set(auth(sub))).body.mails.map((x: any) => x.mailId)).toEqual([m.mailId])
    expect(ids(await api().get(`${P}/mail`).query({ folder: 'inbox', tracker: 'LEG', q: 'LK ' }).set(auth(sub)))).toEqual(['LK Site NOC'])
    expect(await AuditLog.countDocuments({ entity: 'Mail', ref: m.mailId, action: 'Mail linked to Legal LEG-NOC-7' })).toBe(1)
    // same link again: no new audit row; unlink is audited
    await api().patch(`${P}/mail/${m.mailId}`).set(auth(sub)).send({ link: { module: 'Legal', refId: 'LEG-NOC-7' } }).expect(200)
    expect(await AuditLog.countDocuments({ entity: 'Mail', ref: m.mailId, action: /^Mail (un)?linked/ })).toBe(1)
    const u = await api().patch(`${P}/mail/${m.mailId}`).set(auth(sub)).send({ link: null })
    expect(u.body.link).toBeUndefined()
    expect(await AuditLog.countDocuments({ entity: 'Mail', ref: m.mailId, action: 'Mail unlinked from Legal LEG-NOC-7' })).toBe(1)
    // another user's mail id is not found
    expect((await api().patch(`${P}/mail/${m.mailId}`).set(auth(legal)).send({ link: { module: 'Legal', refId: 'LEG-1' } })).status).toBe(404)
  })

  it('follow-up is the caller\'s own flag on their copy, with an optional date; followUp filter', async () => {
    await api().post(`${P}/mail/send`).set(auth(legal)).send({ to: [EMAIL.subAdmin, EMAIL.ops], subject: 'FU Rent revision', body: 'Revised rent' }).expect(201)
    const m = await inboxCopy(sub, 'FU Rent revision')
    const at = new Date(Date.now() + 2 * 86_400_000).toISOString()
    const r = await api().patch(`${P}/mail/${m.mailId}`).set(auth(sub)).send({ followUp: true, followUpAt: at })
    expect(r.body.followUp).toBe(true)
    expect(new Date(r.body.followUpAt).toISOString()).toBe(at)
    expect(ids(await api().get(`${P}/mail`).query({ folder: 'inbox', followUp: 'true', q: 'FU ' }).set(auth(sub)))).toEqual(['FU Rent revision'])
    expect((await api().get(`${P}/mail`).query({ folder: 'inbox', followUp: 'true', q: 'FU ' }).set(auth(ops))).body.total).toBe(0)
    const off = await api().patch(`${P}/mail/${m.mailId}`).set(auth(sub)).send({ followUp: false })
    expect(off.body.followUp).toBe(false)
    expect(off.body.followUpAt).toBeUndefined()
    // a date alone turns the flag on
    expect((await api().patch(`${P}/mail/${m.mailId}`).set(auth(sub)).send({ followUpAt: at })).body.followUp).toBe(true)
    expect((await api().patch(`${P}/mail/${m.mailId}`).set(auth(sub)).send({ followUp: 'yes' })).status).toBe(400)
  })
})
