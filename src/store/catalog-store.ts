// In-memory catalog store.
//
// Behind a small interface so it can be swapped for Postgres/Supabase. It already
// behaves like a real repository: every write bumps a version (used for ETag /
// If-Match), writes are audited, and domain events are emitted for webhooks.

import { randomUUID } from 'node:crypto'
import type { AuditEntry, DigitalAsset, Product, PropertyValue, WorkflowState } from '../domain/types.js'
import { stateAfterEdit } from '../domain/workflow.js'

export type CatalogEvent =
  | { type: 'product.created'; product: Product }
  | { type: 'product.updated'; product: Product; changed: string[] }
  | { type: 'product.state_changed'; product: Product; from: WorkflowState; to: WorkflowState; actor: string }
  | { type: 'product.deleted'; productId: string }
  | { type: 'asset.created'; asset: DigitalAsset }

export class ConflictError extends Error {
  constructor(
    message: string,
    readonly currentVersion: number,
  ) {
    super(message)
    this.name = 'ConflictError'
  }
}

export interface ListQuery {
  limit: number
  cursor?: string | undefined
  category?: string | undefined
  state?: WorkflowState | undefined
  q?: string | undefined
  parentId?: string | null | undefined
  updatedSince?: string | undefined
}

export interface Page<T> {
  items: T[]
  nextCursor: string | null
  total: number
}

const now = () => new Date().toISOString()
const clone = <T>(v: T): T => structuredClone(v)

/** Opaque pagination cursor: base64url of the last id seen (ids are sortable). */
export const encodeCursor = (id: string) => Buffer.from(id).toString('base64url')
export const decodeCursor = (c: string) => Buffer.from(c, 'base64url').toString('utf8')

export class CatalogStore {
  private readonly products = new Map<string, Product>()
  private readonly bySku = new Map<string, string>()
  private readonly byErp = new Map<string, string>()
  private readonly assets = new Map<string, DigitalAsset>()
  private readonly audit: AuditEntry[] = []
  private readonly listeners: ((e: CatalogEvent) => void)[] = []
  private seq = 0

  constructor(private readonly clock: () => string = now) {}

  onEvent(fn: (e: CatalogEvent) => void): void {
    this.listeners.push(fn)
  }

  private emit(e: CatalogEvent) {
    for (const fn of this.listeners) fn(e)
  }

  private log(productId: string, actor: string, action: string, detail?: Record<string, unknown>) {
    this.audit.push({ at: this.clock(), productId, actor, action, ...(detail ? { detail } : {}) })
    if (this.audit.length > 5_000) this.audit.splice(0, this.audit.length - 5_000)
  }

  /** Sortable ids so cursor pagination is stable while new products arrive. */
  private nextId(): string {
    this.seq++
    return `prd_${String(this.seq).padStart(8, '0')}`
  }

  get(id: string): Product | undefined {
    const p = this.products.get(id)
    return p ? clone(p) : undefined
  }

  getBySku(sku: string): Product | undefined {
    const id = this.bySku.get(sku.toUpperCase())
    return id ? this.get(id) : undefined
  }

  getByErpMaterial(material: string): Product | undefined {
    const id = this.byErp.get(material)
    return id ? this.get(id) : undefined
  }

  parentOf(p: Product): Product | undefined {
    return p.parentId ? this.get(p.parentId) : undefined
  }

  variantsOf(id: string): Product[] {
    return [...this.products.values()].filter((p) => p.parentId === id).map(clone)
  }

  count(): number {
    return this.products.size
  }

  list(q: ListQuery): Page<Product> {
    const needle = q.q?.toLowerCase()
    // Variants inherit category, name and brand from their family, so filters must too.
    const inherited = (p: Product, key: string) => p.values[key] ?? (p.parentId ? this.products.get(p.parentId)?.values[key] : undefined)
    const all = [...this.products.values()].filter((p) => {
      if (q.category && inherited(p, 'category') !== q.category) return false
      if (q.state && p.state !== q.state) return false
      if (q.parentId !== undefined && p.parentId !== q.parentId) return false
      if (q.updatedSince && p.updatedAt < q.updatedSince) return false
      if (needle) {
        const hay = `${p.sku} ${JSON.stringify(inherited(p, 'name') ?? '')} ${JSON.stringify(inherited(p, 'flavor') ?? '')} ${String(inherited(p, 'brand') ?? '')}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })
    all.sort((a, b) => (a.id < b.id ? -1 : 1))
    const after = q.cursor ? decodeCursor(q.cursor) : undefined
    const start = after ? all.findIndex((p) => p.id > after) : 0
    const slice = start < 0 ? [] : all.slice(start, start + q.limit)
    const last = slice.at(-1)
    const hasMore = start >= 0 && start + q.limit < all.length
    return { items: slice.map(clone), nextCursor: hasMore && last ? encodeCursor(last.id) : null, total: all.length }
  }

  create(input: { sku: string; parentId?: string | null; values: Record<string, PropertyValue>; state?: WorkflowState }, actor: string): Product {
    const sku = input.sku.toUpperCase()
    if (this.bySku.has(sku)) throw new ConflictError(`SKU ${sku} already exists`, this.get(this.bySku.get(sku) ?? '')?.version ?? 0)
    if (input.parentId && !this.products.has(input.parentId)) throw new Error(`parent ${input.parentId} not found`)
    const ts = this.clock()
    const product: Product = {
      id: this.nextId(),
      sku,
      parentId: input.parentId ?? null,
      values: clone(input.values),
      state: input.state ?? 'draft',
      version: 1,
      createdAt: ts,
      updatedAt: ts,
    }
    this.products.set(product.id, product)
    this.bySku.set(sku, product.id)
    const erp = product.values.erp_material
    if (typeof erp === 'string') this.byErp.set(erp, product.id)
    this.log(product.id, actor, 'created')
    this.emit({ type: 'product.created', product: clone(product) })
    return clone(product)
  }

  /**
   * Partial update (merge) of values. `expectedVersion` implements optimistic
   * concurrency: if someone else saved first, the caller gets a 412 instead of
   * silently overwriting their change.
   */
  update(id: string, patch: Record<string, PropertyValue | null>, actor: string, expectedVersion?: number): Product {
    const current = this.products.get(id)
    if (!current) throw new Error(`product ${id} not found`)
    if (expectedVersion !== undefined && expectedVersion !== current.version) {
      throw new ConflictError(`version mismatch: expected ${expectedVersion}, current is ${current.version}`, current.version)
    }
    const changed: string[] = []
    for (const [key, value] of Object.entries(patch)) {
      const before = current.values[key]
      let next: PropertyValue | null = value
      // Localized values merge per locale: {"en-US": "..."} keeps the es-CR text.
      if (value && typeof value === 'object' && !Array.isArray(value) && before && typeof before === 'object' && !Array.isArray(before)) {
        next = { ...before, ...value }
      }
      if (JSON.stringify(before) === JSON.stringify(next)) continue
      changed.push(key)
      if (next === null) Reflect.deleteProperty(current.values, key)
      else current.values[key] = next
    }
    if (changed.length === 0) return clone(current)
    if (changed.includes('erp_material') && typeof current.values.erp_material === 'string') this.byErp.set(current.values.erp_material, id)
    current.version++
    current.updatedAt = this.clock()
    const before = current.state
    current.state = stateAfterEdit(current.state)
    this.log(id, actor, 'updated', { changed })
    this.emit({ type: 'product.updated', product: clone(current), changed })
    if (before !== current.state) {
      this.log(id, 'system', 'state_changed', { from: before, to: current.state, reason: 'content edited after approval' })
      this.emit({ type: 'product.state_changed', product: clone(current), from: before, to: current.state, actor: 'system' })
    }
    return clone(current)
  }

  setState(id: string, to: WorkflowState, actor: string, comment?: string): Product {
    const current = this.products.get(id)
    if (!current) throw new Error(`product ${id} not found`)
    const from = current.state
    current.state = to
    current.version++
    current.updatedAt = this.clock()
    this.log(id, actor, 'state_changed', { from, to, ...(comment ? { comment } : {}) })
    this.emit({ type: 'product.state_changed', product: clone(current), from, to, actor })
    return clone(current)
  }

  delete(id: string, actor: string): boolean {
    const p = this.products.get(id)
    if (!p) return false
    if (this.variantsOf(id).length > 0) throw new ConflictError('delete the variants first', p.version)
    this.products.delete(id)
    this.bySku.delete(p.sku)
    if (typeof p.values.erp_material === 'string') this.byErp.delete(p.values.erp_material)
    this.log(id, actor, 'deleted')
    this.emit({ type: 'product.deleted', productId: id })
    return true
  }

  /** Who last moved this product into review (for the four-eyes rule). */
  submittedBy(id: string): string | undefined {
    for (let i = this.audit.length - 1; i >= 0; i--) {
      const e = this.audit[i]
      if (e?.productId === id && e.action === 'state_changed' && e.detail?.to === 'review') return e.actor
    }
    return undefined
  }

  history(id: string): AuditEntry[] {
    return this.audit.filter((e) => e.productId === id).map(clone)
  }

  addAsset(input: Omit<DigitalAsset, 'id'> & { id?: string }): DigitalAsset {
    const asset: DigitalAsset = { ...input, id: input.id ?? `ast_${randomUUID().slice(0, 12)}` }
    this.assets.set(asset.id, asset)
    this.emit({ type: 'asset.created', asset: clone(asset) })
    return clone(asset)
  }

  getAsset(id: string): DigitalAsset | undefined {
    const a = this.assets.get(id)
    return a ? clone(a) : undefined
  }

  listAssets(): DigitalAsset[] {
    return [...this.assets.values()].map(clone)
  }
}
