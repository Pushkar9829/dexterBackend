import { createHash } from 'node:crypto'
import { logger } from '../lib/logger.js'

// KYC verification provider (Phase 5: PAN / Aadhaar-permitted / bank account verification APIs).
// The dev implementation is deterministic and never leaves this machine.

export type PanCheckInput = { pan: string; name: string; dob?: string }
export type PanCheckResult = { ok: boolean; panStatus: 'Active' | 'Inactive' | 'Invalid'; nameMatch: number; providerRef: string; checkedAt: Date; error?: string }
export type BankCheckInput = { accountNo: string; ifsc: string; name: string }
export type BankCheckResult = { ok: boolean; accountExists: boolean; nameMatch: number; providerRef: string; checkedAt: Date; error?: string }

export interface KycProvider {
  readonly name: string
  verifyPan(input: PanCheckInput): Promise<PanCheckResult>
  verifyBank(input: BankCheckInput): Promise<BankCheckResult>
}

const PAN_RX = /^[A-Z]{5}\d{4}[A-Z]$/
const score = (s: string) => {
  const h = createHash('sha256').update(s).digest()
  return 80 + (h[0]! % 21) // 80..100
}

/** Dev provider: format-checks PAN / IFSC and returns a stable pseudo name-match score. */
export class DevKycProvider implements KycProvider {
  readonly name = 'dev'
  readonly calls: { kind: 'pan' | 'bank'; at: Date }[] = []
  async verifyPan(input: PanCheckInput): Promise<PanCheckResult> {
    this.calls.unshift({ kind: 'pan', at: new Date() })
    const pan = input.pan.trim().toUpperCase()
    const ref = `kyc-dev-${createHash('sha1').update(pan).digest('hex').slice(0, 10)}`
    logger.info({ pan: `${pan.slice(0, 3)}•••••${pan.slice(-2)}` }, '[kyc:dev] PAN check')
    if (!PAN_RX.test(pan)) return { ok: false, panStatus: 'Invalid', nameMatch: 0, providerRef: ref, checkedAt: new Date(), error: 'PAN format is invalid' }
    return { ok: true, panStatus: 'Active', nameMatch: score(`${pan}|${input.name.toLowerCase()}`), providerRef: ref, checkedAt: new Date() }
  }
  async verifyBank(input: BankCheckInput): Promise<BankCheckResult> {
    this.calls.unshift({ kind: 'bank', at: new Date() })
    const ref = `bank-dev-${createHash('sha1').update(input.accountNo + input.ifsc).digest('hex').slice(0, 10)}`
    const ok = /^\d{9,18}$/.test(input.accountNo) && /^[A-Z]{4}0[A-Z0-9]{6}$/.test(input.ifsc)
    return { ok, accountExists: ok, nameMatch: ok ? score(`${input.accountNo}|${input.name.toLowerCase()}`) : 0, providerRef: ref, checkedAt: new Date(), error: ok ? undefined : 'Account number / IFSC invalid' }
  }
}

let current: KycProvider = new DevKycProvider()
export const kycProvider = (): KycProvider => current
/** Swap the provider (tests / Phase 5 integration). */
export function setKycProvider(p: KycProvider) {
  current = p
}
