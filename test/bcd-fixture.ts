import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startAetherDaemon, type RunningDaemon } from '../src/server/daemon.js'
import { admin, mcp } from './local-client.js'

export async function isolatedDaemon(t: TestContext, before?: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'aether-sandbox-'))
  let app: RunningDaemon | undefined
  let client: Client | undefined
  async function close() {
    await client?.close()
    client = undefined
    await app?.shutdown()
    app = undefined
  }
  t.after(async () => {
    try { await close() } finally { rmSync(root, { recursive: true, force: true }) }
  })
  before?.(root)
  async function restart() {
    await close()
    app = await startAetherDaemon({
      aetherHome: root, portOverride: 0, enableWatchers: false, enableCron: false, enableInitialAssetScan: false,
    })
  }
  await restart()
  async function api(path: string, body?: unknown, method = body ? 'POST' : 'GET', expected = 200) {
    const response = await fetch(app!.baseUrl + '/api/' + path, {
      method, headers: { ...admin(root), 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const result = await response.json()
    assert.equal(response.status, expected, JSON.stringify(result))
    return result
  }
  async function tool(name: string, args: Record<string, unknown>, expectError = false) {
    if (!client) {
      client = new Client({ name: 'handoff-ci', version: '1' })
      await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', app!.baseUrl), mcp(root)))
    }
    const result = await client.callTool({ name: 'aether_' + name, arguments: args })
    assert.equal(Boolean(result.isError), expectError, JSON.stringify(result.content))
    if (!expectError) assert.ok(result.structuredContent)
    return result.structuredContent as Record<string, any>
  }

  return { root, api, tool, restart, close, daemon: () => app! }
}
