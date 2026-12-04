// Core product-information model.
//
// A catalog is described by *property definitions* (the data model). Products only
// store values keyed by property id, so new attributes can be added without code
// changes. Variants are child products that inherit every value from their parent
// unless they override it, and differ on a small set of *variant axes* (size, flavor).

export type PropertyType = 'text' | 'rich_text' | 'number' | 'boolean' | 'enum' | 'date' | 'asset' | 'gtin'

export interface PropertyDefinition {
  id: string
  label: string
  type: PropertyType
  group: 'identity' | 'commercial' | 'content' | 'logistics' | 'media' | 'compliance'
  /** Allowed values for `enum` properties. */
  options?: readonly string[]
  /** Localizable text (stored per locale: `es-CR`, `en-US`). */
  localized?: boolean
  /** Computed by a formula; never written directly. */
  formula?: string
  /** Variant axis: children must differ on these values. */
  variantAxis?: boolean
  /** Inherited by variants unless overridden (default true). */
  inheritable?: boolean
  unit?: string
  min?: number
  max?: number
  maxLength?: number
}

export type Locale = 'es-CR' | 'en-US'
export const LOCALES: readonly Locale[] = ['es-CR', 'en-US']

export type ScalarValue = string | number | boolean | null
export type LocalizedValue = Partial<Record<Locale, string>>
export type PropertyValue = ScalarValue | LocalizedValue | readonly string[]

export type WorkflowState = 'draft' | 'enrichment' | 'review' | 'approved' | 'published' | 'archived'

export interface Product {
  id: string
  sku: string
  /** Parent product id when this is a variant. */
  parentId: string | null
  values: Record<string, PropertyValue>
  state: WorkflowState
  /** Monotonic version used for optimistic concurrency (ETag / If-Match). */
  version: number
  createdAt: string
  updatedAt: string
}

export interface DigitalAsset {
  id: string
  url: string
  kind: 'image' | 'video' | 'document'
  altText: LocalizedValue
  width?: number
  height?: number
  /** Where it came from: the DAM sends assets through a signed webhook. */
  source: 'dam' | 'upload' | 'seed'
}

export interface Channel {
  id: string
  name: string
  /** Properties that must be present (and valid) before a product can be syndicated. */
  required: readonly string[]
  /** Locales the channel publishes in. */
  locales: readonly Locale[]
  /** Channel field name -> source property id (or formula). */
  mapping: Readonly<Record<string, string>>
  minImages: number
  maxTitleLength?: number
}

export interface AuditEntry {
  at: string
  productId: string
  actor: string
  action: string
  detail?: Record<string, unknown>
}
