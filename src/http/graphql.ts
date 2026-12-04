// GraphQL API over the same services as REST.
//
// Clients that build product pages want one round trip: a product, its variants,
// computed values for a locale and readiness per channel. GraphQL gives them exactly
// that shape. Queries are depth-limited and introspection-friendly; mutations reuse
// the REST validation and concurrency rules.

import { buildSchema, graphql, Kind, parse, type DocumentNode, type SelectionSetNode } from 'graphql'
import { CHANNELS, PROPERTIES } from '../domain/model.js'
import type { Locale, Product, PropertyValue } from '../domain/types.js'
import { channelReadiness, resolveProduct, validateValues } from '../domain/values.js'
import { availableTransitions } from '../domain/workflow.js'
import type { CatalogStore } from '../store/catalog-store.js'
import type { Principal } from './auth.js'

export const SDL = /* GraphQL */ `
  scalar JSON

  enum WorkflowState { draft enrichment review approved published archived }
  enum Locale { es_CR en_US }

  type Property { id: String!, label: String!, type: String!, group: String!, localized: Boolean!, formula: String, variantAxis: Boolean!, options: [String!] }
  type Readiness { channel: String!, ready: Boolean!, score: Int!, missing: [String!]!, problems: [String!]! }

  type Product {
    id: ID!
    sku: String!
    state: WorkflowState!
    version: Int!
    parentId: ID
    updatedAt: String!
    "Raw stored values (localized properties keep every locale)."
    values: JSON!
    "Flattened values for one locale, including formula results."
    resolved(locale: Locale = es_CR): JSON!
    readiness: [Readiness!]!
    variants: [Product!]!
    parent: Product
    nextStates: [WorkflowState!]!
  }

  type ProductPage { items: [Product!]!, nextCursor: String, total: Int! }

  type Query {
    product(id: ID, sku: String): Product
    products(first: Int = 20, after: String, category: String, state: WorkflowState, q: String, onlyParents: Boolean = false): ProductPage!
    properties: [Property!]!
  }

  type Mutation {
    "Partial update. Pass expectedVersion for optimistic concurrency."
    updateProduct(id: ID!, values: JSON!, expectedVersion: Int): Product!
  }
`

const schema = buildSchema(SDL)
const MAX_DEPTH = 6

function depth(sel: SelectionSetNode | undefined, d = 0): number {
  if (!sel) return d
  return Math.max(d, ...sel.selections.map((s) => (s.kind === Kind.FIELD || s.kind === Kind.INLINE_FRAGMENT ? depth(s.selectionSet, d + 1) : d + 1)))
}

const toLocale = (l: string | undefined): Locale => (l === 'en_US' ? 'en-US' : 'es-CR')

export interface GqlContext {
  store: CatalogStore
  principal: Principal | undefined
}

function productView(p: Product, ctx: GqlContext): Record<string, unknown> {
  const parent = ctx.store.parentOf(p)
  return {
    ...p,
    resolved: ({ locale }: { locale?: string }) => resolveProduct(p, parent, toLocale(locale)).values,
    readiness: () => CHANNELS.map((c) => channelReadiness(p, parent, c)),
    variants: () => ctx.store.variantsOf(p.id).map((v) => productView(v, ctx)),
    parent: () => (parent ? productView(parent, ctx) : null),
    nextStates: () => availableTransitions(p.state),
  }
}

const root = {
  product: (args: { id?: string; sku?: string }, ctx: GqlContext) => {
    const p = args.id ? ctx.store.get(args.id) : args.sku ? ctx.store.getBySku(args.sku) : undefined
    return p ? productView(p, ctx) : null
  },
  products: (args: { first?: number; after?: string; category?: string; state?: Product['state']; q?: string; onlyParents?: boolean }, ctx: GqlContext) => {
    const page = ctx.store.list({
      limit: Math.min(100, Math.max(1, args.first ?? 20)),
      cursor: args.after,
      category: args.category,
      state: args.state,
      q: args.q,
      ...(args.onlyParents ? { parentId: null } : {}),
    })
    return { ...page, items: page.items.map((p) => productView(p, ctx)) }
  },
  properties: () => PROPERTIES.map((p) => ({ ...p, localized: !!p.localized, variantAxis: !!p.variantAxis, formula: p.formula ?? null, options: p.options ?? null })),
  updateProduct: (args: { id: string; values: Record<string, PropertyValue | null>; expectedVersion?: number }, ctx: GqlContext) => {
    if (!ctx.principal?.scopes.includes('catalog:write')) throw new Error('forbidden: requires catalog:write')
    const issues = validateValues(args.values)
    if (issues.length) throw new Error(`validation failed: ${issues.map((i) => `${i.property}: ${i.message}`).join('; ')}`)
    if (!ctx.store.get(args.id)) throw new Error('product not found')
    return productView(ctx.store.update(args.id, args.values, ctx.principal.name, args.expectedVersion), ctx)
  },
}

export async function executeGraphql(body: { query?: unknown; variables?: unknown; operationName?: unknown }, ctx: GqlContext) {
  if (typeof body.query !== 'string' || body.query.length > 10_000) return { status: 400, result: { errors: [{ message: 'query must be a string under 10 kB' }] } }
  let doc: DocumentNode
  try {
    doc = parse(body.query)
  } catch (err) {
    return { status: 400, result: { errors: [{ message: (err as Error).message }] } }
  }
  for (const def of doc.definitions) {
    if (def.kind === Kind.OPERATION_DEFINITION && depth(def.selectionSet) > MAX_DEPTH) {
      return { status: 400, result: { errors: [{ message: `query deeper than ${MAX_DEPTH} levels` }] } }
    }
  }
  const result = await graphql({
    schema,
    source: body.query,
    rootValue: root,
    contextValue: ctx,
    variableValues: (body.variables as Record<string, unknown> | undefined) ?? undefined,
    operationName: typeof body.operationName === 'string' ? body.operationName : undefined,
  })
  return { status: 200, result }
}
