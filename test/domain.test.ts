import { describe, expect, it } from 'vitest'
import { FormulaError, formulaDependencies, runFormula } from '../src/domain/formula.js'
import { gtinCheckDigit, isValidGtin, makeGtin13, toGtin14 } from '../src/domain/gtin.js'
import { CHANNEL_BY_ID } from '../src/domain/model.js'
import type { Product } from '../src/domain/types.js'
import { channelReadiness, computedOrder, resolveProduct, storedValue, validateValues } from '../src/domain/values.js'
import { availableTransitions, checkTransition, stateAfterEdit } from '../src/domain/workflow.js'

const vals: Record<string, string | number | boolean | null> = { brand: 'Finca Alta', name: 'Leche', price: 1000, tax_rate: 13, stock: 5, empty: '' }
const run = (f: string) => runFormula(f, (n) => vals[n] ?? null)

describe('formula engine', () => {
  it('does arithmetic with precedence and parentheses', () => {
    expect(run('1 + 2 * 3')).toBe(7)
    expect(run('(1 + 2) * 3')).toBe(9)
    expect(run('-price + 10 % 4')).toBe(-998)
    expect(run('ROUND(price * (1 + tax_rate / 100), 0)')).toBe(1130)
  })

  it('handles text, comparisons and logic', () => {
    expect(run('CONCAT(brand, " ", name)')).toBe('Finca Alta Leche')
    expect(run('brand & "!"')).toBe('Finca Alta!')
    expect(run('JOIN(" | ", brand, empty, name)')).toBe('Finca Alta | Leche')
    expect(run('IF(stock > 20, "in", IF(stock > 0, "low", "out"))')).toBe('low')
    expect(run('IF(FALSE, 1)')).toBeNull()
    expect(run('AND(stock >= 5, price != 0) && !FALSE || NULL')).toBe(true)
    expect(run('OR(0, "") ')).toBe(false)
    expect(run('NOT(empty)')).toBe(true)
    expect(run('brand = "Finca Alta"')).toBe(true)
    expect(run('price == 1000')).toBe(true)
    expect(run('price <= 999')).toBe(false)
    expect(run('price < 2000')).toBe(true)
  })

  it('has string and number helpers', () => {
    expect(run("UPPER('a') & LOWER('B') & TRIM('  x   y ')")).toBe('Abx y')
    expect(run('LEN(brand)')).toBe(10)
    expect(run('LEFT(brand, 5)')).toBe('Finca')
    expect(run('TRUNCATE(brand, 6)')).toBe('Finca…')
    expect(run('TRUNCATE(brand, 50)')).toBe('Finca Alta')
    expect(run('CONTAINS(brand, "alta")')).toBe(true)
    expect(run('ABS(-3) + MIN(4, 2) + MAX(1, 9)')).toBe(14)
    expect(run('NUMBER("42") + 1')).toBe(43)
    expect(run('TEXT(5) & ""')).toBe('5')
    expect(run('ISBLANK(missing)')).toBe(true)
    expect(run('COALESCE(missing, empty, name)')).toBe('Leche')
    expect(run('ROUND(2.345, 2)')).toBe(2.35)
    expect(run('"a\\"b"')).toBe('a"b')
    expect(run('.5 + true')).toBe(1.5)
  })

  it('rejects unsafe or broken formulas with clear errors', () => {
    expect(() => run('price / 0')).toThrow(FormulaError)
    expect(() => run('price % 0')).toThrow('division by zero')
    expect(() => run('constructor.constructor("return process")()')).toThrow(FormulaError)
    expect(() => run('HACK(1)')).toThrow('unknown function HACK')
    expect(() => run('toString(1)')).toThrow('unknown function')
    expect(() => run('"open')).toThrow('unterminated string')
    expect(() => run('1 +')).toThrow('unexpected end')
    expect(() => run('(1')).toThrow('expected ")"')
    expect(() => run('1 2')).toThrow('trailing')
    expect(() => run('price $ 2')).toThrow('unexpected character')
    expect(() => run('NUMBER("abc")')).toThrow('not a number')
    expect(() => run('UPPER()')).toThrow('expects 1')
    expect(() => run('IF(1)')).toThrow('IF expects')
    expect(() => run('*')).toThrow('unexpected "*"')
    expect(() => run('1..2')).toThrow('bad number')
    expect(() => run('x'.repeat(600))).toThrow('longer than')
    expect(() => run('('.repeat(40) + '1' + ')'.repeat(40))).toThrow('nested too deeply')
    expect(() => runFormula('CONCAT(big, big)', () => 'x'.repeat(3_000))).toThrow('too long')
    expect(() => runFormula('big * 1e308 * 10', () => 1e308)).toThrow()
  })

  it('reports dependencies and orders computed properties', () => {
    expect(formulaDependencies('ROUND(price * (1 + tax_rate / 100), 0)').sort()).toEqual(['price', 'tax_rate'])
    const order = computedOrder()
    expect(order.indexOf('price_with_tax')).toBeLessThan(order.indexOf('unit_price'))
    expect(() =>
      computedOrder([
        { id: 'a', label: 'a', type: 'number', group: 'commercial', formula: 'b + 1' },
        { id: 'b', label: 'b', type: 'number', group: 'commercial', formula: 'a + 1' },
      ]),
    ).toThrow('circular formula')
  })
})

describe('GS1 GTIN', () => {
  it('validates check digits for every GTIN length', () => {
    expect(isValidGtin('4006381333931')).toBe(true) // EAN-13
    expect(isValidGtin('036000291452')).toBe(true) // UPC-A
    expect(isValidGtin('96385074')).toBe(true) // EAN-8
    expect(isValidGtin('4006381333932')).toBe(false)
    expect(isValidGtin('12345')).toBe(false)
    expect(isValidGtin('abc')).toBe(false)
    expect(toGtin14('036000291452')).toBe('00036000291452')
    expect(() => toGtin14('1')).toThrow('invalid GTIN')
    expect(isValidGtin(makeGtin13('744100000001'))).toBe(true)
    expect(() => gtinCheckDigit('12a')).toThrow()
  })
})

const product = (over: Partial<Product> = {}): Product => ({
  id: 'prd_1',
  sku: 'SKU-1',
  parentId: null,
  values: {},
  state: 'enrichment',
  version: 1,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
})

const family = product({
  id: 'prd_parent',
  values: {
    name: { 'es-CR': 'Café molido', 'en-US': 'Ground coffee' },
    brand: 'Cerro Verde',
    category: 'beverages',
    unit_of_measure: 'g',
    tax_rate: 1,
    description: { 'es-CR': 'Café tico.', 'en-US': 'Costa Rican coffee.' },
    bullet_features: { 'es-CR': 'Tueste medio', 'en-US': 'Medium roast' },
    ingredients: { 'es-CR': 'Café', 'en-US': 'Coffee' },
    allergens: 'none',
    country_of_origin: 'Costa Rica',
  },
})
const variant = product({ id: 'prd_v', parentId: 'prd_parent', values: { gtin: '4006381333931', net_content: 500, price: 4000, stock: 50, main_image: 'ast_1', gallery: ['ast_2'] } })

describe('values, inheritance and readiness', () => {
  it('inherits from the parent unless the property is variant-specific', () => {
    expect(storedValue(variant, family, 'brand')).toBe('Cerro Verde')
    expect(storedValue(product({ values: {} }), family, 'gtin')).toBeUndefined()
    expect(storedValue(variant, undefined, 'brand')).toBeUndefined()
  })

  it('resolves locales and formulas', () => {
    const es = resolveProduct(variant, family, 'es-CR').values
    expect(es.display_title).toBe('Cerro Verde Café molido 500g')
    expect(es.price_with_tax).toBe(4040)
    expect(es.unit_price).toBe(808)
    expect(es.availability).toBe('in_stock')
    expect(resolveProduct(variant, family, 'en-US').values.name).toBe('Ground coffee')
    const kg = resolveProduct(product({ values: { price: 1000, tax_rate: 0, unit_of_measure: 'kg', net_content: 2 } }), undefined).values
    expect(kg.unit_price).toBe(50)
    const units = resolveProduct(product({ values: { price: 1000, unit_of_measure: 'units', net_content: 2, stock: 0 } }), undefined).values
    expect(units.unit_price).toBeNull()
    expect(units.availability).toBe('out_of_stock')
  })

  it('captures formula errors instead of failing the whole product', () => {
    const r = resolveProduct(product({ values: { price: 100, unit_of_measure: 'g', net_content: 0 } }), undefined)
    expect(r.formulaErrors.unit_price).toContain('division by zero')
    expect(channelReadiness(product({ values: { price: 100, unit_of_measure: 'g', net_content: 0 } }), undefined, CHANNEL_BY_ID.get('webstore')!).problems.join()).toContain('formula unit_price')
  })

  it('validates writes against the data model', () => {
    expect(validateValues({ price: 10, brand: 'x', category: 'dairy', on_promotion: true, gtin: '4006381333931', gallery: ['a'], main_image: 'b', name: { 'es-CR': 'x' }, allergens: null })).toEqual([])
    const issues = validateValues({
      nope: 1,
      price_with_tax: 1,
      price: -1,
      tax_rate: 101,
      stock: 'x',
      category: 'cars',
      on_promotion: 'yes',
      gtin: '123',
      name: 'plain',
      description: { 'fr-FR': 'x', 'es-CR': 3 },
      brand: 'x'.repeat(70),
      main_image: 5,
    })
    const props = issues.map((i) => i.property)
    expect(props).toEqual(expect.arrayContaining(['nope', 'price_with_tax', 'price', 'tax_rate', 'stock', 'category', 'on_promotion', 'gtin', 'name', 'description', 'brand', 'main_image']))
  })

  it('scores readiness per channel (PXM)', () => {
    const web = channelReadiness(variant, family, CHANNEL_BY_ID.get('webstore')!)
    expect(web).toMatchObject({ ready: true, score: 100 })
    const market = channelReadiness(variant, family, CHANNEL_BY_ID.get('marketplace')!)
    expect(market.ready).toBe(true)
    const bare = channelReadiness(product({ values: { brand: 'x' } }), undefined, CHANNEL_BY_ID.get('marketplace')!)
    expect(bare.ready).toBe(false)
    expect(bare.missing).toContain('name (en-US)')
    expect(bare.problems[0]).toContain('at least 2 image')
    const longTitle = product({ ...variant, values: { ...variant.values, flavor: { 'en-US': 'x'.repeat(90) } } })
    expect(channelReadiness(longTitle, family, CHANNEL_BY_ID.get('marketplace')!).problems.join()).toContain('title is')
  })
})

describe('workflow', () => {
  const editor = { actor: 'ana', roles: ['editor'] as const }
  it('enforces roles, guards and the four-eyes rule', () => {
    expect(checkTransition(product({ state: 'draft' }), undefined, { to: 'enrichment', ...editor })).toEqual({ ok: true })
    expect(checkTransition(product({ state: 'draft' }), undefined, { to: 'published', ...editor })).toMatchObject({ ok: false, status: 409 })
    expect(checkTransition(product({ state: 'draft' }), undefined, { to: 'enrichment', actor: 'x', roles: ['reviewer'] })).toMatchObject({ ok: false, status: 403 })
    expect(checkTransition(product({ state: 'enrichment' }), undefined, { to: 'review', ...editor })).toMatchObject({ ok: false, status: 422 })
    expect(checkTransition({ ...variant, state: 'enrichment' }, family, { to: 'review', ...editor })).toEqual({ ok: true })
    const inReview = { ...variant, state: 'review' as const }
    expect(checkTransition(inReview, family, { to: 'approved', actor: 'ana', roles: ['reviewer'], submittedBy: 'ana' })).toMatchObject({ ok: false, status: 422 })
    expect(checkTransition(inReview, family, { to: 'approved', actor: 'luis', roles: ['reviewer'], submittedBy: 'ana' })).toEqual({ ok: true })
    expect(checkTransition(inReview, family, { to: 'enrichment', actor: 'luis', roles: ['reviewer'] })).toMatchObject({ ok: false, status: 422 })
    expect(checkTransition(inReview, family, { to: 'enrichment', actor: 'luis', roles: ['reviewer'], comment: 'fix photo' })).toEqual({ ok: true })
    expect(checkTransition({ ...variant, state: 'approved' }, family, { to: 'published', actor: 'sofia', roles: ['publisher'] })).toEqual({ ok: true })
  })

  it('lists next states and reopens edited published products', () => {
    expect(availableTransitions('review').sort()).toEqual(['approved', 'archived', 'enrichment'])
    expect(stateAfterEdit('published')).toBe('review')
    expect(stateAfterEdit('approved')).toBe('review')
    expect(stateAfterEdit('draft')).toBe('draft')
  })
})

describe('configuration', async () => {
  const { loadConfig } = await import('../src/config.js')
  it('applies defaults and rejects bad or unsafe settings', () => {
    expect(loadConfig({} as NodeJS.ProcessEnv)).toMatchObject({ PORT: 8080, DEMO_KEYS: 'on', AI_PROVIDER: 'template' })
    expect(() => loadConfig({ PORT: 'abc' } as NodeJS.ProcessEnv)).toThrow('invalid configuration')
    expect(() => loadConfig({ NODE_ENV: 'production', DEMO_KEYS: 'off' } as NodeJS.ProcessEnv)).toThrow('DAM_WEBHOOK_SECRET must be set')
  })
})
