// MCP server over stdio.
//
//   npm run mcp                                   -> in-process demo catalog (editor key)
//   PXM_API_URL=https://... PXM_API_KEY=... npm run mcp   -> a real deployment
//
// Claude Desktop / Claude Code config:
//   { "command": "npx", "args": ["tsx", "src/mcp/stdio.ts"], "cwd": "<repo>" }

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { loadConfig } from '../config.js'
import { buildDeps, createApp } from '../gateway.js'
import { remoteCaller, TOOLS, type ApiCaller } from './tools.js'

function caller(): ApiCaller {
  const url = process.env.PXM_API_URL
  if (url) {
    const key = process.env.PXM_API_KEY
    if (!key) throw new Error('PXM_API_KEY is required with PXM_API_URL')
    return remoteCaller(url, key)
  }
  const app = createApp(buildDeps(loadConfig({ ...process.env, NODE_ENV: 'development' })))
  const local: typeof fetch = (input, init) => {
    const u = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url)
    return Promise.resolve(app.request(`${u.pathname}${u.search}`, init))
  }
  return remoteCaller('http://in-process.local', process.env.PXM_API_KEY ?? 'demo-editor', local)
}

const api = caller()
const server = new McpServer({ name: 'pxm-integration-platform', version: '0.1.0' })

for (const tool of TOOLS) {
  server.registerTool(
    tool.name,
    { title: tool.title, description: tool.description, inputSchema: tool.input, annotations: { readOnlyHint: tool.readOnly, destructiveHint: false, openWorldHint: false } },
    async (args: Record<string, unknown>) => {
      try {
        const result = await tool.run(args, api)
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] }
      } catch (err) {
        return { content: [{ type: 'text' as const, text: (err as Error).message }], isError: true }
      }
    },
  )
}

await server.connect(new StdioServerTransport())
