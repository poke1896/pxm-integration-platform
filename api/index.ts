// Vercel entry point (Node.js runtime). Each serverless instance holds its own
// seeded sandbox catalog in memory, so the public demo is safe to play with.
import { handle } from 'hono/vercel'
import { loadConfig } from '../src/config.js'
import { buildDeps, createApp } from '../src/gateway.js'
import { assets } from '../src/web/assets.generated.js'

const handler = handle(createApp(buildDeps(loadConfig()), assets))

export const GET = handler
export const POST = handler
export const PATCH = handler
export const DELETE = handler
export const OPTIONS = handler
