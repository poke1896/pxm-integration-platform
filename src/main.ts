import { serve } from '@hono/node-server'
import { loadConfig } from './config.js'
import { buildDeps, createApp } from './gateway.js'
import { assets } from './web/assets.generated.js'

const config = loadConfig()
const deps = buildDeps(config)
const app = createApp(deps, assets)

// Long-running server: a background loop retries webhooks on their backoff schedule.
const timer = setInterval(() => void deps.webhooks.drain(), 2_000)

const server = serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  console.log(JSON.stringify({ level: 'info', msg: 'listening', port: info.port, products: deps.store.count() }))
})

const shutdown = () => {
  clearInterval(timer)
  server.close(() => process.exit(0))
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
