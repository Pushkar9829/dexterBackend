// Basic Prometheus metrics: request counters / latency histogram + process gauges. GET /metrics is served only when
// METRICS_TOKEN is set and the caller sends `Authorization: Bearer <METRICS_TOKEN>` (constant-time compare).
import { timingSafeEqual } from 'node:crypto'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { NextFunction, Request, Response } from 'express'
import { env } from '../config/env.js'
import { dbState } from '../db/connection.js'

const BUCKETS = [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]
const requests = new Map<string, number>() // `${method}|${status}` → count
const hist = { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 }
let inFlight = 0
const loop = monitorEventLoopDelay({ resolution: 20 })
loop.enable()

/** Counts every request (status code, method) and its latency. */
export function requestMetrics(req: Request, res: Response, next: NextFunction) {
  const start = process.hrtime.bigint()
  inFlight++
  res.once('close', () => {
    inFlight--
    const sec = Number(process.hrtime.bigint() - start) / 1e9
    const key = `${req.method}|${res.statusCode}`
    requests.set(key, (requests.get(key) ?? 0) + 1)
    hist.sum += sec
    hist.count++
    BUCKETS.forEach((b, i) => {
      if (sec <= b) hist.buckets[i]!++
    })
  })
  next()
}

export function renderMetrics(): string {
  const mem = process.memoryUsage()
  const cpu = process.cpuUsage()
  const out: string[] = []
  const metric = (name: string, type: 'counter' | 'gauge' | 'histogram', help: string, lines: string[]) => out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...lines)
  metric('http_requests_total', 'counter', 'HTTP requests by method and status code', [...requests].map(([k, v]) => {
    const [method, status] = k.split('|')
    return `http_requests_total{method="${method}",status="${status}"} ${v}`
  }))
  metric('http_request_duration_seconds', 'histogram', 'HTTP request latency', [
    ...BUCKETS.map((b, i) => `http_request_duration_seconds_bucket{le="${b}"} ${hist.buckets[i]}`),
    `http_request_duration_seconds_bucket{le="+Inf"} ${hist.count}`,
    `http_request_duration_seconds_sum ${hist.sum.toFixed(6)}`,
    `http_request_duration_seconds_count ${hist.count}`,
  ])
  metric('http_requests_in_flight', 'gauge', 'Requests being served', [`http_requests_in_flight ${inFlight}`])
  metric('process_resident_memory_bytes', 'gauge', 'Resident memory', [`process_resident_memory_bytes ${mem.rss}`])
  metric('nodejs_heap_used_bytes', 'gauge', 'V8 heap used', [`nodejs_heap_used_bytes ${mem.heapUsed}`])
  metric('process_cpu_seconds_total', 'counter', 'User + system CPU time', [`process_cpu_seconds_total ${((cpu.user + cpu.system) / 1e6).toFixed(3)}`])
  metric('process_uptime_seconds', 'gauge', 'Process uptime', [`process_uptime_seconds ${Math.round(process.uptime())}`])
  metric('nodejs_eventloop_delay_p99_seconds', 'gauge', 'Event loop delay p99', [`nodejs_eventloop_delay_p99_seconds ${(loop.percentile(99) / 1e9).toFixed(6)}`])
  metric('mongodb_connected', 'gauge', '1 when the MongoDB connection is up', [`mongodb_connected ${dbState() === 'connected' ? 1 : 0}`])
  return out.join('\n') + '\n'
}

const tokenOk = (header: string | undefined, token: string) => {
  const got = Buffer.from(header?.replace(/^Bearer\s+/i, '') ?? '')
  const want = Buffer.from(token)
  return got.length === want.length && timingSafeEqual(got, want)
}

/** GET /metrics — 404 when METRICS_TOKEN is unset, 401 without the right bearer token. */
export function metricsHandler(req: Request, res: Response) {
  const token = env.METRICS_TOKEN
  if (!token) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } })
  if (!tokenOk(req.header('authorization'), token)) return res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Metrics token required' } })
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.send(renderMetrics())
}
