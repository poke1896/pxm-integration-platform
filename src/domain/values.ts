// Value resolution, validation and channel readiness.

import { formulaDependencies, FormulaError, runFormula, type FormulaValue } from './formula.js'
import { isValidGtin } from './gtin.js'
import { CHANNEL_BY_ID, PROPERTIES, PROPERTY_BY_ID } from './model.js'
import type { Channel, Locale, LocalizedValue, Product, PropertyDefinition, PropertyValue } from './types.js'

export const DEFAULT_LOCALE: Locale = 'es-CR'

const isLocalized = (v: PropertyValue | undefined): v is LocalizedValue =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Effective (stored) value of a property, applying variant inheritance:
 * a variant uses its own value when set, otherwise the parent's (if inheritable).
 */
export function storedValue(product: Product, parent: Product | undefined, id: string): PropertyValue | undefined {
  const own = product.values[id]
  if (own !== undefined && own !== null) return own
  const def = PROPERTY_BY_ID.get(id)
  if (parent && def && def.inheritable !== false) return parent.values[id]
  return own
}

/** Order computed properties so each formula runs after the formulas it depends on. */
export function computedOrder(props: readonly PropertyDefinition[] = PROPERTIES): string[] {
  const computed = new Map(props.filter((p) => p.formula).map((p) => [p.id, formulaDependencies(p.formula ?? '')]))
  const order: string[] = []
  const state = new Map<string, 'visiting' | 'done'>()
  const visit = (id: string, path: string[]) => {
    if (state.get(id) === 'done') return
    if (state.get(id) === 'visiting') throw new FormulaError(`circular formula: ${[...path, id].join(' -> ')}`)
    state.set(id, 'visiting')
    for (const dep of computed.get(id) ?? []) if (computed.has(dep)) visit(dep, [...path, id])
    state.set(id, 'done')
    order.push(id)
  }
  for (const id of computed.keys()) visit(id, [])
  return order
}

const ORDER = computedOrder()

export interface ResolvedProduct {
  values: Record<string, FormulaValue | readonly string[]>
  formulaErrors: Record<string, string>
}

/** Flattens a product for one locale and evaluates every formula. */
export function resolveProduct(product: Product, parent: Product | undefined, locale: Locale = DEFAULT_LOCALE): ResolvedProduct {
  const values: Record<string, FormulaValue | readonly string[]> = { sku: product.sku }
  for (const def of PROPERTIES) {
    if (def.formula) continue
    const v = storedValue(product, parent, def.id)
    if (v === undefined) values[def.id] = null
    else if (isLocalized(v)) values[def.id] = v[locale] ?? v[DEFAULT_LOCALE] ?? null
    else values[def.id] = v
  }
  const formulaErrors: Record<string, string> = {}
  for (const id of ORDER) {
    const def = PROPERTY_BY_ID.get(id)
    if (!def?.formula) continue
    try {
      values[id] = runFormula(def.formula, (name) => {
        const v = values[name]
        if (Array.isArray(v)) return v.length
        return (v as FormulaValue | undefined) ?? null
      })
    } catch (err) {
      values[id] = null
      formulaErrors[id] = (err as Error).message
    }
  }
  return { values, formulaErrors }
}

export interface ValidationIssue {
  property: string
  message: string
}

/** Validates the values a client is trying to write (computed properties are read-only). */
export function validateValues(values: Record<string, unknown>): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  for (const [id, raw] of Object.entries(values)) {
    const def = PROPERTY_BY_ID.get(id)
    if (!def) {
      issues.push({ property: id, message: 'unknown property' })
      continue
    }
    if (def.formula) {
      issues.push({ property: id, message: 'computed by a formula; it cannot be written' })
      continue
    }
    if (raw === null) continue
    issues.push(...checkType(def, raw))
  }
  return issues
}

function checkText(def: PropertyDefinition, s: unknown, where = ''): ValidationIssue[] {
  if (typeof s !== 'string') return [{ property: def.id, message: `expected text${where}` }]
  if (def.maxLength && s.length > def.maxLength) return [{ property: def.id, message: `longer than ${def.maxLength} characters${where}` }]
  return []
}

function checkType(def: PropertyDefinition, raw: unknown): ValidationIssue[] {
  const fail = (message: string): ValidationIssue[] => [{ property: def.id, message }]
  switch (def.type) {
    case 'text':
    case 'rich_text': {
      if (def.localized) {
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('expected an object of locale -> text, e.g. {"es-CR": "..."}')
        const out: ValidationIssue[] = []
        for (const [loc, s] of Object.entries(raw)) {
          if (loc !== 'es-CR' && loc !== 'en-US') out.push({ property: def.id, message: `unsupported locale ${loc}` })
          else out.push(...checkText(def, s, ` (${loc})`))
        }
        return out
      }
      return checkText(def, raw)
    }
    case 'number': {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return fail('expected a number')
      if (def.min !== undefined && raw < def.min) return fail(`must be >= ${def.min}`)
      if (def.max !== undefined && raw > def.max) return fail(`must be <= ${def.max}`)
      return []
    }
    case 'boolean':
      return typeof raw === 'boolean' ? [] : fail('expected true or false')
    case 'enum':
      return typeof raw === 'string' && def.options?.includes(raw) ? [] : fail(`expected one of: ${def.options?.join(', ')}`)
    case 'date':
      return typeof raw === 'string' && !Number.isNaN(Date.parse(raw)) ? [] : fail('expected an ISO date')
    case 'gtin':
      return typeof raw === 'string' && isValidGtin(raw) ? [] : fail('invalid GTIN (length or GS1 check digit)')
    case 'asset':
      if (typeof raw === 'string') return []
      if (Array.isArray(raw) && raw.every((x) => typeof x === 'string')) return []
      return fail('expected an asset id or a list of asset ids')
  }
}

export interface Readiness {
  channel: string
  ready: boolean
  /** 0-100: share of required checks that pass. */
  score: number
  missing: string[]
  problems: string[]
}

const present = (v: unknown) => !(v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0))

/** PXM view: is this product good enough to publish on a given channel? */
export function channelReadiness(product: Product, parent: Product | undefined, channel: Channel): Readiness {
  const missing: string[] = []
  const problems: string[] = []
  let checks = 0
  let passed = 0
  for (const id of channel.required) {
    for (const loc of PROPERTY_BY_ID.get(id)?.localized ? channel.locales : [DEFAULT_LOCALE]) {
      checks++
      const v = storedValue(product, parent, id)
      const value = isLocalized(v) ? v[loc] : v
      if (present(value)) passed++
      else missing.push(PROPERTY_BY_ID.get(id)?.localized ? `${id} (${loc})` : id)
    }
  }
  const images = [storedValue(product, parent, 'main_image'), storedValue(product, parent, 'gallery')].flat().filter(present).length
  checks++
  if (images >= channel.minImages) passed++
  else problems.push(`needs at least ${channel.minImages} image(s), has ${images}`)

  const resolved = resolveProduct(product, parent, channel.locales[0])
  if (channel.maxTitleLength) {
    checks++
    const title = String(resolved.values.display_title ?? '')
    if (title.length <= channel.maxTitleLength) passed++
    else problems.push(`title is ${title.length} characters (max ${channel.maxTitleLength})`)
  }
  for (const [id, msg] of Object.entries(resolved.formulaErrors)) problems.push(`formula ${id}: ${msg}`)

  const score = checks === 0 ? 100 : Math.round((passed / checks) * 100)
  return { channel: channel.id, ready: missing.length === 0 && problems.length === 0, score, missing, problems }
}

export function readinessFor(product: Product, parent: Product | undefined, channelId: string): Readiness {
  const channel = CHANNEL_BY_ID.get(channelId)
  if (!channel) throw new Error(`unknown channel ${channelId}`)
  return channelReadiness(product, parent, channel)
}
