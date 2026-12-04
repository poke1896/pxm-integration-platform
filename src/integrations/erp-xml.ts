// ERP -> PIM integration: SAP-style material master XML to catalog products.
//
//   <MaterialMaster>
//     <Material>
//       <MATNR>MAT-400001</MATNR>            material number (the integration key)
//       <EAN11>7441000000016</EAN11>         GTIN
//       <MAKTX lang="ES">Leche ...</MAKTX>   description per language
//       <BRAND>Finca Alta</BRAND>
//       <MATKL>DAIRY</MATKL>                 material group -> category
//       <NTGEW>1000</NTGEW><GEWEI>ML</GEWEI> net content + unit
//       <PRICE currency="CRC">1290.00</PRICE>
//       <TAXKM>1</TAXKM>                     tax class -> IVA rate
//       <LABST>34</LABST>                    unrestricted stock
//       <PARENT_SKU>FAM-DAI-0001</PARENT_SKU> optional family
//     </Material>
//   </MaterialMaster>
//
// The import is idempotent: products are matched by MATNR and a content hash is kept
// per material, so re-sending the same file (an ERP retry after a timeout) creates no
// duplicates and no spurious updates. Each material succeeds or fails on its own.

import { createHash } from 'node:crypto'
import { XMLParser } from 'fast-xml-parser'
import type { PropertyValue } from '../domain/types.js'
import { validateValues } from '../domain/values.js'
import type { CatalogStore } from '../store/catalog-store.js'

export const MAX_XML_BYTES = 2 * 1024 * 1024

const CATEGORY_BY_GROUP: Record<string, string> = {
  DAIRY: 'dairy', BAKERY: 'bakery', BEVERAGE: 'beverages', BEVERAGES: 'beverages', PRODUCE: 'produce',
  PANTRY: 'pantry', GROCERY: 'pantry', SNACKS: 'snacks', FROZEN: 'frozen', HOUSEHOLD: 'household', PERSONAL: 'personal_care',
}
const UNIT_BY_SAP: Record<string, string> = { G: 'g', GR: 'g', KG: 'kg', ML: 'ml', L: 'l', LT: 'l', ST: 'units', EA: 'units', UN: 'units' }
/** Costa Rica IVA: 13 % general, 1 % basic basket, 4 % some services, 0 % exempt. */
const TAX_BY_CLASS: Record<string, number> = { '0': 0, '1': 1, '2': 4, '3': 13 }

export interface MappedMaterial {
  matnr: string
  sku: string
  parentSku?: string
  values: Record<string, PropertyValue>
}

export interface ImportReport {
  received: number
  created: number
  updated: number
  unchanged: number
  failed: number
  errors: { matnr: string; problems: string[] }[]
  products: { matnr: string; id: string; outcome: 'created' | 'updated' | 'unchanged' }[]
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false, // keep "0012" as text; numbers are converted explicitly below
  processEntities: false,
  isArray: (name) => name === 'Material' || name === 'MAKTX',
})

type Raw = Record<string, unknown>
const text = (v: unknown): string | undefined => {
  if (v === undefined || v === null) return undefined
  if (typeof v === 'object') return text((v as Raw)['#text'])
  const s = String(v).trim()
  return s === '' ? undefined : s
}

/** Pure transformation XML -> JSON (no side effects; easy to test and to show). */
export function parseMaterialMaster(xml: string): { materials: MappedMaterial[]; errors: { matnr: string; problems: string[] }[] } {
  if (Buffer.byteLength(xml) > MAX_XML_BYTES) throw new Error(`XML larger than ${MAX_XML_BYTES} bytes`)
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('DTDs and entities are not allowed')
  const doc = parser.parse(xml) as Raw
  const root = doc.MaterialMaster as Raw | undefined
  if (!root) throw new Error('missing <MaterialMaster> root element')
  const items = (root.Material as Raw[] | undefined) ?? []

  const materials: MappedMaterial[] = []
  const errors: { matnr: string; problems: string[] }[] = []
  for (const m of items) {
    const matnr = text(m.MATNR)
    if (!matnr) {
      errors.push({ matnr: '(missing)', problems: ['MATNR is required'] })
      continue
    }
    const problems: string[] = []
    const values: Record<string, PropertyValue> = { erp_material: matnr }

    const names: Record<string, string> = {}
    for (const d of (m.MAKTX as unknown[] | undefined) ?? []) {
      const lang = (typeof d === 'object' && d ? String((d as Raw)['@_lang'] ?? 'ES') : 'ES').toUpperCase()
      const t = text(d)
      if (t) names[lang === 'EN' ? 'en-US' : 'es-CR'] = t
    }
    if (Object.keys(names).length) values.name = names

    const ean = text(m.EAN11)
    if (ean) values.gtin = ean
    const brand = text(m.BRAND)
    if (brand) values.brand = brand
    const group = text(m.MATKL)?.toUpperCase()
    if (group) {
      const cat = CATEGORY_BY_GROUP[group]
      if (cat) values.category = cat
      else problems.push(`unknown material group ${group}`)
    }
    const net = text(m.NTGEW)
    if (net) values.net_content = Number(net)
    const unit = text(m.GEWEI)?.toUpperCase()
    if (unit) {
      const u = UNIT_BY_SAP[unit]
      if (u) values.unit_of_measure = u
      else problems.push(`unknown unit ${unit}`)
    }
    const price = text(m.PRICE)
    if (price) {
      const currency = typeof m.PRICE === 'object' ? String((m.PRICE as Raw)['@_currency'] ?? 'CRC') : 'CRC'
      if (currency !== 'CRC') problems.push(`price currency ${currency} not supported (expected CRC)`)
      else values.price = Number(price)
    }
    const tax = text(m.TAXKM)
    if (tax !== undefined) {
      const rate = TAX_BY_CLASS[tax]
      if (rate === undefined) problems.push(`unknown tax class ${tax}`)
      else values.tax_rate = rate
    }
    const stock = text(m.LABST)
    if (stock) values.stock = Math.max(0, Math.floor(Number(stock)))

    problems.push(...validateValues(values).map((i) => `${i.property}: ${i.message}`))
    if (problems.length) {
      errors.push({ matnr, problems })
      continue
    }
    const parentSku = text(m.PARENT_SKU)
    materials.push({ matnr, sku: text(m.SKU) ?? matnr, ...(parentSku ? { parentSku } : {}), values })
  }
  return { materials, errors }
}

const hashOf = (m: MappedMaterial) => createHash('sha256').update(JSON.stringify([m.sku, m.parentSku ?? null, m.values])).digest('hex')

export class ErpImporter {
  /** matnr -> hash of the last payload applied (idempotency / change detection). */
  private readonly lastHash = new Map<string, string>()

  constructor(private readonly store: CatalogStore) {}

  import(xml: string, actor = 'erp-integration'): ImportReport {
    const { materials, errors } = parseMaterialMaster(xml)
    const report: ImportReport = { received: materials.length + errors.length, created: 0, updated: 0, unchanged: 0, failed: errors.length, errors: [...errors], products: [] }

    for (const m of materials) {
      const h = hashOf(m)
      const existing = this.store.getByErpMaterial(m.matnr)
      if (existing && this.lastHash.get(m.matnr) === h) {
        report.unchanged++
        report.products.push({ matnr: m.matnr, id: existing.id, outcome: 'unchanged' })
        continue
      }
      try {
        if (existing) {
          const updated = this.store.update(existing.id, m.values, actor)
          if (updated.version === existing.version) report.unchanged++
          else report.updated++
          report.products.push({ matnr: m.matnr, id: existing.id, outcome: updated.version === existing.version ? 'unchanged' : 'updated' })
        } else {
          const parent = m.parentSku ? this.store.getBySku(m.parentSku) : undefined
          if (m.parentSku && !parent) throw new Error(`parent SKU ${m.parentSku} not found`)
          const created = this.store.create({ sku: m.sku, parentId: parent?.id ?? null, values: m.values }, actor)
          report.created++
          report.products.push({ matnr: m.matnr, id: created.id, outcome: 'created' })
        }
        this.lastHash.set(m.matnr, h)
      } catch (err) {
        report.failed++
        report.errors.push({ matnr: m.matnr, problems: [(err as Error).message] })
      }
    }
    return report
  }
}

export const SAMPLE_ERP_XML = `<?xml version="1.0" encoding="UTF-8"?>
<MaterialMaster>
  <Material>
    <MATNR>MAT-900001</MATNR>
    <SKU>ERP-CAF-340G</SKU>
    <EAN11>7449000000017</EAN11>
    <MAKTX lang="ES">Café en grano tueste claro</MAKTX>
    <MAKTX lang="EN">Light roast whole bean coffee</MAKTX>
    <BRAND>Altura Tarrazú</BRAND>
    <MATKL>BEVERAGE</MATKL>
    <NTGEW>340</NTGEW>
    <GEWEI>G</GEWEI>
    <PRICE currency="CRC">4590.00</PRICE>
    <TAXKM>1</TAXKM>
    <LABST>48</LABST>
  </Material>
  <Material>
    <MATNR>MAT-900002</MATNR>
    <SKU>ERP-AGU-600ML</SKU>
    <EAN11>7449000000024</EAN11>
    <MAKTX lang="ES">Agua de coco natural</MAKTX>
    <BRAND>Del Trópico</BRAND>
    <MATKL>BEVERAGE</MATKL>
    <NTGEW>600</NTGEW>
    <GEWEI>ML</GEWEI>
    <PRICE currency="CRC">1250.00</PRICE>
    <TAXKM>3</TAXKM>
    <LABST>0</LABST>
  </Material>
  <Material>
    <MATNR>MAT-900003</MATNR>
    <EAN11>7449000000099</EAN11>
    <MAKTX lang="ES">Producto con GTIN inválido</MAKTX>
    <MATKL>SNACKS</MATKL>
    <PRICE currency="USD">2.10</PRICE>
  </Material>
</MaterialMaster>`
