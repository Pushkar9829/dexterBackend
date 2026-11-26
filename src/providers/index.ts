import { env } from '../config/env.js'
import { selectEmailProvider, type EmailProvider } from './email.js'
import { selectSmsProvider, type SmsProvider } from './sms.js'
import { selectStorageProvider, type StorageProvider } from './storage.js'

export type Providers = { email: EmailProvider; sms: SmsProvider; storage: StorageProvider }

/** Chosen by EMAIL_PROVIDER / SMS_PROVIDER / STORAGE_PROVIDER; the dev implementations are the defaults. */
function build(): Providers {
  return { email: selectEmailProvider(env), sms: selectSmsProvider(env), storage: selectStorageProvider(env) }
}

/** Provider registry. Swappable in tests via `setProviders`. */
export const providers: Providers = build()
export function setProviders(p: Partial<Providers>) {
  Object.assign(providers, p)
}
export type { EmailProvider, SmsProvider, StorageProvider }
