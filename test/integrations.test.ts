import { describe, expect, it, vi } from 'vitest'
import { EnrichmentService, GeminiProvider, guardrails, providerFromEnv, TemplateProvider, type CopyProvider } from '../src/ai/enrichment.js'
import { ErpImporter, parseMaterialMaster, SAMPLE_ERP_XML } from '../src/integrations/erp-xml.js'
import { buildFeed, toCsv, toXml } from '../src/integrations/feeds.js'
import { ReplayGuard, sign, verify } from '../src/integrations/signing.js'
import { backoffMs, MAX_ATTEMPTS, WebhookDispatcher, type Fetcher } from '../src/integrations/webhooks.js'
import { seedCatalog } from '../src/seed/supermarket.js'
import { CatalogStore, ConflictError, decodeCursor, encodeCursor } from '../src/store/catalog-store.js'

describe('webhook signatures', () => {
  const secret = 'whsec_test_secret_123'
  it('signs and verifies, rejecting tampering, old timestamps and garbage', () => {
    const h = sign(secret, '{"a":1}', 1_000)
    expect(verify(secret, '{"a":1}', h, 1_010)).toEqual({ ok: true, timestamp: 1_000 })
    expect(verify(secret, '{"a":2}', h, 1_010)).toMatchObject({ ok: false, reason: 'signature mismatch' })
    expect(verify('other-secret-value', '{"a":1}', h, 1_010)).toMatchObject({ ok: false })
    expect(verify(secret, '{"a":1}', h, 2_000)).toMatchObject({ ok: false, reason: expect.stringContaining('tolerance') })
    expect(verify(secret, 'x', undefined, 1)).toMatchObject({ ok: false, reason: 'missing signature header' })
    expect(verify(secret, 'x', 't=abc,v1=zz', 1)).toMatchObject({ ok: false, reason: 'malformed signature header' })
  })

  it('remembers event ids inside the window', () => {
    const g = new ReplayGuard(60)
    expect(g.firstTime('evt_1', 100)).toBe(true)
    expect(g.firstTime('evt_1', 120)).toBe(false)
    expect(g.firstTime('evt_1', 200)).toBe(true) // expired from the window
  })
})

describe('outgoing webhooks', () => {
  const setup = (responses: (number | Error)[]) => {
    let now = 1_000_000
    const calls: { url: string; headers: Record<string, string>; body: string }[] = []
    const fetcher: Fetcher = vi.fn(async (url, init) => {
      calls.push({ url, headers: init.headers, body: init.body })
      const r = responses.shift() ?? 200
      if (r instanceof Error) throw r
      return { status: r }
    })
    const d = new WebhookDispatcher(fetcher, () => now, () => 0.5)
    return { d, calls, advance: (ms: number) => (now += ms), fetcher }
  }

  it('delivers signed events only to matching subscriptions', async () => {
    const { d, calls } = setup([200])
    const sub = d.subscribe({ url: 'https://example.com/hook', events: ['product.published'], secret: 'whsec_known_secret_1' })
    d.subscribe({ url: 'https://example.com/other', events: ['product.deleted'] })
    const eventId = d.publish('product.published', { id: 'prd_1' })
    expect(await d.drain()).toEqual({ sent: 1, failed: 0, dead: 0 })
    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.headers['x-pxm-event-id']).toBe(eventId)
    const t = Number(/t=(\d+)/.exec(call.headers['x-pxm-signature'] ?? '')?.[1])
    expect(verify(sub.secret, call.body, call.headers['x-pxm-signature'], t)).toMatchObject({ ok: true })
    expect(JSON.parse(call.body)).toMatchObject({ id: eventId, type: 'product.published', data: { id: 'prd_1' } })
  })

  it('retries with exponential backoff and moves to the dead-letter queue', async () => {
    const { d, advance } = setup(Array(MAX_ATTEMPTS).fill(503))
    d.subscribe({ url: 'https://example.com/hook', events: ['product.created'] })
    d.publish('product.created', {})
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await d.drain()
      advance(10 * 60_000)
    }
    const [delivery] = d.list()
    expect(delivery).toMatchObject({ status: 'dead', attempts: MAX_ATTEMPTS, lastStatus: 503 })
    expect(d.list({ status: 'dead' })).toHaveLength(1)
    // replay keeps the event id and succeeds once the receiver is healthy
    d.replay(delivery!.id)
    expect(await d.drain()).toMatchObject({ sent: 1 })
    expect(() => d.replay(delivery!.id)).toThrow('only dead')
    expect(() => d.replay('nope')).toThrow('not found')
  })

  it('does not retry permanent 4xx errors but retries 429 and network errors', async () => {
    const { d, advance } = setup([400, 429, new Error('ECONNRESET'), 200])
    d.subscribe({ url: 'https://example.com/a', events: ['product.created'] })
    d.publish('product.created', {})
    await d.drain()
    expect(d.list()[0]).toMatchObject({ status: 'dead', lastStatus: 400 })
    d.publish('product.created', {})
    await d.drain() // 429
    expect(await d.drain()).toEqual({ sent: 0, failed: 0, dead: 0 }) // not due yet
    advance(60_000)
    await d.drain() // network error
    advance(60_000)
    await d.drain()
    expect(d.list({ status: 'succeeded' })).toHaveLength(1)
  })

  it('validates subscriptions and computes jittered backoff', () => {
    const { d } = setup([])
    expect(() => d.subscribe({ url: 'http://example.com/x', events: ['product.created'] })).toThrow('https')
    const sub = d.subscribe({ url: 'http://localhost:9000/x', events: ['product.created'] })
    expect(d.subscriptions()).toHaveLength(1)
    expect(d.unsubscribe(sub.id)).toBe(true)
    expect(backoffMs(1, () => 0)).toBe(1_000)
    expect(backoffMs(1, () => 1)).toBe(2_000)
    expect(backoffMs(20, () => 1)).toBe(300_000)
  })

  it('kills deliveries whose subscription was removed', async () => {
    const { d } = setup([])
    const sub = d.subscribe({ url: 'https://example.com/a', events: ['product.created'] })
    d.publish('product.created', {})
    d.unsubscribe(sub.id)
    await d.drain()
    expect(d.list()[0]).toMatchObject({ status: 'dead', lastError: 'subscription removed' })
  })
})

describe('ERP XML integration', () => {
  it('maps SAP-style XML to catalog JSON and reports bad records', () => {
    const { materials, errors } = parseMaterialMaster(SAMPLE_ERP_XML)
    expect(materials).toHaveLength(2)
    expect(materials[0]).toMatchObject({
      matnr: 'MAT-900001',
      sku: 'ERP-CAF-340G',
      values: { gtin: '7449000000017', brand: 'Altura Tarrazú', category: 'beverages', net_content: 340, unit_of_measure: 'g', price: 4590, tax_rate: 1, stock: 48, name: { 'es-CR': 'Café en grano tueste claro', 'en-US': 'Light roast whole bean coffee' } },
    })
    expect(errors[0]?.matnr).toBe('MAT-900003')
    expect(errors[0]?.problems.join()).toMatch(/currency USD/)
    expect(errors[0]?.problems.join()).toMatch(/gtin/)
  })

  it('rejects dangerous or malformed documents', () => {
    expect(() => parseMaterialMaster('<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><MaterialMaster/>')).toThrow('DTDs')
    expect(() => parseMaterialMaster('<Other/>')).toThrow('MaterialMaster')
    expect(() => parseMaterialMaster('x'.repeat(3 * 1024 * 1024))).toThrow('larger')
    const odd = parseMaterialMaster('<MaterialMaster><Material><MAKTX>sin matnr</MAKTX></Material><Material><MATNR>M1</MATNR><MATKL>CARS</MATKL><GEWEI>OZ</GEWEI><TAXKM>9</TAXKM></Material></MaterialMaster>')
    expect(odd.errors.map((e) => e.matnr)).toEqual(['(missing)', 'M1'])
    expect(odd.errors[1]?.problems).toEqual(expect.arrayContaining(['unknown material group CARS', 'unknown unit OZ', 'unknown tax class 9']))
  })

  it('is idempotent: re-sending the same file creates and updates nothing', () => {
    const store = new CatalogStore()
    const erp = new ErpImporter(store)
    const first = erp.import(SAMPLE_ERP_XML)
    expect(first).toMatchObject({ received: 3, created: 2, updated: 0, failed: 1 })
    const second = erp.import(SAMPLE_ERP_XML)
    expect(second).toMatchObject({ created: 0, updated: 0, unchanged: 2 })
    const changed = erp.import(SAMPLE_ERP_XML.replace('<LABST>48</LABST>', '<LABST>12</LABST>'))
    expect(changed).toMatchObject({ updated: 1, unchanged: 1 })
    expect(store.getByErpMaterial('MAT-900001')?.values.stock).toBe(12)
  })

  it('links variants to their family and reports a missing parent', () => {
    const store = new CatalogStore()
    store.create({ sku: 'FAM-X', values: { brand: 'B' } }, 't')
    const xml = (parent: string) => `<MaterialMaster><Material><MATNR>M-${parent}</MATNR><SKU>V-${parent}</SKU><PARENT_SKU>${parent}</PARENT_SKU><NTGEW>1</NTGEW></Material></MaterialMaster>`
    expect(new ErpImporter(store).import(xml('FAM-X'))).toMatchObject({ created: 1 })
    expect(store.getBySku('V-FAM-X')?.parentId).toBe(store.getBySku('FAM-X')?.id)
    const bad = new ErpImporter(store).import(xml('NOPE'))
    expect(bad.errors[0]?.problems[0]).toContain('parent SKU NOPE not found')
  })
})

describe('catalog store', () => {
  it('paginates with stable cursors and filters', () => {
    const store = new CatalogStore()
    seedCatalog(store, { families: 12, seed: 7 })
    const total = store.count()
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const page = store.list({ limit: 7, cursor })
      page.items.forEach((p) => seen.add(p.id))
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    expect(seen.size).toBe(total)
    const dairy = store.list({ limit: 500, category: 'dairy' }).items
    expect(dairy.some((p) => p.parentId)).toBe(true)
    expect(dairy.every((p) => (p.values.category ?? store.parentOf(p)?.values.category) === 'dairy')).toBe(true)
    expect(store.list({ limit: 500, parentId: null }).total).toBe(12)
    expect(store.list({ limit: 5, q: 'café' }).total).toBeGreaterThan(0)
    expect(store.list({ limit: 5, cursor: encodeCursor('prd_99999999') }).items).toEqual([])
    expect(decodeCursor(encodeCursor('prd_1'))).toBe('prd_1')
  })

  it('handles 10,000+ products quickly', () => {
    const store = new CatalogStore()
    const t0 = performance.now()
    seedCatalog(store, { families: 2_400 })
    expect(store.count()).toBeGreaterThan(10_000)
    const page = store.list({ limit: 200, category: 'beverages' })
    expect(page.items).toHaveLength(200)
    expect(performance.now() - t0).toBeLessThan(5_000)
  })

  it('versions writes, detects conflicts and merges localized values', () => {
    const store = new CatalogStore(() => '2026-01-01T00:00:00Z')
    const events: string[] = []
    store.onEvent((e) => events.push(e.type))
    const p = store.create({ sku: 'abc', values: { name: { 'es-CR': 'Leche' }, erp_material: 'M1' }, state: 'published' }, 'ana')
    expect(p.sku).toBe('ABC')
    expect(() => store.create({ sku: 'ABC', values: {} }, 'ana')).toThrow(ConflictError)
    expect(() => store.create({ sku: 'X1', parentId: 'nope', values: {} }, 'ana')).toThrow('parent')
    const u = store.update(p.id, { name: { 'en-US': 'Milk' } }, 'ana', 1)
    expect(u.values.name).toEqual({ 'es-CR': 'Leche', 'en-US': 'Milk' })
    expect(u.version).toBe(2)
    expect(u.state).toBe('review') // edited after publishing
    expect(() => store.update(p.id, { brand: 'x' }, 'ana', 1)).toThrow('version mismatch')
    expect(store.update(p.id, { name: { 'en-US': 'Milk' } }, 'ana').version).toBe(2) // no-op
    store.update(p.id, { erp_material: 'M2', brand: null }, 'ana')
    expect(store.getByErpMaterial('M2')?.id).toBe(p.id)
    expect(events).toEqual(['product.created', 'product.updated', 'product.state_changed', 'product.updated'])
    expect(store.history(p.id).map((h) => h.action)).toEqual(['created', 'updated', 'state_changed', 'updated'])
    expect(() => store.update('nope', {}, 'x')).toThrow('not found')
    expect(() => store.setState('nope', 'draft', 'x')).toThrow('not found')
  })

  it('deletes products, but never a family that still has variants', () => {
    const store = new CatalogStore()
    const fam = store.create({ sku: 'FAM', values: {} }, 'a')
    const v = store.create({ sku: 'VAR', parentId: fam.id, values: { erp_material: 'M9' } }, 'a')
    expect(() => store.delete(fam.id, 'a')).toThrow('variants first')
    expect(store.delete(v.id, 'a')).toBe(true)
    expect(store.getByErpMaterial('M9')).toBeUndefined()
    expect(store.delete('nope', 'a')).toBe(false)
    expect(store.getAsset('nope')).toBeUndefined()
    expect(store.addAsset({ url: '/x.svg', kind: 'image', altText: {}, source: 'upload' }).id).toMatch(/^ast_/)
    expect(store.listAssets()).toHaveLength(1)
  })
})

describe('channel feeds', () => {
  const store = new CatalogStore()
  seedCatalog(store, { families: 24 })

  it('exports only published, channel-ready products and explains the rest', () => {
    const feed = buildFeed(store, 'webstore')
    expect(feed.items.length).toBeGreaterThan(0)
    expect(feed.skipped.length).toBeGreaterThan(0)
    expect(feed.items[0]).toHaveProperty('title')
    expect(feed.items[0]?.image).toMatch(/^\/media\//)
    expect(feed.skipped.some((s) => s.reason.startsWith('state is'))).toBe(true)
    const market = buildFeed(store, 'marketplace', 'en-US', 20)
    expect(market.items.length + market.skipped.length).toBeLessThanOrEqual(20)
    expect(() => buildFeed(store, 'nope')).toThrow('unknown channel')
  })

  it('writes safe CSV and XML', () => {
    const csv = toCsv([{ a: '=HYPERLINK("x")', b: 'with, comma', c: 'quote "q"', d: null }])
    expect(csv).toBe(`a,b,c,d\r\n"'=HYPERLINK(""x"")","with, comma","quote ""q""",\r\n`)
    expect(toCsv([])).toBe('')
    const xml = toXml({ channel: 'web', locale: 'es-CR', generatedAt: 'now', items: [{ title: 'A & <B>', price: 1, x: null }], skipped: [] })
    expect(xml).toContain('<title>A &amp; &lt;B&gt;</title>')
    expect(xml).toContain('<x></x>')
  })
})

describe('AI enrichment', () => {
  const store = new CatalogStore()
  const fam = store.create({ sku: 'FAM', values: { brand: 'Finca Alta', name: { 'es-CR': 'Leche', 'en-US': 'Milk' }, unit_of_measure: 'ml', allergens: 'milk', country_of_origin: 'Costa Rica' } }, 'seed')
  const v = store.create({ sku: 'V1', parentId: fam.id, values: { net_content: 1000 } }, 'seed')

  it('produces validated suggestions that a person must approve', async () => {
    const svc = new EnrichmentService(store, new TemplateProvider())
    const s = await svc.suggest(v.id, 'es-CR')
    expect(s.status).toBe('pending')
    expect(s.copy.description).toContain('Finca Alta')
    expect(store.get(v.id)?.values.description).toBeUndefined() // nothing written yet
    svc.decide(s.id, 'approve', 'luis')
    expect(store.get(v.id)?.values.description).toEqual({ 'es-CR': s.copy.description })
    expect(store.history(v.id).at(-1)?.actor).toContain('approved AI suggestion')
    expect(() => svc.decide(s.id, 'reject', 'luis')).toThrow('already approved')
    const en = await svc.suggest(v.id, 'en-US')
    expect(svc.decide(en.id, 'reject', 'luis', 'tone').status).toBe('rejected')
    expect(svc.list(v.id)).toHaveLength(2)
    expect(svc.get(en.id)?.reason).toBe('tone')
    await expect(svc.suggest('nope', 'es-CR')).rejects.toThrow('not found')
    expect(() => svc.decide('nope', 'approve', 'x')).toThrow('not found')
  })

  it('blocks invented numbers, health claims, HTML, missing brand and bad JSON', async () => {
    const facts = { brand: 'Finca Alta', net_content: 1000 }
    expect(guardrails({ description: 'Finca Alta milk in 1000 ml.', bullet_features: 'Fresh · Local' }, facts)).toEqual([])
    const bad = guardrails({ description: 'Cures colds! 50% off <b>now</b>', bullet_features: 'Guaranteed fresh' }, facts)
    expect(bad).toEqual(expect.arrayContaining(['brand is not mentioned', 'contains a health or absolute claim', 'number "50" is not in the product data', 'contains HTML']))
    const liar: CopyProvider = { name: 'liar', generate: async () => ({ description: 'Finca Alta milk, clinically proven to heal you fast and well.', bullet_features: 'Finca Alta · heals' }) }
    await expect(new EnrichmentService(store, liar).suggest(v.id, 'en-US')).rejects.toThrow('guardrails')
    const broken: CopyProvider = { name: 'broken', generate: async () => ({ description: 'short' }) }
    await expect(new EnrichmentService(store, broken).suggest(v.id, 'en-US')).rejects.toThrow('schema')
  })

  it('calls Gemini over REST and picks providers from env', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"description":"d","bullet_features":"b"}' }] } }] }), { status: 200 }))
    const g = new GeminiProvider('key', 'gemini-2.5-flash', fetcher as unknown as typeof fetch)
    expect(await g.generate({ brand: 'x' }, 'es-CR')).toEqual({ description: 'd', bullet_features: 'b' })
    const failing = new GeminiProvider('key', 'm', (async () => new Response('no', { status: 500 })) as unknown as typeof fetch)
    await expect(failing.generate({}, 'es-CR')).rejects.toThrow('500')
    expect(providerFromEnv({}).name).toBe('template')
    expect(providerFromEnv({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'k' }).name).toBe('gemini')
    expect(providerFromEnv({ AI_PROVIDER: 'claude', ANTHROPIC_API_KEY: 'k' }).name).toBe('claude')
  })
})
