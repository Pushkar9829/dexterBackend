import { createHash } from 'node:crypto'
import { logger } from '../lib/logger.js'

// e-Sign provider (Phase 5: Aadhaar e-Sign / DSC for agreements). Dev impl records the request locally.

export type ESignRequest = { documentRef: string; fileId?: string; signer: { name: string; email?: string; mobile?: string }; reason: string }
export type ESignStatus = 'Requested' | 'Signed' | 'Declined' | 'Expired'
export type ESignResult = { ok: boolean; requestId: string; status: ESignStatus; signingUrl?: string; error?: string }

export interface ESignProvider {
  readonly name: string
  request(req: ESignRequest): Promise<ESignResult>
  status(requestId: string): Promise<{ requestId: string; status: ESignStatus; signedAt?: Date }>
}

/** Dev provider: every request is "Requested" and turns "Signed" on the first status poll. */
export class DevESignProvider implements ESignProvider {
  readonly name = 'dev'
  private readonly store = new Map<string, { status: ESignStatus; signedAt?: Date }>()
  async request(req: ESignRequest): Promise<ESignResult> {
    const requestId = `esign-dev-${createHash('sha1').update(`${req.documentRef}|${Date.now()}|${Math.random()}`).digest('hex').slice(0, 12)}`
    this.store.set(requestId, { status: 'Requested' })
    logger.info({ documentRef: req.documentRef, requestId }, '[esign:dev] signature requested')
    return { ok: true, requestId, status: 'Requested', signingUrl: `https://esign.invalid/${requestId}` }
  }
  async status(requestId: string) {
    const s = this.store.get(requestId)
    if (!s) return { requestId, status: 'Expired' as ESignStatus }
    if (s.status === 'Requested') {
      s.status = 'Signed'
      s.signedAt = new Date()
    }
    return { requestId, status: s.status, signedAt: s.signedAt }
  }
}

let current: ESignProvider = new DevESignProvider()
export const esignProvider = (): ESignProvider => current
export function setESignProvider(p: ESignProvider) {
  current = p
}
