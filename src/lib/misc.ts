export const MIN = 60_000
export const HOUR = 3_600_000
export const DAY = 86_400_000
export const addMs = (d: Date, ms: number) => new Date(d.getTime() + ms)

export function maskEmail(email: string) {
  const [user = '', domain = ''] = email.split('@')
  return `${user.slice(0, 2)}••••@${domain}`
}
export const maskMobile = (m: string) => `+91 ••••• ••${m.replace(/\D/g, '').slice(-2)}`

/** Recursively converts Mongoose docs / ObjectIds / Dates into plain JSON values. */
export const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T
