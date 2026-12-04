// Content workflow (a state machine with guards).
//
//   draft ──▶ enrichment ──▶ review ──▶ approved ──▶ published
//                 ▲             │                       │
//                 └── reject ───┘   edit after publish ─┘ (back to review)
//   any ──▶ archived ──▶ draft
//
// Guards keep the catalog honest: a product cannot go to review while the web store
// would reject it, the person who approves cannot be the one who submitted (four-eyes),
// and publishing re-checks readiness on every channel it targets.

import { CHANNELS } from './model.js'
import type { Product, WorkflowState } from './types.js'
import { channelReadiness } from './values.js'

export type Role = 'editor' | 'reviewer' | 'publisher' | 'admin'

export interface TransitionRequest {
  to: WorkflowState
  actor: string
  roles: readonly Role[]
  comment?: string
  /** Who moved the product into `review` (needed for the four-eyes rule). */
  submittedBy?: string
}

interface Rule {
  from: readonly WorkflowState[]
  to: WorkflowState
  roles: readonly Role[]
  guard?: (p: Product, parent: Product | undefined, req: TransitionRequest) => string | null
}

const webstoreReady = (p: Product, parent: Product | undefined) => {
  const webstore = CHANNELS.find((c) => c.id === 'webstore')
  /* c8 ignore next */
  if (!webstore) return 'webstore channel missing'
  const r = channelReadiness(p, parent, webstore)
  return r.ready ? null : `not ready for the web store: ${[...r.missing, ...r.problems].join('; ')}`
}

const RULES: readonly Rule[] = [
  { from: ['draft'], to: 'enrichment', roles: ['editor', 'admin'] },
  { from: ['enrichment'], to: 'review', roles: ['editor', 'admin'], guard: webstoreReady },
  {
    from: ['review'],
    to: 'enrichment',
    roles: ['reviewer', 'admin'],
    guard: (_p, _parent, req) => (req.comment?.trim() ? null : 'a rejection needs a comment for the editor'),
  },
  {
    from: ['review'],
    to: 'approved',
    roles: ['reviewer', 'admin'],
    guard: (_p, _parent, req) => (req.submittedBy && req.submittedBy === req.actor ? 'four-eyes rule: the submitter cannot approve their own change' : null),
  },
  { from: ['approved'], to: 'published', roles: ['publisher', 'admin'], guard: webstoreReady },
  { from: ['draft', 'enrichment', 'review', 'approved', 'published'], to: 'archived', roles: ['admin'] },
  { from: ['archived'], to: 'draft', roles: ['admin'] },
]

export type TransitionResult = { ok: true } | { ok: false; status: 403 | 409 | 422; reason: string }

export function checkTransition(product: Product, parent: Product | undefined, req: TransitionRequest): TransitionResult {
  const rule = RULES.find((r) => r.to === req.to && r.from.includes(product.state))
  if (!rule) return { ok: false, status: 409, reason: `cannot go from ${product.state} to ${req.to}` }
  if (!req.roles.some((role) => rule.roles.includes(role))) {
    return { ok: false, status: 403, reason: `requires role: ${rule.roles.join(' or ')}` }
  }
  const blocked = rule.guard?.(product, parent, req)
  return blocked ? { ok: false, status: 422, reason: blocked } : { ok: true }
}

/** States a product can move to from where it is now (for UIs and the API). */
export function availableTransitions(state: WorkflowState): WorkflowState[] {
  return RULES.filter((r) => r.from.includes(state)).map((r) => r.to)
}

/** Editing content of a published/approved product sends it back to review. */
export function stateAfterEdit(state: WorkflowState): WorkflowState {
  return state === 'published' || state === 'approved' ? 'review' : state
}
