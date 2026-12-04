// HMAC-SHA256 webhook signatures (same scheme for outgoing and incoming webhooks).
//
//   X-PXM-Signature: t=<unix seconds>,v1=<hex hmac>
//   signed payload  = `${t}.${rawBody}`
//
// The timestamp is part of what is signed, so an attacker cannot reuse an old body
// with a new time; receivers reject signatures older than the tolerance window, and
// event ids are remembered to stop replays inside that window.

import { createHmac, timingSafeEqual } from 'node:crypto'

export const SIGNATURE_HEADER = 'x-pxm-signature'
export const EVENT_ID_HEADER = 'x-pxm-event-id'
export const DEFAULT_TOLERANCE_S = 300

export function sign(secret: string, rawBody: string, unixSeconds: number): string {
  const mac = createHmac('sha256', secret).update(`${unixSeconds}.${rawBody}`).digest('hex')
  return `t=${unixSeconds},v1=${mac}`
}

export type VerifyResult = { ok: true; timestamp: number } | { ok: false; reason: string }

export function verify(secret: string, rawBody: string, header: string | undefined | null, nowSeconds: number, toleranceS = DEFAULT_TOLERANCE_S): VerifyResult {
  if (!header) return { ok: false, reason: 'missing signature header' }
  const parts = Object.fromEntries(
    header.split(',').map((kv) => {
      const i = kv.indexOf('=')
      return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()]
    }),
  )
  const t = Number(parts.t)
  const v1 = parts.v1
  if (!Number.isInteger(t) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return { ok: false, reason: 'malformed signature header' }
  if (Math.abs(nowSeconds - t) > toleranceS) return { ok: false, reason: 'signature timestamp outside tolerance (possible replay)' }
  const expected = Buffer.from(createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex'), 'hex')
  const given = Buffer.from(v1, 'hex')
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: 'signature mismatch' }
  return { ok: true, timestamp: t }
}

/** Remembers event ids for the tolerance window so the same delivery is processed once. */
export class ReplayGuard {
  private readonly seen = new Map<string, number>()

  constructor(private readonly windowS = DEFAULT_TOLERANCE_S * 2) {}

  /** Returns true the first time an id is seen, false for duplicates. */
  firstTime(id: string, nowSeconds: number): boolean {
    for (const [key, at] of this.seen) if (nowSeconds - at > this.windowS) this.seen.delete(key)
    if (this.seen.has(id)) return false
    this.seen.set(id, nowSeconds)
    return true
  }
}
