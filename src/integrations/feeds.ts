// Channel syndication feeds (the "experience" half of PXM).
//
// Each channel maps its own field names to catalog properties. Only products that are
// published AND ready for that channel go out; everything else is reported with the
// reason, so the catalog team knows exactly what to fix.

import { CHANNEL_BY_ID } from '../domain/model.js'
import type { Locale, Product } from '../domain/types.js'
import { channelReadiness, resolveProduct } from '../domain/values.js'
import type { CatalogStore } from '../store/catalog-store.js'

export type FeedFormat = 'json' | 'csv' | 'xml'

export interface FeedResult {
  channel: string
  locale: Locale
  generatedAt: string
  items: Record<string, string | number | boolean | null>[]
  skipped: { sku: string; reason: string }[]
}

export function buildFeed(store: CatalogStore, channelId: string, locale?: Locale, limit = 5_000): FeedResult {
  const channel = CHANNEL_BY_ID.get(channelId)
  if (!channel) throw new Error(`unknown channel ${channelId}`)
  const loc = locale ?? channel.locales[0] ?? 'es-CR'
  const items: FeedResult['items'] = []
  const skipped: FeedResult['skipped'] = []
  const sellable = (p: Product) => p.parentId !== null || store.variantsOf(p.id).length === 0

  let cursor: string | undefined
  do {
    const page = store.list({ limit: 500, cursor })
    for (const p of page.items) {
      if (!sellable(p)) continue
      if (items.length + skipped.length >= limit) break
      if (p.state !== 'published') {
        skipped.push({ sku: p.sku, reason: `state is ${p.state}` })
        continue
      }
      const parent = store.parentOf(p)
      const readiness = channelReadiness(p, parent, channel)
      if (!readiness.ready) {
        skipped.push({ sku: p.sku, reason: [...readiness.missing.map((m) => `missing ${m}`), ...readiness.problems].join('; ') })
        continue
      }
      const resolved = resolveProduct(p, parent, loc).values
      const row: Record<string, string | number | boolean | null> = {}
      for (const [field, source] of Object.entries(channel.mapping)) {
        const v = resolved[source]
        if (Array.isArray(v)) row[field] = v.join('|')
        else if (source === 'main_image' && typeof v === 'string') row[field] = store.getAsset(v)?.url ?? v
        else row[field] = (v as string | number | boolean | null | undefined) ?? null
      }
      items.push(row)
    }
    cursor = page.nextCursor ?? undefined
  } while (cursor && items.length + skipped.length < limit)

  return { channel: channel.id, locale: loc, generatedAt: new Date().toISOString(), items, skipped }
}

/** RFC 4180 CSV. Cells starting with = + - @ are prefixed to stop spreadsheet formula injection. */
export function toCsv(rows: Record<string, unknown>[]): string {
  const first = rows[0]
  if (!first) return ''
  const headers = Object.keys(first)
  const cell = (v: unknown) => {
    let s = v === null || v === undefined ? '' : String(v)
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
  }
  return [headers.join(','), ...rows.map((r) => headers.map((h) => cell(r[h])).join(','))].join('\r\n') + '\r\n'
}

const xmlEscape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')

export function toXml(feed: FeedResult): string {
  const items = feed.items
    .map((row) => `  <item>\n${Object.entries(row).map(([k, v]) => `    <${k}>${v === null ? '' : xmlEscape(String(v))}</${k}>`).join('\n')}\n  </item>`)
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<feed channel="${xmlEscape(feed.channel)}" locale="${feed.locale}" generatedAt="${feed.generatedAt}" count="${feed.items.length}">\n${items}\n</feed>\n`
}
