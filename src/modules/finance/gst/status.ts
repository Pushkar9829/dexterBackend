// Client 13.12.2026: a franchise's GST status (GST mapping › GST Status) and its GST documents go together.
//  · GST Not Applicable → no GST certificate can be uploaded for the franchise (application record, KYC case).
//  · A GST certificate already uploaded → the GST mapping cannot be set to Not Applicable.
//  · Not Applicable → Applicable: the CRM executive changes the GST mapping first; uploads open after that.
// The franchise's GST status is its latest GST mapping (any state except Rejected). No mapping = uploads allowed.
import { conflict } from '../../../lib/errors.js'
import { sess } from '../../../db/transaction.js'
import { KycCase, OnboardingApplication } from '../../onboarding/model.js'
import { financeModel } from '../engine.js'

type Mapping = { gstStatus?: 'Applicable' | 'Not Applicable' }

/** The franchise's GST status from its latest GST mapping, or null when it has none. */
export async function franchiseGstStatus(frId: string): Promise<'Applicable' | 'Not Applicable' | null> {
  const rec = await financeModel<Mapping>('gst-mappings').findOne({ frId, status: { $ne: 'Rejected' } }, { data: 1 }, sess()).sort({ updatedAt: -1 }).lean()
  return rec ? (rec.data.gstStatus ?? 'Applicable') : null
}

/** Refuse a GST certificate upload while the franchise's GST mapping says Not Applicable. */
export async function assertGstUploadAllowed(frId: string | undefined) {
  if (frId && (await franchiseGstStatus(frId)) === 'Not Applicable')
    throw conflict('GST is Not Applicable for this franchise. The CRM executive must first change its GST mapping to Applicable; then the GST certificate can be uploaded.', 'GST_NOT_APPLICABLE')
}

/** True when a GST certificate is on record for the franchise (application record or KYC case). */
export async function franchiseHasGstDocument(frId: string) {
  const [app, kyc] = await Promise.all([
    OnboardingApplication.findOne({ 'network.frId': frId }, { gst: 1, form: 1 }, sess()).lean(),
    KycCase.find({ franchiseId: frId }, { docs: 1 }, sess()).lean(),
  ])
  const form = (app?.form ?? {}) as Record<string, any>
  const formFile = [form.documents?.[5]?.file, form.gstCertificateDoc, form.gstCertificate].some((f) => f && typeof f === 'object' && f.name)
  return !!(app?.gst?.name || formFile || kyc.some((k) => k.docs.some((d) => d.type === 'GST' && d.versions.length > 0)))
}
