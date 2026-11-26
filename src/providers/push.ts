import { logger } from '../lib/logger.js'

// Mobile push provider — FCM interface (Phase 5: firebase-admin messaging). Dev impl logs to the console.

export type PushMessage = {
  /** FCM registration tokens, or a topic like "role:Franchisee" / "fr:FR-UP-00305" / "user:USR-009". */
  to: string[]
  title: string
  body: string
  data?: Record<string, string>
  priority?: 'high' | 'normal'
}
export type PushResult = { ok: boolean; sent: number; failed: number; providerId?: string; error?: string }

export interface PushProvider {
  readonly name: string
  send(msg: PushMessage): Promise<PushResult>
}

/** Development provider: logs and keeps the last 200 messages in memory (tests read `outbox`). */
export class ConsolePushProvider implements PushProvider {
  readonly name = 'console'
  readonly outbox: (PushMessage & { at: Date })[] = []
  async send(msg: PushMessage): Promise<PushResult> {
    this.outbox.unshift({ ...msg, at: new Date() })
    this.outbox.length = Math.min(this.outbox.length, 200)
    logger.info({ to: msg.to.length, title: msg.title }, '[push:console] message')
    return { ok: true, sent: msg.to.length, failed: 0, providerId: `push-console-${Date.now()}` }
  }
}

let current: PushProvider = new ConsolePushProvider()
export const pushProvider = (): PushProvider => current
export function setPushProvider(p: PushProvider) {
  current = p
}
