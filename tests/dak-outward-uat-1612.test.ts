// UAT 16.12.2026 — New outward dak: searchable + addable Courier Provider / Document type, Handled By employee code,
// "Cheque enclosed?" with cheque rows in sequence (stored, validated, exported).
import { beforeAll, describe, expect, it } from 'vitest'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let ops = ''
let addressId = ''
beforeAll(async () => {
  ops = (await login(EMAIL.ops))!.token
  const a = await api().post(`${P}/courier/addresses`).set(auth(ops)).send({ name: 'Nodal Officer', organization: 'HDFC Bank Agra', line1: 'MG Road', city: 'Agra', state: 'Uttar Pradesh', pin: '282001', phone: '0562-222222' })
  expect(a.status).toBe(201)
  addressId = a.body.addressId
})

const base = () => ({ dispatchDate: '2026-12-16', recipientName: 'Nodal Officer', addressId, document: { name: 'Security cheques', type: 'Security Cheque Copy', particulars: 'Line 1\nLine 2' }, courierCompany: 'DTDC', awb: 'D-1612', paidBy: { kind: 'Company', name: 'Dexter India – Operations' }, department: 'Finance' })

describe('outward dak — UAT 16.12', () => {
  it('courier / document masters: add via POST /courier/masters and via the form; meta lists them next time', async () => {
    const add = await api().post(`${P}/courier/masters`).set(auth(ops)).send({ kind: 'courier', value: 'Shree Maruti Courier' })
    expect(add.status).toBe(201)
    expect(add.body.values).toContain('Shree Maruti Courier')
    // same value in another case is not duplicated; built-in values are not stored again
    expect((await api().post(`${P}/courier/masters`).set(auth(ops)).send({ kind: 'courier', value: 'shree maruti courier' })).body.value).toBe('Shree Maruti Courier')
    expect((await api().post(`${P}/courier/masters`).set(auth(ops)).send({ kind: 'courier', value: 'dtdc' })).body.value).toBe('DTDC')
    expect((await api().post(`${P}/courier/masters`).set(auth(ops)).send({ kind: 'nope', value: 'X Y' })).status).toBe(400)

    // a new document type typed on the form is saved with the dak and joins the master
    const o = await api().post(`${P}/courier/outward`).set(auth(ops)).send({ ...base(), courierCompany: 'Gati Express', document: { name: 'Lease deed', type: 'Rent Agreement Original' } })
    expect(o.status).toBe(201)
    expect(o.body.courierCompany).toBe('Gati Express')
    expect(o.body.document.type).toBe('Rent Agreement Original')
    const meta = await api().get(`${P}/courier/meta`).set(auth(ops))
    expect(meta.body.courierCompanies).toEqual(expect.arrayContaining(['DTDC', 'Shree Maruti Courier', 'Gati Express']))
    expect(meta.body.attachmentDocumentTypes).toEqual(expect.arrayContaining(['Security Cheque Copy', 'Rent Agreement Original']))
    expect(meta.body.courierCompanies.filter((c: string) => c.toLowerCase() === 'dtdc')).toHaveLength(1)
    const dm = await api().get(`${P}/courier/masters/documentType`).set(auth(ops))
    expect(dm.body.values).toContain('Rent Agreement Original')
    expect(dm.body.added).toEqual(['Rent Agreement Original'])
  })

  it('handled-by staff: employee code is filled from the Employee master and kept on the record', async () => {
    const o = await api().post(`${P}/courier/outward`).set(auth(ops)).send({ ...base(), handledBy: 'Manoj Kumar' })
    expect(o.status).toBe(201)
    expect(o.body.handledByCode).toBe('EMP-013')
    expect(o.body.document.particulars).toBe('Line 1\nLine 2')
    const byCode = await api().post(`${P}/courier/outward`).set(auth(ops)).send({ ...base(), handledByCode: 'emp-013' })
    expect(byCode.body.handledBy).toBe('Manoj Kumar')
    expect(byCode.body.handledByCode).toBe('EMP-013')
    expect((await api().post(`${P}/courier/outward`).set(auth(ops)).send({ ...base(), handledByCode: 'EMP-999' })).body.error.code).toBe('EMPLOYEE_NOT_FOUND')
    expect((await api().get(`${P}/courier/outward/${o.body.dakId}`).set(auth(ops))).body.handledByCode).toBe('EMP-013')
  })

  it('cheque details: rows stored in sequence, validated, shown in export', async () => {
    const rows = [
      { chequeNo: '000123', chequeDate: '2026-12-15', bankName: 'HDFC Bank', amountPaise: 500_000, payee: 'Agra Nodal Office', purpose: 'Security deposit' },
      { chequeNo: '000124', chequeDate: '2026-12-16', bankName: 'State Bank of India', amountPaise: 125_050, payee: 'Ramesh Traders' },
    ]
    // Yes without rows / rows without Yes / bad cheque no. are rejected
    expect((await api().post(`${P}/courier/outward`).set(auth(ops)).send({ ...base(), chequeEnclosed: true })).status).toBe(400)
    expect((await api().post(`${P}/courier/outward`).set(auth(ops)).send({ ...base(), cheques: rows })).status).toBe(400)
    expect((await api().post(`${P}/courier/outward`).set(auth(ops)).send({ ...base(), chequeEnclosed: true, cheques: [{ ...rows[0], chequeNo: '12' }] })).status).toBe(400)
    expect((await api().post(`${P}/courier/outward`).set(auth(ops)).send({ ...base(), chequeEnclosed: true, cheques: [{ ...rows[0], amountPaise: 0 }] })).status).toBe(400)

    const o = await api().post(`${P}/courier/outward`).set(auth(ops)).send({ ...base(), awb: 'D-CHQ-1', chequeEnclosed: true, cheques: rows })
    expect(o.status).toBe(201)
    expect(o.body.chequeEnclosed).toBe(true)
    expect(o.body.cheques.map((c: any) => [c.seq, c.chequeNo, c.payee])).toEqual([[1, '000123', 'Agra Nodal Office'], [2, '000124', 'Ramesh Traders']])
    expect(o.body.cheques[1].purpose).toBe('')

    // older-style body (no new fields) still works
    const old = await api().post(`${P}/courier/outward`).set(auth(ops)).send(base())
    expect(old.status).toBe(201)
    expect(old.body.chequeEnclosed).toBe(false)
    expect(old.body.cheques).toEqual([])

    const csv = await api().get(`${P}/courier/export/outward.csv`).set(auth(ops))
    expect(csv.status).toBe(200)
    expect(csv.text).toContain('Cheque details')
    expect(csv.text).toContain('1. #000123 dt 2026-12-15 HDFC Bank INR 5000.00 to Agra Nodal Office (Security deposit); 2. #000124')
  })
})
