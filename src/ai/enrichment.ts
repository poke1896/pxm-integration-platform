// AI content enrichment with guardrails and human review.
//
// 1. Only catalog facts go into the prompt (brand, name, size, ingredients...).
// 2. The model must answer JSON; the answer is validated with a schema.
// 3. Deterministic guardrails reject copy that invents numbers, makes health
//    claims or drops the brand.
// 4. Nothing is written to the product: the result becomes a *suggestion* that a
//    person approves or rejects. Approval writes through the normal update path,
//    so it is versioned, audited and sends the product back through review.
//
// Providers: Claude (Anthropic SDK), Gemini (REST), or a deterministic template
// provider used in tests and in the public demo (no API key, no cost).

import { randomUUID } from 'node:crypto'
import Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'
import type { Locale, Product } from '../domain/types.js'
import { resolveProduct } from '../domain/values.js'
import type { CatalogStore } from '../store/catalog-store.js'

export const CopySchema = z.object({
  description: z.string().min(40).max(600),
  bullet_features: z.string().min(10).max(300),
})
export type Copy = z.infer<typeof CopySchema>

export interface CopyProvider {
  readonly name: string
  generate(facts: Record<string, unknown>, locale: Locale): Promise<unknown>
}

const SYSTEM_PROMPT = `You write supermarket product copy for an e-commerce catalog.
Use ONLY the facts provided. Do not invent numbers, certifications, awards or health benefits.
Always mention the brand. Write in the requested language.
Answer with a single JSON object: {"description": string (2-3 sentences), "bullet_features": string (3 short features separated by " · ")}. No markdown.`

export class ClaudeProvider implements CopyProvider {
  readonly name = 'claude'
  private readonly client: Anthropic

  constructor(apiKey?: string, private readonly model = 'claude-opus-5-5') {
    this.client = apiKey ? new Anthropic({ apiKey }) : new Anthropic()
  }

  async generate(facts: Record<string, unknown>, locale: Locale): Promise<unknown> {
    const response = await this.client.beta.messages.create({
      model: this.model,
      max_tokens: 2000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low' },
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: `Language: ${locale}\nFacts:\n${JSON.stringify(facts, null, 2)}` }],
    })
    if (response.stop_reason === 'refusal') throw new Error('the model declined this request')
    const text = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
    return JSON.parse(text.replace(/^```(?:json)?|```$/g, '').trim())
  }
}

export class GeminiProvider implements CopyProvider {
  readonly name = 'gemini'

  constructor(
    private readonly apiKey: string,
    private readonly model = 'gemini-2.5-flash',
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async generate(facts: Record<string, unknown>, locale: Locale): Promise<unknown> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`
    const res = await this.fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: 'user', parts: [{ text: `Language: ${locale}\nFacts:\n${JSON.stringify(facts)}` }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.4 },
      }),
      signal: AbortSignal.timeout(20_000),
    })
    if (!res.ok) throw new Error(`Gemini API error ${res.status}`)
    const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] }
    const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? ''
    return JSON.parse(text)
  }
}

/** Deterministic copy from the facts: no network, no cost, same output every time. */
export class TemplateProvider implements CopyProvider {
  readonly name = 'template'

  generate(facts: Record<string, unknown>, locale: Locale): Promise<unknown> {
    const f = facts as Record<string, string | number | null>
    const size = f.net_content ? `${f.net_content} ${f.unit_of_measure ?? ''}`.trim() : ''
    if (locale === 'en-US') {
      return Promise.resolve({
        description: `${f.name} by ${f.brand}${f.flavor ? `, ${f.flavor}` : ''}${size ? ` in a ${size} pack` : ''}. ${f.country_of_origin ? `Produced in ${f.country_of_origin}.` : ''} Ideal for the weekly shop.`.replace(/\s+/g, ' ').trim(),
        bullet_features: [f.brand, size || null, f.allergens && f.allergens !== 'none' ? `Contains: ${f.allergens}` : 'No listed allergens'].filter(Boolean).join(' · '),
      })
    }
    return Promise.resolve({
      description: `${f.name} ${f.brand}${f.flavor ? `, sabor ${f.flavor}` : ''}${size ? ` en presentación de ${size}` : ''}. ${f.country_of_origin ? `Producto de ${f.country_of_origin}.` : ''} Ideal para el súper de la semana.`.replace(/\s+/g, ' ').trim(),
      bullet_features: [f.brand, size || null, f.allergens && f.allergens !== 'none' ? `Contiene: ${f.allergens}` : 'Sin alérgenos declarados'].filter(Boolean).join(' · '),
    })
  }
}

const HEALTH_CLAIMS = /\b(cura|curar|cures?|heal|sana|adelgaza|weight loss|garantizad|guaranteed|clinically|clínicamente|milagro|miracle|100\s?%\s?natural)\b/i

/** Checks that do not trust the model: returns the list of problems (empty = OK). */
export function guardrails(copy: Copy, facts: Record<string, unknown>): string[] {
  const problems: string[] = []
  const all = `${copy.description} ${copy.bullet_features}`
  const brand = String(facts.brand ?? '')
  if (brand && !all.toLowerCase().includes(brand.toLowerCase())) problems.push('brand is not mentioned')
  if (HEALTH_CLAIMS.test(all)) problems.push('contains a health or absolute claim')
  const allowedNumbers = new Set(JSON.stringify(facts).match(/\d+/g) ?? [])
  for (const n of all.match(/\d+/g) ?? []) {
    if (!allowedNumbers.has(n)) problems.push(`number "${n}" is not in the product data`)
  }
  if (/<[a-z/][^>]*>/i.test(all)) problems.push('contains HTML')
  return problems
}

export interface Suggestion {
  id: string
  productId: string
  locale: Locale
  provider: string
  baseVersion: number
  copy: Copy
  status: 'pending' | 'approved' | 'rejected'
  createdAt: string
  decidedBy?: string
  reason?: string
}

export class EnrichmentService {
  private readonly suggestions = new Map<string, Suggestion>()

  constructor(
    private readonly store: CatalogStore,
    private readonly provider: CopyProvider,
  ) {}

  facts(p: Product, locale: Locale): Record<string, unknown> {
    const v = resolveProduct(p, this.store.parentOf(p), locale).values
    const keep = ['brand', 'name', 'flavor', 'category', 'net_content', 'unit_of_measure', 'ingredients', 'allergens', 'country_of_origin']
    return Object.fromEntries(keep.filter((k) => v[k] !== null && v[k] !== undefined).map((k) => [k, v[k]]))
  }

  async suggest(productId: string, locale: Locale): Promise<Suggestion> {
    const p = this.store.get(productId)
    if (!p) throw new Error(`product ${productId} not found`)
    const facts = this.facts(p, locale)
    const raw = await this.provider.generate(facts, locale)
    const parsed = CopySchema.safeParse(raw)
    if (!parsed.success) throw new Error(`AI output rejected by schema: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`)
    const problems = guardrails(parsed.data, facts)
    if (problems.length) throw new Error(`AI output rejected by guardrails: ${problems.join('; ')}`)
    const s: Suggestion = {
      id: `sug_${randomUUID().slice(0, 12)}`,
      productId,
      locale,
      provider: this.provider.name,
      baseVersion: p.version,
      copy: parsed.data,
      status: 'pending',
      createdAt: new Date().toISOString(),
    }
    this.suggestions.set(s.id, s)
    return s
  }

  get(id: string): Suggestion | undefined {
    return this.suggestions.get(id)
  }

  list(productId?: string): Suggestion[] {
    return [...this.suggestions.values()].filter((s) => !productId || s.productId === productId)
  }

  /** Human decision. Approval writes the copy as a normal, audited product update. */
  decide(id: string, decision: 'approve' | 'reject', actor: string, reason?: string): Suggestion {
    const s = this.suggestions.get(id)
    if (!s) throw new Error(`suggestion ${id} not found`)
    if (s.status !== 'pending') throw new Error(`suggestion already ${s.status}`)
    if (decision === 'approve') {
      this.store.update(
        s.productId,
        { description: { [s.locale]: s.copy.description }, bullet_features: { [s.locale]: s.copy.bullet_features } },
        `${actor} (approved AI suggestion ${s.id})`,
      )
      s.status = 'approved'
    } else {
      s.status = 'rejected'
      if (reason) s.reason = reason
    }
    s.decidedBy = actor
    return s
  }
}

export function providerFromEnv(env: NodeJS.ProcessEnv = process.env): CopyProvider {
  if (env.AI_PROVIDER === 'claude') return new ClaudeProvider(env.ANTHROPIC_API_KEY)
  if (env.AI_PROVIDER === 'gemini' && env.GEMINI_API_KEY) return new GeminiProvider(env.GEMINI_API_KEY)
  return new TemplateProvider()
}
