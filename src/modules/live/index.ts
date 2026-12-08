// Live change feed (08.12.2026: "data is updated in real time across the whole panel").
// Every successful mutating API request is announced to all signed-in staff browsers over Server-Sent Events.
// The event carries only the area that changed (first two path segments) and who changed it — never record data;
// each screen re-reads through its own guarded API, so RBAC / masking stay where they are.
// In-process fan-out: fine for one API instance (local, the single EC2 box). Several instances would need a shared
// bus (Mongo change stream / Redis pub-sub) behind `publishChange`.
import { EventEmitter } from 'node:events'
import { Router, type NextFunction, type Request, type Response } from 'express'
import { currentActor, getContext } from '../../lib/context.js'

export type LiveChange = { id: number; at: string; method: string; area: string; path: string; by?: string; byName?: string }
const bus = new EventEmitter()
bus.setMaxListeners(0)
let seq = 0
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
// Writes that change nothing anyone else is looking at.
const QUIET = /^\/(auth|live|telemetry|site-meta\/(drafts|column-prefs))(\/|$)|\/(read|seen|heartbeat)$/

export function publishChange(c: Omit<LiveChange, 'id' | 'at'>) {
  bus.emit('change', { ...c, id: ++seq, at: new Date().toISOString() } satisfies LiveChange)
}

/** Express middleware (mounted on the API prefix): announce each successful write once the response is sent. */
export function liveMutations(prefix: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!MUTATING.has(req.method)) return next()
    const ctx = getContext() // the request's context object; authenticate fills in the actor later
    res.on('finish', () => {
      if (res.statusCode >= 400) return
      const full = (req.originalUrl ?? req.url).split('?')[0] ?? ''
      const path = full.startsWith(prefix) ? full.slice(prefix.length) || '/' : full
      if (QUIET.test(path)) return
      const area = path.split('/').filter(Boolean).slice(0, 2).join('/')
      const actor = ctx?.actor ?? currentActor()
      publishChange({ method: req.method, area, path, by: actor.userId, byName: actor.name })
    })
    next()
  }
}

/** GET /live/stream — text/event-stream of `change` events (+ a ping every 25 s to keep proxies from closing it). */
export function liveRouter() {
  const r = Router()
  r.get('/stream', (req, res) => {
    res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
    res.flushHeaders?.()
    res.write(`retry: 3000\nevent: hello\ndata: {"seq":${seq}}\n\n`)
    const send = (c: LiveChange) => res.write(`id: ${c.id}\nevent: change\ndata: ${JSON.stringify(c)}\n\n`)
    const ping = setInterval(() => res.write(`: ping\n\n`), 25_000)
    bus.on('change', send)
    req.on('close', () => {
      clearInterval(ping)
      bus.off('change', send)
    })
  })
  return r
}
