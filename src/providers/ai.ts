// AI provider (Operations B — AI Overview, complaint assistance).
// READ-ONLY by design: the AI only produces observations / suggestions for a person to review. No service ever
// approves, verifies, closes or changes a record based on AI output.
//
// When ANTHROPIC_API_KEY is set the Anthropic provider is used (model claude-sonnet-5-5). NOTE: that sends the
// operational facts in the prompt to the Anthropic API — leave the key unset to keep all data on this machine.
// Without the key a rules-based development provider runs locally.
import Anthropic from '@anthropic-ai/sdk'
import { logger } from '../lib/logger.js'

export type Severity = 'High' | 'Medium' | 'Low' | 'Info'
export type Fact = { id: string; area: string; severity: Severity; text: string }
export type Observation = { text: string; severity: Severity; area: string; refs: string[] }
export type ObserveResult = { provider: string; model?: string; readOnly: true; observations: Observation[]; generatedAt: string }
export type ComplaintFacts = { complaintId: string; atmId: string; category: string; subcategory: string; priority: string; title: string; details: string; status: string; updates: string[]; repeatCount: number; slaBreached: boolean }
export type ComplaintAdvice = { provider: string; model?: string; readOnly: true; summary: string; nextAction: string; suggestedPriority?: string; reason: string }

export interface AiProvider {
  readonly name: string
  observe(facts: Fact[], counts: Record<string, number>): Promise<ObserveResult>
  adviseComplaint(c: ComplaintFacts): Promise<ComplaintAdvice>
}

const SEV_RANK: Record<Severity, number> = { High: 0, Medium: 1, Low: 2, Info: 3 }

/** Local, deterministic rules (also the fallback when the Anthropic call fails). */
export class RulesAiProvider implements AiProvider {
  readonly name = 'rules-dev'
  async observe(facts: Fact[], counts: Record<string, number>): Promise<ObserveResult> {
    const byArea = new Map<string, Fact[]>()
    for (const f of facts) byArea.set(f.area, [...(byArea.get(f.area) ?? []), f])
    const observations: Observation[] = [...byArea.entries()].map(([area, list]) => {
      const sorted = [...list].sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity])
      const high = list.filter((f) => f.severity === 'High').length
      return {
        area,
        severity: sorted[0]!.severity,
        refs: sorted.slice(0, 5).map((f) => f.id),
        text: `${area}: ${list.length} item(s) need attention${high ? `, ${high} high priority` : ''}. First: ${sorted[0]!.text}`,
      }
    })
    if (counts.overdueTasks) observations.push({ area: 'Tasks', severity: counts.overdueTasks > 10 ? 'High' : 'Medium', refs: [], text: `${counts.overdueTasks} workflow task(s) are overdue — review the escalation queue.` })
    if (!observations.length) observations.push({ area: 'Operations', severity: 'Info', refs: [], text: 'No exceptions found in the current data.' })
    observations.sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity])
    return { provider: this.name, readOnly: true, observations, generatedAt: new Date().toISOString() }
  }
  async adviseComplaint(c: ComplaintFacts): Promise<ComplaintAdvice> {
    const repeat = c.repeatCount >= 2
    const nextAction = c.status !== 'Open' ? 'Confirm the resolution with the franchise and close the complaint.' : c.updates.length ? 'Follow up with the assigned engineer on the last update and confirm an ETA.' : 'Assign an engineer and schedule a site visit.'
    return {
      provider: this.name,
      readOnly: true,
      summary: `${c.priority} ${c.category} / ${c.subcategory} complaint at ${c.atmId}: ${c.title}.${c.slaBreached ? ' SLA breached.' : ''}`,
      nextAction: repeat ? `${nextAction} Recurring issue (${c.repeatCount} similar complaints) — consider a root-cause visit / component replacement.` : nextAction,
      suggestedPriority: repeat && (c.priority === 'Low' || c.priority === 'Medium') ? 'High' : undefined,
      reason: repeat ? 'Repeated complaints of the same category at this ATM.' : 'Standard handling for the complaint state.',
    }
  }
}

const OBS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['observations'],
  properties: {
    observations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'severity', 'area', 'refs'],
        properties: { text: { type: 'string' }, severity: { type: 'string', enum: ['High', 'Medium', 'Low', 'Info'] }, area: { type: 'string' }, refs: { type: 'array', items: { type: 'string' } } },
      },
    },
  },
}
const ADVICE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'nextAction', 'suggestedPriority', 'reason'],
  properties: { summary: { type: 'string' }, nextAction: { type: 'string' }, suggestedPriority: { type: 'string', enum: ['Critical', 'High', 'Medium', 'Low', 'Unchanged'] }, reason: { type: 'string' } },
}
const SYSTEM =
  'You are an operations analyst for an ATM network operator in India (Dexter India). You review operational exceptions and write short, factual observations for staff. ' +
  'You are advisory only: never state that anything has been approved, verified, closed or changed. Only use the facts given; do not invent record ids. Amounts are in rupees unless stated.'

/** Anthropic implementation (only constructed when ANTHROPIC_API_KEY is set). */
export class AnthropicAiProvider implements AiProvider {
  readonly name = 'anthropic'
  readonly model = 'claude-sonnet-5-5'
  private readonly client: Anthropic
  private readonly fallback = new RulesAiProvider()
  constructor(apiKey: string) {
    this.client = new Anthropic({ apiKey, timeout: 60_000, maxRetries: 2 })
  }
  private async json<T>(prompt: string, schema: Record<string, unknown>): Promise<T | null> {
    try {
      const res = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: 4000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'low', format: { type: 'json_schema', schema } },
        system: SYSTEM,
        messages: [{ role: 'user', content: prompt }],
      })
      if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') {
        logger.warn({ stop: res.stop_reason }, 'AI provider returned no usable answer')
        return null
      }
      const text = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
      return JSON.parse(text) as T
    } catch (err) {
      if (err instanceof Anthropic.APIError) logger.error({ status: err.status, msg: err.message }, 'AI provider API error')
      else logger.error({ err }, 'AI provider failed')
      return null
    }
  }
  async observe(facts: Fact[], counts: Record<string, number>): Promise<ObserveResult> {
    const prompt = `Operational counts:\n${JSON.stringify(counts)}\n\nRule-detected exceptions (id | area | severity | text):\n${facts
      .slice(0, 150)
      .map((f) => `${f.id} | ${f.area} | ${f.severity} | ${f.text}`)
      .join('\n')}\n\nWrite at most 8 observations prioritising risk and overdue work. Put the related exception ids in refs.`
    const out = await this.json<{ observations: Observation[] }>(prompt, OBS_SCHEMA)
    if (!out) return this.fallback.observe(facts, counts)
    return { provider: this.name, model: this.model, readOnly: true, observations: out.observations, generatedAt: new Date().toISOString() }
  }
  async adviseComplaint(c: ComplaintFacts): Promise<ComplaintAdvice> {
    const out = await this.json<{ summary: string; nextAction: string; suggestedPriority: string; reason: string }>(`Complaint facts:\n${JSON.stringify(c)}\n\nSummarise it in one or two sentences and suggest the next action.`, ADVICE_SCHEMA)
    if (!out) return this.fallback.adviseComplaint(c)
    return { provider: this.name, model: this.model, readOnly: true, summary: out.summary, nextAction: out.nextAction, suggestedPriority: out.suggestedPriority === 'Unchanged' ? undefined : out.suggestedPriority, reason: out.reason }
  }
}

let current: AiProvider = process.env.ANTHROPIC_API_KEY ? new AnthropicAiProvider(process.env.ANTHROPIC_API_KEY) : new RulesAiProvider()
export const aiProvider = () => current
export function setAiProvider(p: AiProvider) {
  current = p
}
