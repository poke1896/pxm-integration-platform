// HTTP application: REST + GraphQL + webhooks + integrations + demo UI.

import { createHash } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { secureHeaders } from 'hono/secure-headers'
import { z } from 'zod'
import { EnrichmentService, providerFromEnv, type CopyProvider } from './ai/enrichment.js'
import type { Config } from './config.js'
import { FORMULA_FUNCTIONS, FormulaError, runFormula, type FormulaValue } from './domain/formula.js'
import { CHANNEL_BY_ID, CHANNELS, PROPERTIES } from './domain/model.js'
import { LOCALES, type Locale, type Product, type PropertyValue, type WorkflowState } from './domain/types.js'
import { channelReadiness, resolveProduct, validateValues } from './domain/values.js'
import { availableTransitions, checkTransition } from './domain/workflow.js'
import { ALL_SCOPES, DEMO_KEYS, KeyRing, type Principal, type Scope } from './http/auth.js'
import { executeGraphql } from './http/graphql.js'
import { productSvg } from './http/media.js'
import { openapi } from './http/openapi.js'
import { problem } from './http/problem.js'
import { ErpImporter, SAMPLE_ERP_XML } from './integrations/erp-xml.js'
import { buildFeed, toCsv, toXml } from './integrations/feeds.js'
import { EVENT_ID_HEADER, ReplayGuard, SIGNATURE_HEADER, sign as signWebhook, verify } from './integrations/signing.js'
import { WEBHOOK_EVENTS, WebhookDispatcher, type Fetcher, type Subscription } from './integrations/webhooks.js'
import { seedCatalog } from './seed/supermarket.js'
import { CatalogStore, ConflictError } from './store/catalog-store.js'

export interface Deps {
  config: Config
  store: CatalogStore
  keys: KeyRing
  webhooks: WebhookDispatcher
  erp: ErpImporter
  ai: EnrichmentService
  damReplay: ReplayGuard
  sandbox: { subscription: Subscription | undefined; received: SandboxEvent[] }
  /** Lets the dispatcher reach this same app for the built-in sandbox receiver. */
  selfFetch: { app?: Hono<Env> }
}

interface SandboxEvent {
  receivedAt: string
  eventId: string | null
  type: string
  signatureValid: boolean
  reason?: string
  duplicate: boolean
  body: unknown
}

type Env = { Variables: { principal: Principal | undefined; requestId: string } }

export const SANDBOX_HOST = 'sandbox.pxm.internal'

export interface BuildOptions {
  fetcher?: Fetcher
  aiProvider?: CopyProvider
  seed?: boolean
}

export function buildDeps(config: Config, opts: BuildOptions = {}): Deps {
  const store = new CatalogStore()
  const keys = new KeyRing()
  if (config.DEMO_KEYS === 'on') for (const k of DEMO_KEYS) keys.add(k.key, k.principal)
  for (const entry of (config.API_KEYS ?? '').split(';').filter(Boolean)) {
    const [name, key, scopes, roles] = entry.split('|')
    if (!name || !key) continue
    keys.add(key, {
      name,
      scopes: (scopes ?? '').split('+').filter((s): s is Scope => (ALL_SCOPES as string[]).includes(s)),
      roles: (roles ?? '').split('+').filter(Boolean) as Principal['roles'],
    })
  }

  const selfFetch: Deps['selfFetch'] = {}
  const fetcher: Fetcher =
    opts.fetcher ??
    (async (url, init) => {
      const u = new URL(url)
      if (u.hostname === SANDBOX_HOST && selfFetch.app) {
        const res = await selfFetch.app.request(u.pathname, { method: init.method, headers: init.headers, body: init.body })
        return { status: res.status }
      }
      const res = await fetch(url, { ...init, redirect: 'error' })
      return { status: res.status }
    })
  const webhooks = new WebhookDispatcher(fetcher)
  const sandboxSub = webhooks.subscribe({ url: `https://${SANDBOX_HOST}/sandbox/receiver`, events: [...WEBHOOK_EVENTS] })

  store.onEvent((e) => {
    switch (e.type) {
      case 'product.created':
      case 'product.updated':
        webhooks.publish(e.type, { id: e.product.id, sku: e.product.sku, version: e.product.version, state: e.product.state, ...(e.type === 'product.updated' ? { changed: e.changed } : {}) })
        break
      case 'product.state_changed':
        webhooks.publish('product.state_changed', { id: e.product.id, sku: e.product.sku, from: e.from, to: e.to, actor: e.actor })
        if (e.to === 'published') webhooks.publish('product.published', { id: e.product.id, sku: e.product.sku, version: e.product.version })
        break
      case 'product.deleted':
        webhooks.publish('product.deleted', { id: e.productId })
        break
      case 'asset.created':
        if (e.asset.source !== 'seed') webhooks.publish('asset.created', { id: e.asset.id, url: e.asset.url })
        break
    }
  })

  if (opts.seed !== false) seedCatalog(store, { families: config.SEED_FAMILIES })
  // Seeding produces thousands of events nobody subscribed to yet; start clean.
  for (const d of webhooks.list()) if (d.status === 'pending') d.status = 'succeeded'

  return {
    config,
    store,
    keys,
    webhooks,
    erp: new ErpImporter(store),
    ai: new EnrichmentService(store, opts.aiProvider ?? providerFromEnv()),
    damReplay: new ReplayGuard(),
    sandbox: { subscription: sandboxSub, received: [] },
    selfFetch,
  }
}

// ---------------------------------------------------------------- helpers

const etagOf = (p: Product) => `W/"${p.id}-v${p.version}"`
const versionFromIfMatch = (h: string | undefined) => {
  if (!h) return undefined
  const m = /-v(\d+)"/.exec(h)
  return m ? Number(m[1]) : Number.NaN
}
const parseLocale = (l: string | undefined): Locale => (l && (LOCALES as readonly string[]).includes(l) ? (l as Locale) : 'es-CR')

function view(deps: Deps, p: Product, locale: Locale) {
  const parent = deps.store.parentOf(p)
  const { values, formulaErrors } = resolveProduct(p, parent, locale)
  return {
    id: p.id,
    sku: p.sku,
    parentId: p.parentId,
    state: p.state,
    version: p.version,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    values: p.values,
    resolved: { locale, values, ...(Object.keys(formulaErrors).length ? { formulaErrors } : {}) },
    readiness: CHANNELS.map((c) => channelReadiness(p, parent, c)),
    nextStates: availableTransitions(p.state),
    links: { self: `/api/v1/products/${p.id}`, variants: `/api/v1/products/${p.id}/variants`, history: `/api/v1/products/${p.id}/history` },
  }
}

const ProductCreate = z.object({
  sku: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{2,40}$/, 'letters, digits, - and _ (3-41 chars)'),
  parentId: z.string().nullable().optional(),
  values: z.record(z.string(), z.unknown()).default({}),
})
const Transition = z.object({ to: z.enum(['draft', 'enrichment', 'review', 'approved', 'published', 'archived']), comment: z.string().max(500).optional() })
const SubscriptionInput = z.object({ url: z.url(), events: z.array(z.enum(WEBHOOK_EVENTS)).min(1), secret: z.string().min(16).max(128).optional() })

/** Idempotency-Key support for POST: same key + same body => same response, no second write. */
class IdempotencyCache {
  private readonly entries = new Map<string, { bodyHash: string; status: number; body: string; at: number }>()

  key(principal: string, k: string) {
    return `${principal}:${k}`
  }

  get(key: string) {
    const e = this.entries.get(key)
    if (e && Date.now() - e.at > 24 * 3600_000) {
      this.entries.delete(key)
      return undefined
    }
    return e
  }

  set(key: string, bodyHash: string, status: number, body: string) {
    this.entries.set(key, { bodyHash, status, body, at: Date.now() })
    if (this.entries.size > 10_000) this.entries.delete(this.entries.keys().next().value as string)
  }
}

class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>()

  constructor(private readonly perMinute: number) {}

  hit(id: string): { ok: boolean; remaining: number; resetS: number } {
    const now = Date.now()
    const w = this.windows.get(id)
    if (!w || now - w.start >= 60_000) {
      this.windows.set(id, { start: now, count: 1 })
      if (this.windows.size > 50_000) this.windows.clear()
      return { ok: true, remaining: this.perMinute - 1, resetS: 60 }
    }
    w.count++
    return { ok: w.count <= this.perMinute, remaining: Math.max(0, this.perMinute - w.count), resetS: Math.ceil((w.start + 60_000 - now) / 1000) }
  }
}

// ---------------------------------------------------------------- app

export function createApp(deps: Deps, assets?: { html: { body: string; etag: string }; js: { body: string; etag: string }; css: { body: string; etag: string } }) {
  const app = new Hono<Env>()
  const idem = new IdempotencyCache()
  const limiter = new RateLimiter(deps.config.RATE_LIMIT_PER_MINUTE)
  deps.selfFetch.app = app

  app.use(
    '*',
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
      },
      crossOriginEmbedderPolicy: false,
    }),
  )
  app.use('*', async (c, next) => {
    const rid = c.req.header('x-request-id')?.slice(0, 64) ?? crypto.randomUUID()
    c.set('requestId', rid)
    c.header('x-request-id', rid)
    await next()
  })
  app.use('/api/*', bodyLimit({ maxSize: 2 * 1024 * 1024, onError: (c) => problem(c, 413, 'Payload too large') }))
  app.use('/graphql', bodyLimit({ maxSize: 64 * 1024, onError: (c) => problem(c, 413, 'Payload too large') }))

  // Authentication + rate limiting for the API surface.
  app.use('/api/*', async (c, next) => {
    if (c.req.path === '/api/v1/webhooks/inbound/dam') return next() // authenticated by HMAC signature
    const header = c.req.header('authorization')
    const key = header?.startsWith('Bearer ') ? header.slice(7) : c.req.header('x-api-key')
    const principal = deps.keys.authenticate(key)
    c.set('principal', principal)
    const rl = limiter.hit(principal?.name ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'anonymous')
    c.header('ratelimit-remaining', String(rl.remaining))
    c.header('ratelimit-reset', String(rl.resetS))
    if (!rl.ok) return problem(c, 429, 'Too many requests', `limit is ${deps.config.RATE_LIMIT_PER_MINUTE}/minute`)
    if (!principal && c.req.method !== 'GET') return problem(c, 401, 'Unauthorized', 'send an API key as "Authorization: Bearer <key>"')
    return next()
  })
  app.use('/graphql', async (c, next) => {
    const header = c.req.header('authorization')
    c.set('principal', deps.keys.authenticate(header?.startsWith('Bearer ') ? header.slice(7) : c.req.header('x-api-key')))
    return next()
  })

  const need = (c: Context<Env>, scope: Scope) => {
    const p = c.get('principal')
    if (!p) return problem(c, 401, 'Unauthorized', 'this endpoint needs an API key')
    if (!p.scopes.includes(scope)) return problem(c, 403, 'Forbidden', `requires scope ${scope}`)
    return undefined
  }

  /** Delivers queued webhooks right away (serverless has no background workers). */
  const flush = async () => {
    await deps.webhooks.drain()
  }

  app.onError((err, c) => {
    if (err instanceof ConflictError) return problem(c, 409, 'Conflict', err.message, { currentVersion: err.currentVersion })
    if (err instanceof FormulaError) return problem(c, 422, 'Formula error', err.message)
    console.error(JSON.stringify({ level: 'error', requestId: c.get('requestId'), path: c.req.path, message: err.message }))
    return problem(c, 500, 'Internal error', 'something went wrong; the request id is in the x-request-id header')
  })
  app.notFound((c) => problem(c, 404, 'Not found'))

  // ---------------- ops + docs
  app.get('/health', (c) => c.json({ status: 'ok', products: deps.store.count() }))
  app.get('/openapi.json', (c) => c.json(openapi))

  // ---------------- demo UI + media
  if (assets) {
    const serve = (c: Context<Env>, a: { body: string; etag: string }, type: string) => {
      if (c.req.header('if-none-match') === a.etag) return c.body(null, 304)
      return c.body(a.body, 200, { 'content-type': type, etag: a.etag, 'cache-control': 'no-cache' })
    }
    app.get('/', (c) => serve(c, assets.html, 'text/html; charset=utf-8'))
    app.get('/app.js', (c) => serve(c, assets.js, 'text/javascript; charset=utf-8'))
    app.get('/app.css', (c) => serve(c, assets.css, 'text/css; charset=utf-8'))
  }
  app.get('/media/:file', (c) => {
    const svg = productSvg(c.req.param('file').replace(/\.svg$/, ''))
    if (!svg) return problem(c, 404, 'Not found')
    return c.body(svg, 200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" })
  })

  // ---------------- data model
  app.get('/api/v1/meta', (c) =>
    c.json({
      properties: PROPERTIES,
      channels: CHANNELS,
      locales: LOCALES,
      formulaFunctions: FORMULA_FUNCTIONS,
      webhookEvents: WEBHOOK_EVENTS,
      demoKeys: deps.config.DEMO_KEYS === 'on' ? DEMO_KEYS.map((k) => ({ key: k.key, name: k.principal.name, roles: k.principal.roles, scopes: k.principal.scopes })) : [],
    }),
  )
  app.get('/api/v1/properties', (c) => c.json({ items: PROPERTIES }))
  app.get('/api/v1/channels', (c) => c.json({ items: CHANNELS }))

  // ---------------- products
  app.get('/api/v1/products', (c) => {
    const q = c.req.query()
    const limit = Math.min(200, Math.max(1, Number(q.limit ?? 25) || 25))
    const state = q.state as WorkflowState | undefined
    const page = deps.store.list({
      limit,
      cursor: q.cursor,
      category: q.category,
      state,
      q: q.q,
      updatedSince: q.updated_since,
      ...(q.parents_only === 'true' ? { parentId: null } : {}),
    })
    const locale = parseLocale(q.locale)
    const next = page.nextCursor ? `/api/v1/products?${new URLSearchParams({ ...q, cursor: page.nextCursor }).toString()}` : null
    if (next) c.header('link', `<${next}>; rel="next"`)
    return c.json({ items: page.items.map((p) => view(deps, p, locale)), page: { limit, total: page.total, nextCursor: page.nextCursor, next } })
  })

  app.post('/api/v1/products', async (c) => {
    const denied = need(c, 'catalog:write')
    if (denied) return denied
    const raw = await c.req.text()
    const principal = c.get('principal') as Principal
    const idemKey = c.req.header('idempotency-key')
    const bodyHash = createHash('sha256').update(raw).digest('hex')
    if (idemKey) {
      const hit = idem.get(idem.key(principal.name, idemKey))
      if (hit) {
        if (hit.bodyHash !== bodyHash) return problem(c, 422, 'Idempotency key reused with a different body')
        return c.body(hit.body, hit.status as 201, { 'content-type': 'application/json', 'idempotent-replayed': 'true' })
      }
    }
    let json: unknown
    try {
      json = JSON.parse(raw)
    } catch {
      return problem(c, 400, 'Invalid JSON')
    }
    const parsed = ProductCreate.safeParse(json)
    if (!parsed.success) return problem(c, 400, 'Invalid request', undefined, { errors: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) })
    const issues = validateValues(parsed.data.values)
    if (issues.length) return problem(c, 422, 'Validation failed', undefined, { errors: issues })
    if (parsed.data.parentId && !deps.store.get(parsed.data.parentId)) return problem(c, 422, 'Validation failed', 'parent product not found')
    const created = deps.store.create({ sku: parsed.data.sku, parentId: parsed.data.parentId ?? null, values: parsed.data.values as Record<string, PropertyValue> }, principal.name)
    const body = JSON.stringify(view(deps, created, 'es-CR'))
    if (idemKey) idem.set(idem.key(principal.name, idemKey), bodyHash, 201, body)
    await flush()
    return c.body(body, 201, { 'content-type': 'application/json', location: `/api/v1/products/${created.id}`, etag: etagOf(created) })
  })

  const findProduct = (c: Context<Env>) => {
    const id = c.req.param('id') ?? ''
    return deps.store.get(id) ?? deps.store.getBySku(id)
  }

  app.get('/api/v1/products/:id', (c) => {
    const p = findProduct(c)
    if (!p) return problem(c, 404, 'Product not found')
    const etag = etagOf(p)
    if (c.req.header('if-none-match') === etag) return c.body(null, 304, { etag })
    c.header('etag', etag)
    return c.json(view(deps, p, parseLocale(c.req.query('locale'))))
  })

  app.patch('/api/v1/products/:id', async (c) => {
    const denied = need(c, 'catalog:write')
    if (denied) return denied
    const p = findProduct(c)
    if (!p) return problem(c, 404, 'Product not found')
    const expected = versionFromIfMatch(c.req.header('if-match'))
    if (Number.isNaN(expected)) return problem(c, 400, 'Malformed If-Match header')
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return problem(c, 400, 'Invalid JSON')
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return problem(c, 400, 'Body must be an object of property -> value')
    const values = ('values' in body ? (body as { values: unknown }).values : body) as Record<string, unknown>
    const issues = validateValues(values)
    if (issues.length) return problem(c, 422, 'Validation failed', undefined, { errors: issues })
    try {
      const updated = deps.store.update(p.id, values as Record<string, PropertyValue | null>, (c.get('principal') as Principal).name, expected)
      await flush()
      c.header('etag', etagOf(updated))
      return c.json(view(deps, updated, parseLocale(c.req.query('locale'))))
    } catch (err) {
      if (err instanceof ConflictError) return problem(c, 412, 'Precondition failed', err.message, { currentVersion: err.currentVersion })
      throw err
    }
  })

  app.delete('/api/v1/products/:id', async (c) => {
    const denied = need(c, 'catalog:write')
    if (denied) return denied
    const p = findProduct(c)
    if (!p) return problem(c, 404, 'Product not found')
    deps.store.delete(p.id, (c.get('principal') as Principal).name)
    await flush()
    return c.body(null, 204)
  })

  app.get('/api/v1/products/:id/variants', (c) => {
    const p = findProduct(c)
    if (!p) return problem(c, 404, 'Product not found')
    const locale = parseLocale(c.req.query('locale'))
    return c.json({ items: deps.store.variantsOf(p.id).map((v) => view(deps, v, locale)) })
  })

  app.get('/api/v1/products/:id/readiness', (c) => {
    const p = findProduct(c)
    if (!p) return problem(c, 404, 'Product not found')
    const parent = deps.store.parentOf(p)
    return c.json({ items: CHANNELS.map((ch) => channelReadiness(p, parent, ch)) })
  })

  app.get('/api/v1/products/:id/history', (c) => {
    const p = findProduct(c)
    if (!p) return problem(c, 404, 'Product not found')
    return c.json({ items: deps.store.history(p.id) })
  })

  app.post('/api/v1/products/:id/transitions', async (c) => {
    const denied = need(c, 'workflow:transition')
    if (denied) return denied
    const p = findProduct(c)
    if (!p) return problem(c, 404, 'Product not found')
    const parsed = Transition.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return problem(c, 400, 'Invalid request', 'expected {"to": state, "comment"?: string}')
    const principal = c.get('principal') as Principal
    const submittedBy = deps.store.submittedBy(p.id)
    const result = checkTransition(p, deps.store.parentOf(p), {
      to: parsed.data.to,
      actor: principal.name,
      roles: principal.roles,
      ...(parsed.data.comment ? { comment: parsed.data.comment } : {}),
      ...(submittedBy ? { submittedBy } : {}),
    })
    if (!result.ok) return problem(c, result.status, 'Transition not allowed', result.reason, { from: p.state, to: parsed.data.to })
    const updated = deps.store.setState(p.id, parsed.data.to, principal.name, parsed.data.comment)
    await flush()
    return c.json(view(deps, updated, 'es-CR'))
  })

  // ---------------- formulas
  app.post('/api/v1/formulas/evaluate', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { formula?: unknown; productId?: unknown; locale?: unknown } | null
    if (!body || typeof body.formula !== 'string') return problem(c, 400, 'Invalid request', 'expected {"formula": string, "productId"?: string}')
    let values: Record<string, unknown> = {}
    if (typeof body.productId === 'string') {
      const p = deps.store.get(body.productId) ?? deps.store.getBySku(body.productId)
      if (!p) return problem(c, 404, 'Product not found')
      values = resolveProduct(p, deps.store.parentOf(p), parseLocale(typeof body.locale === 'string' ? body.locale : undefined)).values
    }
    const result = runFormula(body.formula, (name) => {
      const v = values[name]
      return Array.isArray(v) ? v.length : ((v as FormulaValue | undefined) ?? null)
    })
    return c.json({ formula: body.formula, result })
  })

  // ---------------- channels (PXM)
  app.get('/api/v1/channels/:id/feed', (c) => {
    const channel = CHANNEL_BY_ID.get(c.req.param('id'))
    if (!channel) return problem(c, 404, 'Channel not found')
    const format = c.req.query('format') ?? 'json'
    const locale = c.req.query('locale') ? parseLocale(c.req.query('locale')) : undefined
    const feed = buildFeed(deps.store, channel.id, locale, Math.min(5_000, Number(c.req.query('limit') ?? 1_000) || 1_000))
    if (format === 'csv') return c.body(toCsv(feed.items), 200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${channel.id}-feed.csv"`, 'x-skipped-count': String(feed.skipped.length) })
    if (format === 'xml') return c.body(toXml(feed), 200, { 'content-type': 'application/xml; charset=utf-8', 'x-skipped-count': String(feed.skipped.length) })
    return c.json(feed)
  })

  // ---------------- ERP integration
  app.get('/api/v1/imports/erp/sample', (c) => c.body(SAMPLE_ERP_XML, 200, { 'content-type': 'application/xml; charset=utf-8' }))
  app.post('/api/v1/imports/erp', async (c) => {
    const denied = need(c, 'integrations:write')
    if (denied) return denied
    const type = c.req.header('content-type') ?? ''
    if (!/xml/.test(type)) return problem(c, 415, 'Unsupported media type', 'send the material master as application/xml')
    try {
      const report = deps.erp.import(await c.req.text(), (c.get('principal') as Principal).name)
      deps.webhooks.publish('import.completed', { source: 'erp', created: report.created, updated: report.updated, unchanged: report.unchanged, failed: report.failed })
      await flush()
      return c.json(report, report.failed > 0 && report.created + report.updated + report.unchanged === 0 ? 422 : 200)
    } catch (err) {
      return problem(c, 400, 'Invalid XML document', (err as Error).message)
    }
  })

  // ---------------- webhooks (outgoing)
  app.get('/api/v1/webhooks/subscriptions', (c) => {
    const denied = need(c, 'webhooks:manage')
    if (denied) return denied
    return c.json({ items: deps.webhooks.subscriptions().map(({ id, url, events, active, createdAt }) => ({ id, url, events, active, createdAt })) })
  })
  app.post('/api/v1/webhooks/subscriptions', async (c) => {
    const denied = need(c, 'webhooks:manage')
    if (denied) return denied
    const parsed = SubscriptionInput.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return problem(c, 400, 'Invalid request', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '))
    try {
      const sub = deps.webhooks.subscribe({ url: parsed.data.url, events: parsed.data.events, ...(parsed.data.secret ? { secret: parsed.data.secret } : {}) })
      // The secret is shown once, at creation, like most webhook providers.
      return c.json(sub, 201)
    } catch (err) {
      return problem(c, 422, 'Invalid subscription', (err as Error).message)
    }
  })
  app.delete('/api/v1/webhooks/subscriptions/:id', (c) => {
    const denied = need(c, 'webhooks:manage')
    if (denied) return denied
    return deps.webhooks.unsubscribe(c.req.param('id')) ? c.body(null, 204) : problem(c, 404, 'Subscription not found')
  })
  app.get('/api/v1/webhooks/deliveries', (c) => {
    const status = c.req.query('status') as 'pending' | 'succeeded' | 'dead' | undefined
    return c.json({ items: deps.webhooks.list(status ? { status } : undefined).slice(0, 100).map(({ body, ...d }) => ({ ...d, payload: JSON.parse(body) as unknown })) })
  })
  app.post('/api/v1/webhooks/deliveries/:id/replay', async (c) => {
    const denied = need(c, 'webhooks:manage')
    if (denied) return denied
    try {
      const d = deps.webhooks.replay(c.req.param('id'))
      await flush()
      return c.json({ id: d.id, status: d.status, attempts: d.attempts })
    } catch (err) {
      return problem(c, 409, 'Cannot replay', (err as Error).message)
    }
  })
  app.post('/api/v1/webhooks/drain', async (c) => {
    const denied = need(c, 'webhooks:manage')
    if (denied) return denied
    return c.json(await deps.webhooks.drain())
  })

  // ---------------- webhooks (incoming): DAM -> PIM, signed with HMAC
  app.post('/api/v1/webhooks/inbound/dam', async (c) => {
    const raw = await c.req.text()
    const now = Math.floor(Date.now() / 1000)
    const check = verify(deps.config.DAM_WEBHOOK_SECRET, raw, c.req.header(SIGNATURE_HEADER), now)
    if (!check.ok) return problem(c, 401, 'Invalid signature', check.reason)
    const eventId = c.req.header(EVENT_ID_HEADER)
    if (!eventId) return problem(c, 400, 'Missing event id header')
    if (!deps.damReplay.firstTime(eventId, now)) return c.json({ status: 'duplicate', eventId }, 200)
    const Payload = z.object({
      type: z.literal('asset.published'),
      data: z.object({ sku: z.string(), url: z.url(), kind: z.enum(['image', 'video', 'document']).default('image'), altText: z.record(z.string(), z.string()).default({}), role: z.enum(['main', 'gallery']).default('gallery') }),
    })
    const parsed = Payload.safeParse(JSON.parse(raw))
    if (!parsed.success) return problem(c, 422, 'Invalid payload', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '))
    const product = deps.store.getBySku(parsed.data.data.sku)
    if (!product) return problem(c, 404, 'Product not found', `no product with SKU ${parsed.data.data.sku}`)
    const asset = deps.store.addAsset({ url: parsed.data.data.url, kind: parsed.data.data.kind, altText: parsed.data.data.altText, source: 'dam' })
    const gallery = Array.isArray(product.values.gallery) ? (product.values.gallery as string[]) : []
    deps.store.update(product.id, parsed.data.data.role === 'main' ? { main_image: asset.id } : { gallery: [...gallery, asset.id] }, 'dam-integration')
    await flush()
    return c.json({ status: 'linked', eventId, assetId: asset.id, productId: product.id }, 201)
  })

  // ---------------- sandbox receiver (shows the receiving side of our webhooks)
  app.post('/sandbox/receiver', async (c) => {
    const raw = await c.req.text()
    const sub = deps.sandbox.subscription
    const check = sub ? verify(sub.secret, raw, c.req.header(SIGNATURE_HEADER), Math.floor(Date.now() / 1000)) : { ok: false as const, reason: 'no sandbox subscription' }
    const eventId = c.req.header(EVENT_ID_HEADER) ?? null
    const duplicate = eventId !== null && deps.sandbox.received.some((e) => e.eventId === eventId && e.signatureValid)
    let body: unknown
    try {
      body = JSON.parse(raw)
    } catch {
      body = raw.slice(0, 200)
    }
    deps.sandbox.received.unshift({
      receivedAt: new Date().toISOString(),
      eventId,
      type: (body as { type?: string } | null)?.type ?? 'unknown',
      signatureValid: check.ok,
      ...(check.ok ? {} : { reason: check.reason }),
      duplicate,
      body,
    })
    deps.sandbox.received.length = Math.min(deps.sandbox.received.length, 200)
    return check.ok ? c.json({ ok: true }) : problem(c, 401, 'Invalid signature', check.reason)
  })
  app.get('/sandbox/receiver/events', (c) => c.json({ items: deps.sandbox.received.slice(0, Number(c.req.query('limit') ?? 50) || 50) }))

  // Sandbox DAM: plays the role of the external DAM. It signs a real "asset.published"
  // webhook with the DAM secret and sends it to our inbound endpoint, so the demo
  // exercises the same verification path a real DAM would.
  app.post('/sandbox/dam/publish', async (c) => {
    if (deps.config.DEMO_KEYS !== 'on') return problem(c, 404, 'Not found')
    const header = c.req.header('authorization')
    if (!deps.keys.authenticate(header?.startsWith('Bearer ') ? header.slice(7) : undefined)) return problem(c, 401, 'Unauthorized')
    const body = (await c.req.json().catch(() => null)) as { sku?: unknown; role?: unknown } | null
    if (!body || typeof body.sku !== 'string') return problem(c, 400, 'Invalid request', 'expected {"sku": string, "role"?: "main"|"gallery"}')
    const product = deps.store.getBySku(body.sku)
    if (!product) return problem(c, 404, 'Product not found')
    const family = deps.store.parentOf(product) ?? product
    const category = String(family.values.category ?? product.values.category ?? 'pantry')
    const num = /(\d{4})/.exec(family.sku)?.[1] ?? '0001'
    const payload = JSON.stringify({
      type: 'asset.published',
      data: { sku: product.sku, url: `${new URL(c.req.url).origin}/media/${category}-${num}-b.svg`, role: body.role === 'main' ? 'main' : 'gallery', altText: { 'es-CR': `${product.sku} foto` } },
    })
    const res = await app.request('/api/v1/webhooks/inbound/dam', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [SIGNATURE_HEADER]: signWebhook(deps.config.DAM_WEBHOOK_SECRET, payload, Math.floor(Date.now() / 1000)), [EVENT_ID_HEADER]: `evt_dam_${crypto.randomUUID()}` },
      body: payload,
    })
    return c.json(await res.json(), res.status as 201)
  })

  // ---------------- AI enrichment (human in the loop)
  app.post('/api/v1/ai/suggestions', async (c) => {
    const denied = need(c, 'ai:enrich')
    if (denied) return denied
    const body = (await c.req.json().catch(() => null)) as { productId?: unknown; locale?: unknown } | null
    if (!body || typeof body.productId !== 'string') return problem(c, 400, 'Invalid request', 'expected {"productId": string, "locale"?: "es-CR"|"en-US"}')
    const p = deps.store.get(body.productId) ?? deps.store.getBySku(body.productId)
    if (!p) return problem(c, 404, 'Product not found')
    try {
      return c.json(await deps.ai.suggest(p.id, parseLocale(typeof body.locale === 'string' ? body.locale : undefined)), 201)
    } catch (err) {
      return problem(c, 422, 'Suggestion rejected', (err as Error).message)
    }
  })
  app.get('/api/v1/ai/suggestions', (c) => c.json({ items: deps.ai.list(c.req.query('productId')) }))
  app.post('/api/v1/ai/suggestions/:id/decision', async (c) => {
    const denied = need(c, 'ai:enrich')
    if (denied) return denied
    const body = (await c.req.json().catch(() => null)) as { decision?: unknown; reason?: unknown } | null
    if (body?.decision !== 'approve' && body?.decision !== 'reject') return problem(c, 400, 'Invalid request', 'expected {"decision": "approve"|"reject"}')
    try {
      const s = deps.ai.decide(c.req.param('id'), body.decision, (c.get('principal') as Principal).name, typeof body.reason === 'string' ? body.reason : undefined)
      await flush()
      return c.json(s)
    } catch (err) {
      return problem(c, 409, 'Cannot decide', (err as Error).message)
    }
  })

  // ---------------- GraphQL
  app.post('/graphql', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
    const { status, result } = await executeGraphql(body, { store: deps.store, principal: c.get('principal') })
    await flush()
    return c.json(result, status as 200)
  })

  return app
}
