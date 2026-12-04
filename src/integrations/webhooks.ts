// Outgoing webhooks: subscriptions, signed deliveries, retries and a dead-letter queue.
//
// Delivery is at-least-once. Every event has a stable id (sent as X-PXM-Event-Id) so
// receivers can de-duplicate. Failed deliveries are retried with exponential backoff
// plus jitter; after MAX_ATTEMPTS they move to the dead-letter queue, where an
// operator can inspect and replay them. 4xx responses other than 408/429 are not
// retried: the receiver rejected the payload and retrying will not change that.

import { randomUUID } from 'node:crypto'
import { EVENT_ID_HEADER, SIGNATURE_HEADER, sign } from './signing.js'

export const WEBHOOK_EVENTS = ['product.created', 'product.updated', 'product.state_changed', 'product.published', 'product.deleted', 'asset.created', 'import.completed'] as const
export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number]

export interface Subscription {
  id: string
  url: string
  events: readonly WebhookEventType[]
  secret: string
  active: boolean
  createdAt: string
}

export interface Delivery {
  id: string
  eventId: string
  event: WebhookEventType
  subscriptionId: string
  url: string
  body: string
  attempts: number
  status: 'pending' | 'succeeded' | 'dead'
  nextAttemptAt: number
  lastStatus?: number
  lastError?: string
  history: { at: number; status?: number; error?: string; ms: number }[]
}

export const MAX_ATTEMPTS = 6
const BASE_DELAY_MS = 2_000
const MAX_DELAY_MS = 5 * 60_000
const TIMEOUT_MS = 5_000

export type Fetcher = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number }>

export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const exp = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (attempt - 1))
  // "Full jitter": spreads retries so many failing deliveries do not hit the receiver at once.
  return Math.round(exp / 2 + random() * (exp / 2))
}

const retryable = (status: number) => status >= 500 || status === 408 || status === 429

export class WebhookDispatcher {
  private readonly subs = new Map<string, Subscription>()
  private readonly deliveries = new Map<string, Delivery>()

  constructor(
    private readonly fetcher: Fetcher,
    private readonly nowMs: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {}

  subscribe(input: { url: string; events: readonly WebhookEventType[]; secret?: string }): Subscription {
    const url = new URL(input.url)
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname) && !url.pathname.startsWith('/sandbox/')) {
      throw new Error('webhook URLs must use https')
    }
    const sub: Subscription = {
      id: `whs_${randomUUID().slice(0, 12)}`,
      url: url.toString(),
      events: [...input.events],
      secret: input.secret ?? `whsec_${randomUUID().replaceAll('-', '')}`,
      active: true,
      createdAt: new Date(this.nowMs()).toISOString(),
    }
    this.subs.set(sub.id, sub)
    return sub
  }

  unsubscribe(id: string): boolean {
    return this.subs.delete(id)
  }

  subscriptions(): Subscription[] {
    return [...this.subs.values()]
  }

  /** Queues one delivery per matching subscription. Returns the event id. */
  publish(event: WebhookEventType, data: unknown): string {
    const eventId = `evt_${randomUUID()}`
    const body = JSON.stringify({ id: eventId, type: event, createdAt: new Date(this.nowMs()).toISOString(), data })
    for (const sub of this.subs.values()) {
      if (!sub.active || !sub.events.includes(event)) continue
      const d: Delivery = {
        id: `whd_${randomUUID().slice(0, 12)}`,
        eventId,
        event,
        subscriptionId: sub.id,
        url: sub.url,
        body,
        attempts: 0,
        status: 'pending',
        nextAttemptAt: this.nowMs(),
        history: [],
      }
      this.deliveries.set(d.id, d)
    }
    this.trim()
    return eventId
  }

  /** Sends every delivery that is due. Call from a timer, a queue worker or a cron. */
  async drain(): Promise<{ sent: number; failed: number; dead: number }> {
    const due = [...this.deliveries.values()].filter((d) => d.status === 'pending' && d.nextAttemptAt <= this.nowMs())
    let sent = 0
    let failed = 0
    let dead = 0
    await Promise.all(
      due.map(async (d) => {
        const ok = await this.attempt(d)
        if (ok) sent++
        else if (d.status === 'dead') dead++
        else failed++
      }),
    )
    return { sent, failed, dead }
  }

  private async attempt(d: Delivery): Promise<boolean> {
    const sub = this.subs.get(d.subscriptionId)
    if (!sub) {
      d.status = 'dead'
      d.lastError = 'subscription removed'
      return false
    }
    d.attempts++
    const started = this.nowMs()
    const t = Math.floor(started / 1000)
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
    let status: number | undefined
    let error: string | undefined
    try {
      const res = await this.fetcher(d.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'pxm-integration-platform/0.1 (+webhooks)',
          [SIGNATURE_HEADER]: sign(sub.secret, d.body, t),
          [EVENT_ID_HEADER]: d.eventId,
          'x-pxm-delivery-attempt': String(d.attempts),
        },
        body: d.body,
        signal: ctrl.signal,
      })
      status = res.status
    } catch (err) {
      error = ctrl.signal.aborted ? 'timeout' : (err as Error).message
    } finally {
      clearTimeout(timer)
    }
    d.history.push({ at: started, ...(status !== undefined ? { status } : {}), ...(error ? { error } : {}), ms: this.nowMs() - started })
    if (status !== undefined) d.lastStatus = status
    if (error) d.lastError = error

    if (status !== undefined && status >= 200 && status < 300) {
      d.status = 'succeeded'
      return true
    }
    const canRetry = status === undefined || retryable(status)
    if (!canRetry || d.attempts >= MAX_ATTEMPTS) {
      d.status = 'dead'
      return false
    }
    d.nextAttemptAt = this.nowMs() + backoffMs(d.attempts, this.random)
    return false
  }

  list(filter?: { status?: Delivery['status'] }): Delivery[] {
    const last = (d: Delivery) => d.history.at(-1)?.at ?? d.nextAttemptAt
    return [...this.deliveries.values()].filter((d) => !filter?.status || d.status === filter.status).sort((a, b) => last(b) - last(a))
  }

  get(id: string): Delivery | undefined {
    return this.deliveries.get(id)
  }

  /** Moves a dead delivery back to the queue (keeps the same event id). */
  replay(id: string): Delivery {
    const d = this.deliveries.get(id)
    if (!d) throw new Error(`delivery ${id} not found`)
    if (d.status !== 'dead') throw new Error('only dead deliveries can be replayed')
    d.status = 'pending'
    d.attempts = 0
    d.nextAttemptAt = this.nowMs()
    return d
  }

  private trim() {
    if (this.deliveries.size <= 2_000) return
    for (const [id, d] of this.deliveries) {
      if (d.status === 'succeeded') this.deliveries.delete(id)
      if (this.deliveries.size <= 1_500) break
    }
  }
}
