import { z } from 'zod'

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  /** Extra API keys: "name|key|scope1+scope2|role1+role2;..." (production secrets). */
  API_KEYS: z.string().optional(),
  /** Allow the public demo keys (on in the hosted sandbox, off for real deployments). */
  DEMO_KEYS: z.enum(['on', 'off']).default('on'),
  /** Secret the DAM uses to sign incoming asset webhooks. */
  DAM_WEBHOOK_SECRET: z.string().min(16).default('dev-dam-secret-change-me'),
  SEED_FAMILIES: z.coerce.number().int().min(0).max(5_000).default(120),
  AI_PROVIDER: z.enum(['template', 'claude', 'gemini']).default('template'),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(300),
})

export type Config = z.infer<typeof Env>

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env)
  if (!parsed.success) throw new Error(`invalid configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`)
  if (parsed.data.NODE_ENV === 'production' && parsed.data.DAM_WEBHOOK_SECRET === 'dev-dam-secret-change-me' && parsed.data.DEMO_KEYS === 'off') {
    throw new Error('DAM_WEBHOOK_SECRET must be set in production')
  }
  return parsed.data
}
