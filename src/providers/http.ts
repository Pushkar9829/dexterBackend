// Minimal HTTPS helper for provider integrations (plain fetch, timeout, JSON). `fetch` is injectable so unit tests
// never touch the network.
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export class ProviderHttpError extends Error {
  constructor(
    readonly provider: string,
    readonly status: number,
    message: string,
    readonly body?: unknown,
  ) {
    super(message)
  }
}

export async function requestJson<T = unknown>(
  provider: string,
  url: string,
  init: RequestInit & { timeoutMs?: number; fetchImpl?: FetchLike } = {},
): Promise<T> {
  const { timeoutMs = 15_000, fetchImpl = fetch, ...rest } = init
  const res = await fetchImpl(url, { ...rest, signal: AbortSignal.timeout(timeoutMs) })
  const text = await res.text()
  let body: unknown = text
  try {
    body = text ? JSON.parse(text) : undefined
  } catch {
    /* non-JSON body */
  }
  if (!res.ok) {
    const msg = typeof body === 'object' && body ? JSON.stringify(body).slice(0, 300) : String(text).slice(0, 300)
    throw new ProviderHttpError(provider, res.status, `${provider} HTTP ${res.status}: ${msg}`, body)
  }
  return body as T
}

export const basicAuth = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
