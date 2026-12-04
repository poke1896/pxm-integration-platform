import { beforeEach, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { buildDeps, createApp } from '../src/gateway.js'
import { remoteCaller, TOOLS, type ApiCaller } from '../src/mcp/tools.js'

let api: ApiCaller
const tool = (name: string) => {
  const t = TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(name)
  return (args: Record<string, unknown>) => t.run(args, api)
}

beforeEach(() => {
  const app = createApp(buildDeps(loadConfig({ NODE_ENV: 'test', SEED_FAMILIES: '12' } as NodeJS.ProcessEnv)))
  const local = ((input: URL | string, init?: RequestInit) => {
    const u = input instanceof URL ? input : new URL(input)
    return Promise.resolve(app.request(`${u.pathname}${u.search}`, init))
  }) as typeof fetch
  api = remoteCaller('http://in-process.local', 'demo-editor', local)
})

describe('MCP tools', () => {
  it('exposes read-only and write tools with descriptions', () => {
    expect(TOOLS.map((t) => t.name)).toEqual(['search_products', 'get_product', 'check_readiness', 'evaluate_formula', 'update_product', 'transition_product', 'channel_feed_summary'])
    expect(TOOLS.filter((t) => !t.readOnly).map((t) => t.name)).toEqual(['update_product', 'transition_product'])
  })

  it('searches, reads, checks readiness and evaluates formulas', async () => {
    const found = (await tool('search_products')({ q: 'café', limit: 3 })) as { items: { sku: string; readiness: string[] }[] }
    expect(found.items.length).toBeGreaterThan(0)
    expect(found.items[0]?.readiness[0]).toMatch(/webstore: \d+%/)
    const sku = found.items.find((i) => !i.sku.startsWith('FAM'))?.sku ?? found.items[0]!.sku
    const p = (await tool('get_product')({ id: sku, locale: 'en-US' })) as { sku: string }
    expect(p.sku).toBe(sku)
    expect(((await tool('check_readiness')({ id: sku })) as { items: unknown[] }).items).toHaveLength(2)
    expect(await tool('evaluate_formula')({ formula: 'ROUND(price * 2, 0)', productId: sku })).toHaveProperty('result')
    const feed = (await tool('channel_feed_summary')({ channel: 'webstore' })) as { included: number; topReasons: unknown[] }
    expect(feed.included).toBeGreaterThan(0)
    expect(feed.topReasons.length).toBeGreaterThan(0)
  })

  it('writes go through the same rules as the API', async () => {
    const found = (await tool('search_products')({ state: 'enrichment', limit: 5 })) as { items: { id: string; version: number }[] }
    const target = found.items[0]!
    const updated = (await tool('update_product')({ id: target.id, values: { allergens: 'none' }, expectedVersion: target.version })) as { version: number }
    expect(updated.version).toBe(target.version + 1)
    await expect(tool('update_product')({ id: target.id, values: { allergens: 'x' }, expectedVersion: target.version })).rejects.toThrow('412')
    await expect(tool('update_product')({ id: target.id, values: { price: -1 } })).rejects.toThrow(/422 Validation failed .*price/)
    await expect(tool('transition_product')({ id: target.id, to: 'published' })).rejects.toThrow('409')
    await expect(tool('get_product')({ id: 'nope' })).rejects.toThrow('404 Product not found')
  })

  it('returns non-JSON bodies as text', async () => {
    const caller = remoteCaller('http://x.local', 'k', (async () => new Response('plain text', { status: 200 })) as unknown as typeof fetch)
    expect(await caller('/anything')).toEqual({ status: 200, body: 'plain text' })
  })
})
