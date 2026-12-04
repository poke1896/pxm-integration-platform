// Deterministic supermarket catalog generator.
//
// Builds product families (a parent with shared content) and variants (sizes or
// flavors) with realistic gaps: some products miss translations, images or
// compliance data, so the workflow and channel-readiness checks have real work to do.
// Brands are invented. The same seed always produces the same catalog.

import { makeGtin13 } from '../domain/gtin.js'
import type { PropertyValue, WorkflowState } from '../domain/types.js'
import type { CatalogStore } from '../store/catalog-store.js'

function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface Family {
  category: string
  es: string
  en: string
  brands: string[]
  unit: 'g' | 'ml' | 'units' | 'kg' | 'l'
  sizes: number[]
  flavors?: [string, string][]
  basePrice: number
  tax: number
  allergens: string
  ingredientsEs: string
  ingredientsEn: string
  shelfLife: number
}

const FAMILIES: Family[] = [
  { category: 'dairy', es: 'Leche semidescremada', en: 'Semi-skimmed milk', brands: ['Lácteos del Valle', 'Finca Alta'], unit: 'ml', sizes: [500, 1000, 1890], basePrice: 690, tax: 1, allergens: 'milk', ingredientsEs: 'Leche de vaca semidescremada, vitaminas A y D.', ingredientsEn: 'Semi-skimmed cow milk, vitamins A and D.', shelfLife: 12 },
  { category: 'dairy', es: 'Yogur griego', en: 'Greek yogurt', brands: ['Lácteos del Valle', 'Montecielo'], unit: 'g', sizes: [150, 500], flavors: [['natural', 'plain'], ['fresa', 'strawberry'], ['mora', 'blackberry']], basePrice: 850, tax: 1, allergens: 'milk', ingredientsEs: 'Leche, cultivos lácticos, fruta (según sabor).', ingredientsEn: 'Milk, live cultures, fruit (by flavor).', shelfLife: 25 },
  { category: 'bakery', es: 'Pan cuadrado integral', en: 'Whole wheat sandwich bread', brands: ['Horno Tico', 'La Espiga'], unit: 'g', sizes: [450, 680], basePrice: 1450, tax: 1, allergens: 'gluten, soy', ingredientsEs: 'Harina integral de trigo, agua, levadura, sal, aceite de soya.', ingredientsEn: 'Whole wheat flour, water, yeast, salt, soybean oil.', shelfLife: 9 },
  { category: 'beverages', es: 'Café molido', en: 'Ground coffee', brands: ['Altura Tarrazú', 'Cerro Verde'], unit: 'g', sizes: [250, 500, 1000], flavors: [['tueste medio', 'medium roast'], ['tueste oscuro', 'dark roast']], basePrice: 3200, tax: 1, allergens: '', ingredientsEs: '100 % café arábica costarricense.', ingredientsEn: '100% Costa Rican arabica coffee.', shelfLife: 365 },
  { category: 'beverages', es: 'Jugo de naranja', en: 'Orange juice', brands: ['Del Trópico', 'Finca Alta'], unit: 'ml', sizes: [330, 1000, 1890], basePrice: 950, tax: 13, allergens: '', ingredientsEs: 'Jugo de naranja, vitamina C.', ingredientsEn: 'Orange juice, vitamin C.', shelfLife: 60 },
  { category: 'pantry', es: 'Arroz grano entero 99 %', en: 'Long grain rice 99%', brands: ['Grano de Oro', 'El Arrozal'], unit: 'kg', sizes: [1, 2, 5], basePrice: 1150, tax: 1, allergens: '', ingredientsEs: 'Arroz pulido.', ingredientsEn: 'Polished rice.', shelfLife: 540 },
  { category: 'pantry', es: 'Frijoles negros', en: 'Black beans', brands: ['Grano de Oro', 'Doña Clara'], unit: 'g', sizes: [400, 800], basePrice: 980, tax: 1, allergens: '', ingredientsEs: 'Frijoles negros, agua, sal.', ingredientsEn: 'Black beans, water, salt.', shelfLife: 720 },
  { category: 'snacks', es: 'Plátano tostado', en: 'Plantain chips', brands: ['Crujitico', 'Del Trópico'], unit: 'g', sizes: [45, 150], flavors: [['sal', 'salted'], ['picante', 'spicy'], ['limón', 'lime']], basePrice: 650, tax: 13, allergens: '', ingredientsEs: 'Plátano verde, aceite vegetal, sal.', ingredientsEn: 'Green plantain, vegetable oil, salt.', shelfLife: 120 },
  { category: 'frozen', es: 'Vegetales mixtos congelados', en: 'Frozen mixed vegetables', brands: ['Campo Frío'], unit: 'g', sizes: [500, 1000], basePrice: 1890, tax: 1, allergens: '', ingredientsEs: 'Zanahoria, vainica, maíz dulce, guisantes.', ingredientsEn: 'Carrot, green beans, sweet corn, peas.', shelfLife: 365 },
  { category: 'household', es: 'Detergente líquido', en: 'Liquid laundry detergent', brands: ['Brillex', 'Casa Limpia'], unit: 'l', sizes: [1, 3], flavors: [['lavanda', 'lavender'], ['original', 'original']], basePrice: 3990, tax: 13, allergens: '', ingredientsEs: 'Tensioactivos, enzimas, fragancia.', ingredientsEn: 'Surfactants, enzymes, fragrance.', shelfLife: 900 },
  { category: 'personal_care', es: 'Champú hidratante', en: 'Moisturizing shampoo', brands: ['Natura Viva', 'Brillex'], unit: 'ml', sizes: [400, 750], basePrice: 2790, tax: 13, allergens: '', ingredientsEs: 'Agua, lauril sulfato, aloe vera, fragancia.', ingredientsEn: 'Water, lauryl sulfate, aloe vera, fragrance.', shelfLife: 900 },
  { category: 'produce', es: 'Banano orgánico', en: 'Organic banana', brands: ['Finca Alta'], unit: 'kg', sizes: [1], basePrice: 790, tax: 1, allergens: '', ingredientsEs: 'Banano orgánico costarricense.', ingredientsEn: 'Costa Rican organic banana.', shelfLife: 7 },
]

const STATES: WorkflowState[] = ['draft', 'enrichment', 'enrichment', 'review', 'approved', 'published', 'published', 'published']

export function seedCatalog(store: CatalogStore, opts: { families?: number; seed?: number } = {}): { parents: number; variants: number } {
  const rand = rng(opts.seed ?? 2026)
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T
  const target = opts.families ?? 120
  let parents = 0
  let variants = 0
  let gtinSeq = 0

  for (let i = 0; i < target; i++) {
    const fam = FAMILIES[i % FAMILIES.length] as Family
    const brand = pick(fam.brands)
    const famNo = String(i + 1).padStart(4, '0')
    const complete = rand() > 0.25 // ~25 % of families have content gaps
    const translated = rand() > 0.2

    const heroAsset = store.addAsset({ url: `/media/${fam.category}-${famNo}-a.svg`, kind: 'image', altText: { 'es-CR': `${fam.es} ${brand}`, 'en-US': `${fam.en} ${brand}` }, width: 1200, height: 1200, source: 'seed' })
    const galleryAsset = store.addAsset({ url: `/media/${fam.category}-${famNo}-b.svg`, kind: 'image', altText: { 'es-CR': `${fam.es} vista lateral` }, width: 1200, height: 1200, source: 'seed' })

    const parentValues: Record<string, PropertyValue> = {
      name: translated ? { 'es-CR': fam.es, 'en-US': fam.en } : { 'es-CR': fam.es },
      brand,
      category: fam.category,
      unit_of_measure: fam.unit,
      tax_rate: fam.tax,
      description: translated
        ? { 'es-CR': `${fam.es} ${brand}, calidad de supermercado tico.`, 'en-US': `${fam.en} by ${brand}, Costa Rican supermarket quality.` }
        : { 'es-CR': `${fam.es} ${brand}, calidad de supermercado tico.` },
      country_of_origin: 'Costa Rica',
      expiry_days: fam.shelfLife,
    }
    if (complete) {
      parentValues.bullet_features = translated ? { 'es-CR': 'Producto nacional · Empaque reciclable', 'en-US': 'Made in Costa Rica · Recyclable pack' } : { 'es-CR': 'Producto nacional · Empaque reciclable' }
      parentValues.ingredients = translated ? { 'es-CR': fam.ingredientsEs, 'en-US': fam.ingredientsEn } : { 'es-CR': fam.ingredientsEs }
      parentValues.allergens = fam.allergens || 'none'
    }
    const parent = store.create({ sku: `FAM-${fam.category.slice(0, 3).toUpperCase()}-${famNo}`, values: parentValues, state: 'enrichment' }, 'seed')
    parents++

    const axes = fam.flavors ? fam.sizes.flatMap((s) => fam.flavors?.map((f) => ({ size: s, flavor: f })) ?? []) : fam.sizes.map((s) => ({ size: s, flavor: undefined }))
    for (const { size, flavor } of axes) {
      gtinSeq++
      const gtin = makeGtin13(`744${String(100000000 + gtinSeq).slice(-9)}`)
      const sizeFactor = fam.unit === 'units' ? 1 : size / (fam.sizes[0] ?? 1)
      const price = Math.round((fam.basePrice * (0.65 + 0.35 * sizeFactor) * (0.9 + rand() * 0.2)) / 5) * 5
      const values: Record<string, PropertyValue> = {
        gtin,
        erp_material: `MAT-${String(400000 + gtinSeq)}`,
        net_content: size,
        price,
        stock: Math.floor(rand() * 120),
        on_promotion: rand() > 0.85,
      }
      if (flavor) values.flavor = translated ? { 'es-CR': flavor[0], 'en-US': flavor[1] } : { 'es-CR': flavor[0] }
      if (complete || rand() > 0.5) values.main_image = heroAsset.id
      if (complete) values.gallery = [galleryAsset.id]
      const state = complete ? pick(STATES) : pick<WorkflowState>(['draft', 'enrichment'])
      store.create(
        {
          sku: `${brand.slice(0, 3).toUpperCase().replace(/[^A-Z]/g, 'X')}-${famNo}-${size}${fam.unit}${flavor ? `-${flavor[1].slice(0, 3).toUpperCase()}` : ''}`,
          parentId: parent.id,
          values,
          state,
        },
        'seed',
      )
      variants++
    }
  }
  return { parents, variants }
}
