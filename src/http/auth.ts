// API keys with scopes and workflow roles.
//
// Keys are compared by SHA-256 hash in constant time; only hashes live in memory.
// The public demo ships a "sandbox" key so visitors can try writes safely (every
// serverless instance has its own throwaway catalog).

import { createHash, timingSafeEqual } from 'node:crypto'
import type { Role } from '../domain/workflow.js'

export type Scope = 'catalog:read' | 'catalog:write' | 'workflow:transition' | 'integrations:write' | 'webhooks:manage' | 'ai:enrich'

export interface Principal {
  name: string
  scopes: readonly Scope[]
  roles: readonly Role[]
}

interface KeyRecord extends Principal {
  hash: Buffer
}

const sha = (s: string) => createHash('sha256').update(s).digest()

export class KeyRing {
  private readonly keys: KeyRecord[] = []

  add(rawKey: string, principal: Principal): void {
    this.keys.push({ ...principal, hash: sha(rawKey) })
  }

  authenticate(rawKey: string | undefined | null): Principal | undefined {
    if (!rawKey) return undefined
    const h = sha(rawKey)
    let found: KeyRecord | undefined
    for (const k of this.keys) if (timingSafeEqual(k.hash, h)) found = k // no early exit
    return found ? { name: found.name, scopes: found.scopes, roles: found.roles } : undefined
  }
}

export const ALL_SCOPES: readonly Scope[] = ['catalog:read', 'catalog:write', 'workflow:transition', 'integrations:write', 'webhooks:manage', 'ai:enrich']

/** Demo identities: one key per role so the four-eyes rule can be shown end to end. */
export const DEMO_KEYS: readonly { key: string; principal: Principal }[] = [
  { key: 'demo-editor', principal: { name: 'ana.editor', scopes: ['catalog:read', 'catalog:write', 'workflow:transition', 'ai:enrich'], roles: ['editor'] } },
  { key: 'demo-reviewer', principal: { name: 'luis.reviewer', scopes: ['catalog:read', 'workflow:transition', 'ai:enrich'], roles: ['reviewer'] } },
  { key: 'demo-publisher', principal: { name: 'sofia.publisher', scopes: ['catalog:read', 'workflow:transition'], roles: ['publisher'] } },
  { key: 'demo-integration', principal: { name: 'erp-integration', scopes: ['catalog:read', 'integrations:write', 'webhooks:manage'], roles: [] } },
  { key: 'demo-readonly', principal: { name: 'public-reader', scopes: ['catalog:read'], roles: [] } },
]
