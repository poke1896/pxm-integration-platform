// The supermarket data model: property definitions and syndication channels.
// In a real deployment this lives in the database and is edited by a catalog admin;
// here it is code so it is versioned, reviewed and tested like everything else.

import type { Channel, PropertyDefinition } from './types.js'

export const PROPERTIES: readonly PropertyDefinition[] = [
  // identity
  { id: 'name', label: 'Product name', type: 'text', group: 'identity', localized: true, maxLength: 120 },
  { id: 'brand', label: 'Brand', type: 'text', group: 'identity', maxLength: 60 },
  { id: 'gtin', label: 'GTIN (EAN/UPC)', type: 'gtin', group: 'identity', inheritable: false },
  { id: 'category', label: 'Category', type: 'enum', group: 'identity', options: ['dairy', 'bakery', 'beverages', 'produce', 'pantry', 'snacks', 'frozen', 'household', 'personal_care'] },
  { id: 'erp_material', label: 'ERP material number', type: 'text', group: 'identity', inheritable: false },

  // variant axes
  { id: 'net_content', label: 'Net content', type: 'number', group: 'logistics', variantAxis: true, min: 0, inheritable: false },
  { id: 'unit_of_measure', label: 'Unit of measure', type: 'enum', group: 'logistics', options: ['g', 'kg', 'ml', 'l', 'units'] },
  { id: 'flavor', label: 'Flavor', type: 'text', group: 'identity', variantAxis: true, localized: true, inheritable: false },

  // commercial
  { id: 'price', label: 'Price (CRC, before tax)', type: 'number', group: 'commercial', min: 0, unit: 'CRC', inheritable: false },
  { id: 'tax_rate', label: 'IVA %', type: 'number', group: 'commercial', min: 0, max: 100, unit: '%' },
  { id: 'stock', label: 'Stock units', type: 'number', group: 'commercial', min: 0, inheritable: false },
  { id: 'on_promotion', label: 'On promotion', type: 'boolean', group: 'commercial', inheritable: false },

  // content
  { id: 'description', label: 'Description', type: 'rich_text', group: 'content', localized: true, maxLength: 2000 },
  { id: 'bullet_features', label: 'Key features', type: 'text', group: 'content', localized: true, maxLength: 500 },
  { id: 'ingredients', label: 'Ingredients', type: 'text', group: 'compliance', localized: true, maxLength: 1500 },
  { id: 'allergens', label: 'Allergens', type: 'text', group: 'compliance', maxLength: 200 },
  { id: 'country_of_origin', label: 'Country of origin', type: 'text', group: 'compliance', maxLength: 60 },
  { id: 'expiry_days', label: 'Shelf life (days)', type: 'number', group: 'logistics', min: 0 },

  // media (asset ids, from the DAM)
  { id: 'main_image', label: 'Main image', type: 'asset', group: 'media', inheritable: false },
  { id: 'gallery', label: 'Gallery', type: 'asset', group: 'media', inheritable: false },

  // computed (formulas)
  {
    id: 'price_with_tax',
    label: 'Price with IVA',
    type: 'number',
    group: 'commercial',
    unit: 'CRC',
    formula: 'ROUND(price * (1 + tax_rate / 100), 0)',
  },
  {
    id: 'display_title',
    label: 'Display title',
    type: 'text',
    group: 'content',
    formula: 'TRIM(JOIN(" ", brand, name, flavor, CONCAT(net_content, unit_of_measure)))',
  },
  {
    id: 'availability',
    label: 'Availability',
    type: 'text',
    group: 'commercial',
    formula: 'IF(stock > 20, "in_stock", IF(stock > 0, "low_stock", "out_of_stock"))',
  },
  {
    id: 'unit_price',
    label: 'Price per 100 g/ml',
    type: 'number',
    group: 'commercial',
    formula: 'IF(OR(unit_of_measure = "g", unit_of_measure = "ml"), ROUND(price_with_tax / net_content * 100, 0), IF(OR(unit_of_measure = "kg", unit_of_measure = "l"), ROUND(price_with_tax / (net_content * 10), 0), NULL))',
  },
]

export const PROPERTY_BY_ID: ReadonlyMap<string, PropertyDefinition> = new Map(PROPERTIES.map((p) => [p.id, p]))

export const CHANNELS: readonly Channel[] = [
  {
    id: 'webstore',
    name: 'Supermarket web store',
    required: ['name', 'brand', 'gtin', 'category', 'price', 'tax_rate', 'description', 'main_image', 'net_content', 'unit_of_measure'],
    locales: ['es-CR'],
    minImages: 1,
    mapping: {
      sku: 'sku',
      title: 'display_title',
      brand: 'brand',
      gtin: 'gtin',
      category: 'category',
      price: 'price_with_tax',
      unit_price: 'unit_price',
      availability: 'availability',
      description: 'description',
      image: 'main_image',
    },
  },
  {
    id: 'marketplace',
    name: 'Global marketplace (Amazon-style listing)',
    required: ['name', 'brand', 'gtin', 'category', 'price', 'description', 'bullet_features', 'ingredients', 'allergens', 'country_of_origin', 'main_image', 'gallery'],
    locales: ['en-US', 'es-CR'],
    minImages: 2,
    maxTitleLength: 80,
    mapping: {
      seller_sku: 'sku',
      item_name: 'display_title',
      brand_name: 'brand',
      external_product_id: 'gtin',
      product_type: 'category',
      standard_price: 'price_with_tax',
      bullet_point: 'bullet_features',
      product_description: 'description',
      ingredients: 'ingredients',
      allergen_information: 'allergens',
      country_of_origin: 'country_of_origin',
      main_image_url: 'main_image',
    },
  },
]

export const CHANNEL_BY_ID: ReadonlyMap<string, Channel> = new Map(CHANNELS.map((c) => [c.id, c]))
