import { admin, mcp } from './local-client.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startAetherDaemon } from '../src/server/daemon.js'

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const reply = await client.callTool({ name, arguments: args })
  assert.ok(!reply.isError, name)
  const text = (reply.content as Array<{ text: string }>)[0].text
  const [header] = text.split('\n\n---\n\n')
  return { data: JSON.parse(header) as Record<string, unknown>, text }
}

function binding(data: Record<string, unknown>) {
  return { request_id: randomUUID(), expected_revision: data.expected_revision, node_id: data.node_id, attempt: data.attempt }
}

test('A second MCP client can resume a document review after a daemon restart', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aether-handoff-'))
  const folder = join(tmp, 'docs')
  const options = {
    aetherHome: join(tmp, 'home'),
    portOverride: 0,
    enableWatchers: false,
    enableCron: false,
    enableInitialAssetScan: false,
  }

  async function session<T>(name: string, run: (client: Client, baseUrl: string) => Promise<T>) {
    const daemon = await startAetherDaemon(options)
    const client = new Client({ name, version: '1.0.0' })
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', daemon.baseUrl), mcp(options.aetherHome)))
      return await run(client, daemon.baseUrl)
    } finally {
      try {
        await client.close()
      } finally {
        await daemon.shutdown()
      }
    }
  }

  try {
    mkdirSync(folder)
    mkdirSync(options.aetherHome)
    writeFileSync(join(options.aetherHome, 'config.yaml'), JSON.stringify({ permissions: { check_roots: [folder] } }))
    writeFileSync(join(folder, 'manifest.json'), JSON.stringify({ files: ['guide.md'] }))
    writeFileSync(join(folder, 'sections.json'), JSON.stringify({ sections: ['A', 'B'] }))
    writeFileSync(join(folder, 'guide.md'), '# Guide\n\n## A\nExample A\n\n## B\nExample B\n')

    const id = await session('reviewer-a', async (client) => {
      const start = await call(client, 'aether_start', {
        title: 'Review guide', workflow_id: 'wf_review', baseline_id: 'demo', inputs: { folder },
      })
      const task_id = start.data.task_id
      assert.ok(typeof task_id === 'string')
      const manifest = await call(client, 'aether_step_done', { ...binding(start.data), task_id, summary: 'Found guide', outputs: { folder } })
      assert.equal(manifest.data.current_node_id, 'n_sections')
      const sections = await call(client, 'aether_step_done', {
        ...binding(manifest.data), task_id, summary: 'Found two sections', outputs: { section_ids: ['A', 'B'] }, outcome: 'ready',
      })
      assert.equal(sections.data.current_node_id, 'n_review')
      await call(client, 'aether_note', { task_id, text: 'Verify both examples before approval.' })
      return task_id
    })

    await session('reviewer-b', async (client, baseUrl) => {
      const resumed = await call(client, 'aether_next', { task_id: id })
      assert.equal(resumed.data.task_id, id)
      assert.equal(resumed.data.current_node_id, 'n_review')
      assert.match(resumed.text, /Verify both examples before approval/)
      const sub_items = ['A', 'B'].map(item_id => ({ item_id, status: 'done', finding: 'Example present' }))
      let step = resumed.data
      for (const expected of ['n_check', 'n_report']) {
        const result = await call(client, 'aether_step_done', { ...binding(step), task_id: id, summary: 'Reviewed A and B', sub_items })
        assert.equal(result.data.current_node_id, expected)
        step = result.data
      }
      const report = await call(client, 'aether_step_done', { ...binding(step), task_id: id, summary: 'Both examples checked' })
      assert.equal(report.data.result, 'needs_you')
      const detail = await fetch(`${baseUrl}/api/tasks/${id}`, { headers: { ...admin(options.aetherHome) } })
      const { decision } = await detail.json() as { decision: Record<string, unknown> }
      const approval = await fetch(`${baseUrl}/api/tasks/${id}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...admin(options.aetherHome) },
        body: JSON.stringify({ ...decision, note: 'Reviewed both sections' }),
      })
      assert.equal(approval.status, 200)
      const { task } = await approval.json() as { task: { status: string } }
      assert.equal(task.status, 'completed')
    })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
