import { beforeEach, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { buildDeps, createApp, type Deps } from '../src/gateway.js'
import { sign } from '../src/integrations/signing.js'
import { SAMPLE_ERP_XML } from '../src/integrations/erp-xml.js'
import { assets } from '../src/web/assets.generated.js'

const DAM_SECRET = 'test-dam-secret-0123456789'
let deps: Deps
let app: ReturnType<typeof createApp>

const auth = (key: string, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${key}`, 'content-type': 'application/json', ...extra })
const call = async (path: string, init: RequestInit = {}) => {
  const res = await app.request(path, init)
  const text = await res.text()
  let body: any = text
  try {
    body = JSON.parse(text)
  } catch {
    /* not json */
  }
  return { status: res.status, headers: res.headers, body }
}

beforeEach(() => {
  deps = buildDeps(loadConfig({ NODE_ENV: 'test', SEED_FAMILIES: '24', DAM_WEBHOOK_SECRET: DAM_SECRET, RATE_LIMIT_PER_MINUTE: '1000' } as NodeJS.ProcessEnv))
  app = createApp(deps, assets)
})

describe('public surface', () => {
  it('serves health, OpenAPI, the demo UI, media and security headers', async () => {
    expect((await call('/health')).body).toMatchObject({ status: 'ok' })
    expect((await call('/openapi.json')).body.openapi).toBe('3.1.0')
    const page = await call('/')
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(page.headers.get('x-content-type-options')).toBe('nosniff')
    const etag = page.headers.get('etag') ?? ''
    expect((await app.request('/', { headers: { 'if-none-match': etag } })).status).toBe(304)
    expect((await call('/app.js')).status).toBe(200)
    expect((await call('/app.css')).status).toBe(200)
    const svg = await call('/media/dairy-0001-a.svg')
    expect(svg.headers.get('content-type')).toBe('image/svg+xml')
    expect((await call('/media/../../etc/passwd')).status).toBe(404)
    expect((await call('/media/x.svg')).status).toBe(404)
    expect((await call('/nope')).body).toMatchObject({ status: 404, title: 'Not found' })
    const meta = await call('/api/v1/meta')
    expect(meta.body.demoKeys.length).toBeGreaterThan(0)
    expect((await call('/api/v1/properties')).body.items.length).toBeGreaterThan(10)
    expect((await call('/api/v1/channels')).body.items).toHaveLength(2)
  })
})

describe('auth', () => {
  it('requires a key for writes and checks scopes', async () => {
    expect((await call('/api/v1/products', { method: 'POST', body: '{}' })).status).toBe(401)
    expect((await call('/api/v1/products', { method: 'POST', headers: auth('wrong-key'), body: '{}' })).status).toBe(401)
    const r = await call('/api/v1/products', { method: 'POST', headers: auth('demo-readonly'), body: '{}' })
    expect(r.status).toBe(403)
    expect(r.headers.get('content-type')).toBe('application/problem+json')
    expect(r.body.detail).toContain('catalog:write')
  })

  it('supports configured production keys and can turn demo keys off', async () => {
    deps = buildDeps(loadConfig({ NODE_ENV: 'test', SEED_FAMILIES: '1', DEMO_KEYS: 'off', API_KEYS: 'shop|s3cret-key|catalog:read+catalog:write|editor;broken' } as NodeJS.ProcessEnv))
    app = createApp(deps)
    expect((await call('/api/v1/meta')).body.demoKeys).toEqual([])
    expect((await call('/api/v1/products', { method: 'POST', headers: auth('demo-editor'), body: '{}' })).status).toBe(401)
    expect((await call('/api/v1/products', { method: 'POST', headers: auth('s3cret-key'), body: JSON.stringify({ sku: 'NEW-1' }) })).status).toBe(201)
    expect((await call('/', {})).status).toBe(404) // no UI assets passed
  })

  it('rate limits per key', async () => {
    deps = buildDeps(loadConfig({ NODE_ENV: 'test', SEED_FAMILIES: '1', RATE_LIMIT_PER_MINUTE: '2' } as NodeJS.ProcessEnv))
    app = createApp(deps)
    await call('/api/v1/products')
    await call('/api/v1/products')
    const third = await call('/api/v1/products')
    expect(third.status).toBe(429)
    expect(third.headers.get('ratelimit-remaining')).toBe('0')
  })
})

describe('products REST', () => {
  it('lists with filters, cursor pagination, Link header and locales', async () => {
    const first = await call('/api/v1/products?limit=5&parents_only=true&locale=en-US')
    expect(first.body.items).toHaveLength(5)
    expect(first.body.page.total).toBe(24)
    expect(first.headers.get('link')).toContain('rel="next"')
    const second = await call(first.body.page.next)
    expect(second.body.items[0].id > first.body.items[4].id).toBe(true)
    // variants inherit the category from their family, so an aisle shows sellable variants
    const dairy = await call('/api/v1/products?category=dairy&limit=200')
    expect(dairy.body.items.some((p: any) => p.parentId)).toBe(true)
    expect(dairy.body.items.every((p: any) => p.resolved.values.category === 'dairy')).toBe(true)
    for (const aisle of ['snacks', 'beverages', 'household']) {
      const r = await call(`/api/v1/products?category=${aisle}&limit=200`)
      expect(r.body.items.filter((p: any) => p.parentId).length).toBeGreaterThan(0)
    }
    const search = await call('/api/v1/products?q=yogur&limit=50')
    expect(search.body.items.some((p: any) => p.parentId)).toBe(true)
    expect((await call('/api/v1/products?limit=9999')).body.page.limit).toBe(200)
  })

  it('creates with validation and Idempotency-Key replay', async () => {
    const body = JSON.stringify({ sku: 'NEW-SKU-1', values: { brand: 'Nueva', price: 1200, gtin: '4006381333931', name: { 'es-CR': 'Nuevo' } } })
    const h = auth('demo-editor', { 'idempotency-key': 'abc-123' })
    const a = await call('/api/v1/products', { method: 'POST', headers: h, body })
    expect(a.status).toBe(201)
    expect(a.headers.get('location')).toBe(`/api/v1/products/${a.body.id}`)
    const b = await call('/api/v1/products', { method: 'POST', headers: h, body })
    expect(b.status).toBe(201)
    expect(b.headers.get('idempotent-replayed')).toBe('true')
    expect(b.body.id).toBe(a.body.id)
    expect((await call('/api/v1/products', { method: 'POST', headers: h, body: body.replace('1200', '1300') })).status).toBe(422)
    expect((await call('/api/v1/products', { method: 'POST', headers: auth('demo-editor'), body })).status).toBe(409)
    expect((await call('/api/v1/products', { method: 'POST', headers: auth('demo-editor'), body: '{bad' })).status).toBe(400)
    expect((await call('/api/v1/products', { method: 'POST', headers: auth('demo-editor'), body: JSON.stringify({ sku: '!' }) })).status).toBe(400)
    const invalid = await call('/api/v1/products', { method: 'POST', headers: auth('demo-editor'), body: JSON.stringify({ sku: 'X-OK-1', values: { gtin: '123' } }) })
    expect(invalid.status).toBe(422)
    expect(invalid.body.errors[0].property).toBe('gtin')
    expect((await call('/api/v1/products', { method: 'POST', headers: auth('demo-editor'), body: JSON.stringify({ sku: 'X-OK-2', parentId: 'prd_nope' }) })).status).toBe(422)
  })

  it('uses ETags for caching and If-Match for optimistic concurrency', async () => {
    const list = await call('/api/v1/products?limit=1')
    const id = list.body.items[0].id
    const get = await call(`/api/v1/products/${id}`)
    const etag = get.headers.get('etag') ?? ''
    expect((await app.request(`/api/v1/products/${id}`, { headers: { 'if-none-match': etag } })).status).toBe(304)
    const ok = await call(`/api/v1/products/${id}`, { method: 'PATCH', headers: auth('demo-editor', { 'if-match': etag }), body: JSON.stringify({ brand: 'Otra marca' }) })
    expect(ok.status).toBe(200)
    expect(ok.body.version).toBe(get.body.version + 1)
    const stale = await call(`/api/v1/products/${id}`, { method: 'PATCH', headers: auth('demo-editor', { 'if-match': etag }), body: JSON.stringify({ brand: 'Tercera' }) })
    expect(stale.status).toBe(412)
    expect(stale.body.currentVersion).toBe(ok.body.version)
    expect((await call(`/api/v1/products/${id}`, { method: 'PATCH', headers: auth('demo-editor', { 'if-match': 'garbage' }), body: '{}' })).status).toBe(400)
    expect((await call(`/api/v1/products/${id}`, { method: 'PATCH', headers: auth('demo-editor'), body: '[]' })).status).toBe(400)
    expect((await call(`/api/v1/products/${id}`, { method: 'PATCH', headers: auth('demo-editor'), body: 'x' })).status).toBe(400)
    expect((await call(`/api/v1/products/${id}`, { method: 'PATCH', headers: auth('demo-editor'), body: JSON.stringify({ values: { price_with_tax: 1 } }) })).status).toBe(422)
    expect((await call('/api/v1/products/nope', { method: 'PATCH', headers: auth('demo-editor'), body: '{}' })).status).toBe(404)
    // also addressable by SKU
    expect((await call(`/api/v1/products/${get.body.sku}`)).body.id).toBe(id)
  })

  it('serves variants, readiness, history and deletes', async () => {
    const fam = (await call('/api/v1/products?parents_only=true&limit=1')).body.items[0]
    const variants = await call(`/api/v1/products/${fam.id}/variants?locale=en-US`)
    expect(variants.body.items.length).toBeGreaterThan(0)
    expect((await call(`/api/v1/products/${fam.id}/readiness`)).body.items).toHaveLength(2)
    expect((await call(`/api/v1/products/${fam.id}/history`)).body.items[0].action).toBe('created')
    expect((await call(`/api/v1/products/${fam.id}`, { method: 'DELETE', headers: auth('demo-editor') })).status).toBe(409)
    const v = variants.body.items[0]
    expect((await call(`/api/v1/products/${v.id}`, { method: 'DELETE', headers: auth('demo-editor') })).status).toBe(204)
    expect((await call(`/api/v1/products/${v.id}`)).status).toBe(404)
    for (const sub of ['variants', 'readiness', 'history']) expect((await call(`/api/v1/products/nope/${sub}`)).status).toBe(404)
    expect((await call('/api/v1/products/nope', { method: 'DELETE', headers: auth('demo-editor') })).status).toBe(404)
  })
})

describe('workflow over HTTP', () => {
  it('runs draft -> published with four-eyes and emits webhooks to the sandbox receiver', async () => {
    const fam = (await call('/api/v1/products?parents_only=true&limit=1')).body.items[0]
    const created = await call('/api/v1/products', {
      method: 'POST',
      headers: auth('demo-editor'),
      body: JSON.stringify({ sku: 'WF-TEST-1', parentId: fam.id, values: { gtin: '4006381333931', net_content: 250, price: 999, main_image: 'ast_x' } }),
    })
    const id = created.body.id
    const move = (key: string, to: string, comment?: string) => call(`/api/v1/products/${id}/transitions`, { method: 'POST', headers: auth(key), body: JSON.stringify({ to, ...(comment ? { comment } : {}) }) })

    expect((await move('demo-editor', 'enrichment')).status).toBe(200)
    expect((await move('demo-editor', 'review')).status).toBe(200)
    // same person cannot approve (editor role lacks it anyway; give the reviewer role a go)
    const reject = await move('demo-reviewer', 'enrichment')
    expect(reject.status).toBe(422)
    expect((await move('demo-reviewer', 'approved')).status).toBe(200)
    expect((await move('demo-editor', 'published')).status).toBe(403)
    const pub = await move('demo-publisher', 'published')
    expect(pub.status).toBe(200)
    expect(pub.body.state).toBe('published')
    expect((await move('demo-publisher', 'draft')).status).toBe(409)
    expect((await call(`/api/v1/products/${id}/transitions`, { method: 'POST', headers: auth('demo-editor'), body: '{"to":"moon"}' })).status).toBe(400)
    expect((await call('/api/v1/products/nope/transitions', { method: 'POST', headers: auth('demo-editor'), body: '{"to":"draft"}' })).status).toBe(404)

    const received = (await call('/sandbox/receiver/events?limit=50')).body.items
    expect(received.some((e: any) => e.type === 'product.published' && e.signatureValid)).toBe(true)
    expect(received.every((e: any) => e.signatureValid)).toBe(true)
    const deliveries = (await call('/api/v1/webhooks/deliveries?status=succeeded')).body.items
    expect(deliveries.length).toBeGreaterThan(0)
  })
})

describe('formulas, feeds and ERP over HTTP', () => {
  it('evaluates formulas against a product', async () => {
    const v = (await call('/api/v1/products?limit=50')).body.items.find((p: any) => p.parentId)
    const r = await call('/api/v1/formulas/evaluate', { method: 'POST', headers: auth('demo-editor'), body: JSON.stringify({ formula: 'ROUND(price * 2, 0)', productId: v.sku, locale: 'en-US' }) })
    expect(r.body.result).toBe(v.values.price * 2)
    expect((await call('/api/v1/formulas/evaluate', { method: 'POST', headers: auth('demo-editor'), body: JSON.stringify({ formula: 'LEN(gallery)' , productId: v.id }) })).status).toBe(200)
    expect((await call('/api/v1/formulas/evaluate', { method: 'POST', headers: auth('demo-editor'), body: JSON.stringify({ formula: '1/0' }) })).status).toBe(422)
    expect((await call('/api/v1/formulas/evaluate', { method: 'POST', headers: auth('demo-editor'), body: '{}' })).status).toBe(400)
    expect((await call('/api/v1/formulas/evaluate', { method: 'POST', headers: auth('demo-editor'), body: JSON.stringify({ formula: '1', productId: 'nope' }) })).status).toBe(404)
  })

  it('exports channel feeds as JSON, CSV and XML', async () => {
    expect((await call('/api/v1/channels/webstore/feed')).body.items.length).toBeGreaterThan(0)
    const csv = await call('/api/v1/channels/webstore/feed?format=csv')
    expect(csv.headers.get('content-type')).toContain('text/csv')
    expect(String(csv.body).split('\r\n')[0]).toContain('sku,title')
    const xml = await call('/api/v1/channels/marketplace/feed?format=xml&locale=en-US&limit=10')
    expect(String(xml.body)).toContain('<feed channel="marketplace"')
    expect((await call('/api/v1/channels/nope/feed')).status).toBe(404)
  })

  it('imports ERP XML idempotently and rejects non-XML', async () => {
    const h = auth('demo-integration', { 'content-type': 'application/xml' })
    const sample = await call('/api/v1/imports/erp/sample')
    expect(String(sample.body)).toContain('<MaterialMaster>')
    const first = await call('/api/v1/imports/erp', { method: 'POST', headers: h, body: SAMPLE_ERP_XML })
    expect(first.body).toMatchObject({ created: 2, failed: 1 })
    expect((await call('/api/v1/imports/erp', { method: 'POST', headers: h, body: SAMPLE_ERP_XML })).body).toMatchObject({ created: 0, unchanged: 2 })
    expect((await call('/api/v1/imports/erp', { method: 'POST', headers: auth('demo-integration'), body: '{}' })).status).toBe(415)
    expect((await call('/api/v1/imports/erp', { method: 'POST', headers: h, body: '<nope/>' })).status).toBe(400)
    const allBad = '<MaterialMaster><Material><MATNR>B1</MATNR><EAN11>1</EAN11></Material></MaterialMaster>'
    expect((await call('/api/v1/imports/erp', { method: 'POST', headers: h, body: allBad })).status).toBe(422)
    expect((await call('/api/v1/imports/erp', { method: 'POST', headers: auth('demo-editor', { 'content-type': 'application/xml' }), body: SAMPLE_ERP_XML })).status).toBe(403)
  })
})

describe('webhooks over HTTP', () => {
  it('manages subscriptions, replays dead deliveries and drains', async () => {
    const h = auth('demo-integration')
    const created = await call('/api/v1/webhooks/subscriptions', { method: 'POST', headers: h, body: JSON.stringify({ url: 'https://127.0.0.1:1/hook', events: ['product.updated'] }) })
    expect(created.status).toBe(201)
    expect(created.body.secret).toMatch(/^whsec_/)
    const list = await call('/api/v1/webhooks/subscriptions', { headers: h })
    expect(list.body.items.every((s: any) => s.secret === undefined)).toBe(true)
    expect((await call('/api/v1/webhooks/subscriptions', { method: 'POST', headers: h, body: JSON.stringify({ url: 'http://evil.example/x', events: ['product.updated'] }) })).status).toBe(422)
    expect((await call('/api/v1/webhooks/subscriptions', { method: 'POST', headers: h, body: JSON.stringify({ url: 'nope', events: [] }) })).status).toBe(400)
    expect((await call('/api/v1/webhooks/drain', { method: 'POST', headers: h })).body).toHaveProperty('sent')
    const d = deps.webhooks.list()[0]
    expect((await call(`/api/v1/webhooks/deliveries/${d!.id}/replay`, { method: 'POST', headers: h })).status).toBe(409)
    expect((await call(`/api/v1/webhooks/subscriptions/${created.body.id}`, { method: 'DELETE', headers: h })).status).toBe(204)
    expect((await call(`/api/v1/webhooks/subscriptions/${created.body.id}`, { method: 'DELETE', headers: h })).status).toBe(404)
    for (const [m, p] of [['GET', '/api/v1/webhooks/subscriptions'], ['POST', '/api/v1/webhooks/drain'], ['DELETE', '/api/v1/webhooks/subscriptions/x'], ['POST', '/api/v1/webhooks/deliveries/x/replay'], ['POST', '/api/v1/webhooks/subscriptions']] as const) {
      expect((await call(p, { method: m, headers: auth('demo-editor') })).status).toBe(403)
    }
  })

  it('replays a dead delivery once the receiver recovers', async () => {
    deps.webhooks.subscribe({ url: 'https://127.0.0.1:1/never', events: ['product.updated'] })
    const d = deps.webhooks.list().find((x) => x.url.includes('never'))
    expect(d).toBeUndefined()
    deps.webhooks.publish('product.updated', { id: 'x' })
    const target = deps.webhooks.list().find((x) => x.url.includes('never'))!
    target.status = 'dead'
    const r = await call(`/api/v1/webhooks/deliveries/${target.id}/replay`, { method: 'POST', headers: auth('demo-integration') })
    expect(r.status).toBe(200)
  })

  it('accepts signed DAM webhooks once and links the asset', async () => {
    const variant = (await call('/api/v1/products?limit=50')).body.items.find((p: any) => p.parentId)
    const payload = JSON.stringify({ type: 'asset.published', data: { sku: variant.sku, url: 'https://dam.example.com/a.jpg', role: 'main', altText: { 'es-CR': 'foto' } } })
    const send = (body: string, sig: string, eventId = 'evt_dam_1') => call('/api/v1/webhooks/inbound/dam', { method: 'POST', headers: { 'content-type': 'application/json', 'x-pxm-signature': sig, 'x-pxm-event-id': eventId }, body })
    const now = Math.floor(Date.now() / 1000)
    const ok = await send(payload, sign(DAM_SECRET, payload, now))
    expect(ok.status).toBe(201)
    expect(deps.store.get(ok.body.productId)?.values.main_image).toBe(ok.body.assetId)
    expect((await send(payload, sign(DAM_SECRET, payload, now))).body.status).toBe('duplicate')
    expect((await send(payload, sign('wrong-secret-value-123', payload, now), 'evt_2')).status).toBe(401)
    expect((await send(payload, sign(DAM_SECRET, payload, now - 3_600), 'evt_3')).status).toBe(401)
    const noId = await call('/api/v1/webhooks/inbound/dam', { method: 'POST', headers: { 'x-pxm-signature': sign(DAM_SECRET, payload, now) }, body: payload })
    expect(noId.status).toBe(400)
    const gallery = payload.replace('"main"', '"gallery"')
    expect((await send(gallery, sign(DAM_SECRET, gallery, now), 'evt_4')).status).toBe(201)
    const badShape = JSON.stringify({ type: 'other' })
    expect((await send(badShape, sign(DAM_SECRET, badShape, now), 'evt_5')).status).toBe(422)
    const unknownSku = payload.replace(variant.sku, 'NO-SUCH-SKU')
    expect((await send(unknownSku, sign(DAM_SECRET, unknownSku, now), 'evt_6')).status).toBe(404)
  })

  it('the sandbox DAM sends a real signed webhook that links a photo', async () => {
    const v = (await call('/api/v1/products?limit=50')).body.items.find((p: any) => p.parentId)
    const before = deps.store.get(v.id)?.values.gallery
    const r = await call('/sandbox/dam/publish', { method: 'POST', headers: auth('demo-editor'), body: JSON.stringify({ sku: v.sku }) })
    expect(r.status).toBe(201)
    expect((deps.store.get(v.id)?.values.gallery as string[]).length).toBe(((before as string[] | undefined)?.length ?? 0) + 1)
    expect((await call('/sandbox/dam/publish', { method: 'POST', body: '{}' })).status).toBe(401)
    expect((await call('/sandbox/dam/publish', { method: 'POST', headers: auth('demo-editor'), body: '{}' })).status).toBe(400)
    expect((await call('/sandbox/dam/publish', { method: 'POST', headers: auth('demo-editor'), body: '{"sku":"NOPE"}' })).status).toBe(404)
    expect((await call('/sandbox/dam/publish', { method: 'POST', headers: auth('demo-editor'), body: JSON.stringify({ sku: v.sku, role: 'main' }) })).status).toBe(201)
  })

  it('the sandbox receiver rejects unsigned calls', async () => {
    const r = await call('/sandbox/receiver', { method: 'POST', body: 'not json' })
    expect(r.status).toBe(401)
    expect((await call('/sandbox/receiver/events')).body.items[0].signatureValid).toBe(false)
  })
})

describe('AI suggestions over HTTP', () => {
  it('suggests, then approves through a human decision', async () => {
    const v = (await call('/api/v1/products?limit=50')).body.items.find((p: any) => p.parentId)
    const s = await call('/api/v1/ai/suggestions', { method: 'POST', headers: auth('demo-editor'), body: JSON.stringify({ productId: v.id, locale: 'es-CR' }) })
    expect(s.status).toBe(201)
    expect((await call(`/api/v1/ai/suggestions?productId=${v.id}`)).body.items).toHaveLength(1)
    const d = await call(`/api/v1/ai/suggestions/${s.body.id}/decision`, { method: 'POST', headers: auth('demo-reviewer'), body: JSON.stringify({ decision: 'approve' }) })
    expect(d.body.status).toBe('approved')
    expect((await call(`/api/v1/ai/suggestions/${s.body.id}/decision`, { method: 'POST', headers: auth('demo-reviewer'), body: JSON.stringify({ decision: 'approve' }) })).status).toBe(409)
    expect((await call(`/api/v1/ai/suggestions/${s.body.id}/decision`, { method: 'POST', headers: auth('demo-reviewer'), body: '{}' })).status).toBe(400)
    expect((await call('/api/v1/ai/suggestions', { method: 'POST', headers: auth('demo-editor'), body: '{}' })).status).toBe(400)
    expect((await call('/api/v1/ai/suggestions', { method: 'POST', headers: auth('demo-editor'), body: '{"productId":"nope"}' })).status).toBe(404)
    expect((await call('/api/v1/ai/suggestions', { method: 'POST', headers: auth('demo-readonly'), body: '{}' })).status).toBe(403)
    expect((await call('/api/v1/ai/suggestions/x/decision', { method: 'POST', headers: auth('demo-readonly'), body: '{}' })).status).toBe(403)
  })

  it('returns 422 when the AI output fails the guardrails', async () => {
    deps = buildDeps(loadConfig({ NODE_ENV: 'test', SEED_FAMILIES: '2' } as NodeJS.ProcessEnv), { aiProvider: { name: 'bad', generate: async () => ({ description: 'x' }) } })
    app = createApp(deps)
    const v = (await call('/api/v1/products?limit=5')).body.items.find((p: any) => p.parentId)
    expect((await call('/api/v1/ai/suggestions', { method: 'POST', headers: auth('demo-editor'), body: JSON.stringify({ productId: v.id }) })).status).toBe(422)
  })
})

describe('GraphQL', () => {
  const gql = (query: string, key = 'demo-readonly', variables?: Record<string, unknown>) => call('/graphql', { method: 'POST', headers: auth(key), body: JSON.stringify({ query, variables }) })

  it('queries products with resolved values, readiness, variants and parents', async () => {
    const r = await gql(`{ products(first: 2, onlyParents: true) { total nextCursor items { sku nextStates variants { sku resolved(locale: en_US) readiness { channel score } parent { sku } } } } properties { id formula } }`)
    expect(r.status).toBe(200)
    expect(r.body.errors).toBeUndefined()
    const fam = r.body.data.products.items[0]
    expect(fam.variants[0].parent.sku).toBe(fam.sku)
    expect(fam.variants[0].resolved.display_title).toBeTruthy()
    expect(r.body.data.properties.find((p: any) => p.id === 'price_with_tax').formula).toContain('ROUND')
    const sku = fam.variants[0].sku
    expect((await gql(`query($s: String) { product(sku: $s) { sku parent { sku } } }`, 'demo-readonly', { s: sku })).body.data.product.sku).toBe(sku)
    expect((await gql(`{ product(id: "nope") { sku } }`)).body.data.product).toBeNull()
    expect((await gql(`{ product { sku } }`)).body.data.product).toBeNull()
    expect((await gql(`{ products(state: published, q: "a", category: "dairy", after: null) { total } }`)).body.data.products.total).toBeGreaterThanOrEqual(0)
  })

  it('enforces auth, validation, versions and depth on mutations', async () => {
    const v = (await call('/api/v1/products?limit=50')).body.items.find((p: any) => p.parentId)
    const m = (key: string, values: string, extra = '') => gql(`mutation { updateProduct(id: "${v.id}", values: ${values} ${extra}) { version values } }`, key)
    expect((await m('demo-readonly', '{brand: "X"}')).body.errors[0].message).toContain('forbidden')
    expect((await m('demo-editor', '{price: -5}')).body.errors[0].message).toContain('validation failed')
    const ok = await m('demo-editor', '{brand: "GraphQL brand"}')
    expect(ok.body.data.updateProduct.values.brand).toBe('GraphQL brand')
    expect((await m('demo-editor', '{brand: "Again"}', 'expectedVersion: 1')).body.errors[0].message).toContain('version mismatch')
    expect((await gql(`mutation { updateProduct(id: "nope", values: {}) { version } }`, 'demo-editor')).body.errors[0].message).toContain('not found')
    const deep = await gql(`{ products { items { variants { parent { variants { parent { variants { sku } } } } } } } }`)
    expect(deep.status).toBe(400)
    expect((await call('/graphql', { method: 'POST', headers: auth('demo-readonly'), body: JSON.stringify({ query: 1 }) })).status).toBe(400)
    expect((await gql('{ nope ')).status).toBe(400)
  })
})
