// RFC 9457 "problem details" for every error response.
import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

export function problem(c: Context, status: ContentfulStatusCode, title: string, detail?: string, extra?: Record<string, unknown>) {
  return c.newResponse(
    JSON.stringify({ type: `https://httpstatuses.io/${status}`, title, status, ...(detail ? { detail } : {}), ...(extra ?? {}), instance: c.req.path }),
    status,
    { 'content-type': 'application/problem+json' },
  )
}
