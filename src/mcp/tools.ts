// MCP tools: let an AI agent (Claude Desktop, Claude Code, Cursor...) work with the
// catalog through the same REST API humans and integrations use.
//
// Every tool call goes through HTTP with an API key, so the agent gets exactly the
// permissions of that key: the workflow guards, validation, optimistic concurrency
// and audit trail all apply. The agent cannot do anything a person with the same
// key could not do.

import { z } from 'zod'

export type ApiCaller = (path: string, init?: { method?: string; body?: unknown }) => Promise<{ status: number; body: unknown }>

export interface ToolDef {
  name: string
  title: string
  description: string
  input: z.ZodRawShape
  readOnly: boolean
  run: (args: Record<string, unknown>, api: ApiCaller) => Promise<unknown>
}

const q = (params: Record<string, unknown>) =>
  new URLSearchParams(Object.entries(params).flatMap(([k, v]): [string, string][] => (v === undefined || v === null || v === '' ? [] : [[k, String(v)]]))).toString()

/** Keep agent context small: summaries instead of full product documents. */
function summarize(p: Record<string, unknown>) {
  const resolved = (p.resolved as { values?: Record<string, unknown> } | undefined)?.values ?? {}
  return {
    id: p.id,
    sku: p.sku,
    state: p.state,
    version: p.version,
    title: resolved.display_title,
    price_with_tax: resolved.price_with_tax,
    availability: resolved.availability,
    readiness: (p.readiness as { channel: string; score: number; ready: boolean }[] | undefined)?.map((r) => `${r.channel}: ${r.score}%${r.ready ? ' ready' : ''}`),
    nextStates: p.nextStates,
  }
}

const ok = (r: { status: number; body: unknown }) => {
  if (r.status >= 400) {
    const b = r.body as { title?: string; detail?: string; errors?: unknown }
    throw new Error(`${r.status} ${b.title ?? 'error'}${b.detail ? `: ${b.detail}` : ''}${b.errors ? ` ${JSON.stringify(b.errors)}` : ''}`)
  }
  return r.body
}

export const TOOLS: readonly ToolDef[] = [
  {
    name: 'search_products',
    title: 'Search products',
    description: 'Search the catalog by text, category or workflow state. Returns compact summaries and a cursor for the next page.',
    input: {
      q: z.string().max(100).optional().describe('free text: SKU, name or brand'),
      category: z.string().optional(),
      state: z.enum(['draft', 'enrichment', 'review', 'approved', 'published', 'archived']).optional(),
      cursor: z.string().optional(),
      limit: z.number().int().min(1).max(50).default(10),
    },
    readOnly: true,
    run: async (a, api) => {
      const body = ok(await api(`/api/v1/products?${q(a)}`)) as { items: Record<string, unknown>[]; page: unknown }
      return { items: body.items.map(summarize), page: body.page }
    },
  },
  {
    name: 'get_product',
    title: 'Get product',
    description: 'Full product by id or SKU: stored values, resolved values for a locale (including formulas) and readiness per channel.',
    input: { id: z.string().describe('product id (prd_...) or SKU'), locale: z.enum(['es-CR', 'en-US']).default('es-CR') },
    readOnly: true,
    run: async (a, api) => ok(await api(`/api/v1/products/${encodeURIComponent(String(a.id))}?${q({ locale: a.locale })}`)),
  },
  {
    name: 'check_readiness',
    title: 'Check channel readiness',
    description: 'What is missing before a product can be published to each channel (web store, marketplace).',
    input: { id: z.string() },
    readOnly: true,
    run: async (a, api) => ok(await api(`/api/v1/products/${encodeURIComponent(String(a.id))}/readiness`)),
  },
  {
    name: 'evaluate_formula',
    title: 'Evaluate formula',
    description: 'Try a formula (e.g. ROUND(price * 1.13, 0)) against a product before saving it as a computed property.',
    input: { formula: z.string().max(500), productId: z.string().optional() },
    readOnly: true,
    run: async (a, api) => ok(await api('/api/v1/formulas/evaluate', { method: 'POST', body: a })),
  },
  {
    name: 'update_product',
    title: 'Update product values',
    description:
      'Partial update of product values. Pass expectedVersion (from get_product) so a concurrent edit is never overwritten. Localized text is an object like {"es-CR": "...", "en-US": "..."}. Editing a published product sends it back to review.',
    input: { id: z.string(), values: z.record(z.string(), z.unknown()), expectedVersion: z.number().int().optional() },
    readOnly: false,
    run: async (a, api) => {
      const ifMatch = a.expectedVersion !== undefined ? `?__ifmatch=${String(a.expectedVersion)}` : ''
      return summarize(ok(await api(`/api/v1/products/${encodeURIComponent(String(a.id))}${ifMatch}`, { method: 'PATCH', body: a.values })) as Record<string, unknown>)
    },
  },
  {
    name: 'transition_product',
    title: 'Move product in workflow',
    description: 'Move a product to another workflow state (e.g. enrichment -> review). Guards and role rules apply; rejections need a comment.',
    input: { id: z.string(), to: z.enum(['draft', 'enrichment', 'review', 'approved', 'published', 'archived']), comment: z.string().max(500).optional() },
    readOnly: false,
    run: async (a, api) => summarize(ok(await api(`/api/v1/products/${encodeURIComponent(String(a.id))}/transitions`, { method: 'POST', body: { to: a.to, comment: a.comment } })) as Record<string, unknown>),
  },
  {
    name: 'channel_feed_summary',
    title: 'Channel feed summary',
    description: 'How many products a channel feed would include right now, and the most common reasons others are skipped.',
    input: { channel: z.enum(['webstore', 'marketplace']) },
    readOnly: true,
    run: async (a, api) => {
      const feed = ok(await api(`/api/v1/channels/${String(a.channel)}/feed?limit=5000`)) as { items: unknown[]; skipped: { reason: string }[] }
      const reasons = new Map<string, number>()
      for (const s of feed.skipped) for (const r of s.reason.split('; ')) reasons.set(r, (reasons.get(r) ?? 0) + 1)
      return {
        included: feed.items.length,
        skipped: feed.skipped.length,
        topReasons: [...reasons.entries()].sort((x, y) => y[1] - x[1]).slice(0, 8).map(([reason, count]) => ({ reason, count })),
      }
    },
  },
]

/** Calls a remote deployment (PXM_API_URL) with an API key. */
export function remoteCaller(baseUrl: string, apiKey: string, fetcher: typeof fetch = fetch): ApiCaller {
  return async (path, init) => {
    const url = new URL(path, baseUrl)
    const headers: Record<string, string> = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' }
    const ifMatch = url.searchParams.get('__ifmatch')
    if (ifMatch) {
      url.searchParams.delete('__ifmatch')
      headers['if-match'] = `W/"x-v${ifMatch}"`
    }
    const res = await fetcher(url, { method: init?.method ?? 'GET', headers, ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}), signal: AbortSignal.timeout(15_000) })
    const text = await res.text()
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
    return { status: res.status, body }
  }
}
