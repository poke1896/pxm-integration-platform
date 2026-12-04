// End-to-end walkthrough against a running server (used in CI after `npm run build`).
//   BASE_URL=http://localhost:8080 npm run demo
const BASE = process.env.BASE_URL ?? 'http://localhost:8080'

async function call(path: string, key: string, init: { method?: string; body?: string; type?: string; headers?: Record<string, string> } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${key}`, 'content-type': init.type ?? 'application/json', ...init.headers },
    ...(init.body ? { body: init.body } : {}),
  })
  const text = await res.text()
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {
    /* not JSON */
  }
  return { status: res.status, headers: res.headers, body: body as Record<string, unknown> }
}

function expect(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    console.error(`FAIL ${msg}`)
    process.exit(1)
  }
  console.log(`ok   ${msg}`)
}

const families = await call('/api/v1/products?parents_only=true&limit=1', 'demo-readonly')
const fam = (families.body.items as { id: string }[])[0]
expect(fam, 'list families')

const created = await call('/api/v1/products', 'demo-editor', {
  method: 'POST',
  headers: { 'idempotency-key': `demo-${Date.now()}` },
  body: JSON.stringify({ sku: `DEMO-${Date.now()}`, parentId: fam?.id, values: { gtin: '4006381333931', net_content: 250, price: 1500, stock: 40, main_image: 'ast_demo' } }),
})
expect(created.status === 201, 'create a variant (201)')
const id = String(created.body.id)
const resolved = (created.body.resolved as { values: Record<string, unknown> }).values
expect(resolved.price_with_tax !== null, `formulas computed (price with IVA ${String(resolved.price_with_tax)})`)

const etag = created.headers.get('etag') ?? ''
const patched = await call(`/api/v1/products/${id}`, 'demo-editor', { method: 'PATCH', headers: { 'if-match': etag }, body: JSON.stringify({ price: 1600 }) })
expect(patched.status === 200, 'PATCH with If-Match')
const stale = await call(`/api/v1/products/${id}`, 'demo-editor', { method: 'PATCH', headers: { 'if-match': etag }, body: JSON.stringify({ price: 1700 }) })
expect(stale.status === 412, 'stale If-Match rejected (412)')

for (const [key, to] of [['demo-editor', 'enrichment'], ['demo-editor', 'review'], ['demo-reviewer', 'approved'], ['demo-publisher', 'published']] as const) {
  const r = await call(`/api/v1/products/${id}/transitions`, key, { method: 'POST', body: JSON.stringify({ to }) })
  expect(r.status === 200, `workflow -> ${to}`)
}

const xml = await (await fetch(`${BASE}/api/v1/imports/erp/sample`)).text()
const erp = await call('/api/v1/imports/erp', 'demo-integration', { method: 'POST', type: 'application/xml', body: xml })
expect(erp.status === 200 && Number(erp.body.created) + Number(erp.body.unchanged) === 2, 'ERP XML import (idempotent)')

const gql = await call('/graphql', 'demo-readonly', { method: 'POST', body: JSON.stringify({ query: `{ product(id: "${id}") { state readiness { channel ready } } }` }) })
expect((gql.body.data as { product: { state: string } }).product.state === 'published', 'GraphQL sees the published product')

const events = await call('/sandbox/receiver/events?limit=50', 'demo-readonly')
const items = events.body.items as { type: string; signatureValid: boolean }[]
expect(items.some((e) => e.type === 'product.published' && e.signatureValid), 'signed webhook received and verified')

const feed = await call('/api/v1/channels/webstore/feed?format=csv', 'demo-readonly')
expect(String(feed.body).startsWith('sku,title'), 'web store CSV feed')
console.log('\nEnd-to-end demo passed.')
