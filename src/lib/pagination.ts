import { z } from 'zod'
import type { FilterQuery, Model } from 'mongoose'

export const paginationQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(25),
  sort: z.string().regex(/^-?[A-Za-z0-9_.]+$/).optional(),
  q: z.string().trim().max(100).optional(),
})
export type PaginationQuery = z.infer<typeof paginationQuery>

export type Page<T> = { items: T[]; page: number; limit: number; total: number; pages: number }

export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Builds a case-insensitive "contains" $or over `fields` for the free-text `q`. */
export function textFilter(q: string | undefined, fields: string[]): FilterQuery<any> {
  if (!q) return {}
  const rx = new RegExp(escapeRegex(q), 'i')
  return { $or: fields.map((f) => ({ [f]: rx })) }
}

/** Copies only the listed exact-match filters that are present in `query`. */
export function pickFilters(query: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of keys) if (query[k] !== undefined && query[k] !== '') out[k] = query[k]
  return out
}

/** Paginated find with total count. */
export async function paginate<T>(
  model: Model<T>,
  filter: FilterQuery<T>,
  p: Pick<PaginationQuery, 'page' | 'limit' | 'sort'>,
  opts: { defaultSort?: string; projection?: Record<string, 0 | 1> } = {},
): Promise<Page<T>> {
  const sort = p.sort ?? opts.defaultSort ?? '-createdAt'
  const [items, total] = await Promise.all([
    model.find(filter, opts.projection).sort(sort).skip((p.page - 1) * p.limit).limit(p.limit).lean<T[]>(),
    model.countDocuments(filter),
  ])
  return { items, page: p.page, limit: p.limit, total, pages: Math.max(1, Math.ceil(total / p.limit)) }
}
