import { admin, mcp } from './local-client.js'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startAetherDaemon, type RunningDaemon } from '../src/server/daemon.js'

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'aether-api-'))
  let app: RunningDaemon | undefined
  const clients: Client[] = []
  async function close() {
    for (const client of clients.splice(0)) await client.close()
    await app?.shutdown()
    app = undefined
  }
  t.after(async () => {
    try { await close() } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  async function restart() {
    await close()
    app = await startAetherDaemon({
      aetherHome: dir, portOverride: 0, enableWatchers: false, enableInitialAssetScan: false, enableCron: false,
    })
  }
  await restart()
  async function api(path: string, body?: unknown, expected = 200) {
    const res = await fetch(app!.baseUrl + '/api/' + path, {
      method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...admin(dir) },
      body: JSON.stringify(body),
    })
    const json = await res.json()
    assert.equal(res.status, expected, JSON.stringify(json))
    return json
  }
  async function client() {
    const c = new Client({ name: 'test-reviewer', version: '1.0' })
    clients.push(c)
    await c.connect(new StreamableHTTPClientTransport(new URL('/mcp', app!.baseUrl), mcp(dir)))
    return async (name: string, args: Record<string, unknown>, error: boolean | 'either' = false) => {
      const res = await c.callTool({ name, arguments: args })
      const text = (res.content as Array<{ text: string }>)[0].text
      if (error !== 'either') assert.equal(Boolean(res.isError), error, text)
      return JSON.parse(text.split('\n\n---\n\n')[0])
    }
  }
  return { api, client, restart, dir, store: () => app!.store, port: () => app!.port }
}

test('two MCP sessions race on one step, replay after restart, and HTTP approvals never cross attempts', async t => {
  const f = await setup(t)
  const a = await f.client()
  const b = await f.client()
  const start = await a('aether_start', { workflow_id: 'wf_summary', title: 'Review' })
  const task_id = start.task_id
  const path = 'tasks/' + task_id
  const submit = {
    task_id, request_id: 'same', summary: 'sample', outputs: { titles: ['demo'] },
    node_id: start.node_id, attempt: start.attempt, expected_revision: start.expected_revision,
  }
  await b('aether_step_done', { task_id, summary: 'legacy' }, true)
  const [r1, r2] = await Promise.all([a('aether_step_done', submit), b('aether_step_done', submit)])
  assert.deepEqual(r1, r2)
  assert.equal(r1.current_node_id, 'n_summary')
  assert.equal(f.store().listTaskEvents(task_id).filter(e => e.event_type === 'step_completed').length, 1)
  await f.restart()
  const c = await f.client()
  const d = await f.client()
  assert.deepEqual(await c('aether_step_done', submit), r1)
  assert.equal((await c('aether_step_done', { ...submit, summary: 'changed' }, true)).code, 'REQUEST_ID_CONFLICT')
  const final = {
    task_id, request_id: 'report', node_id: r1.node_id, attempt: r1.attempt, expected_revision: r1.expected_revision,
    summary: 'proposed report', outputs: { summary: 'verified' },
  }
  const race = await Promise.all([
    c('aether_step_done', final, 'either'),
    d('aether_step_done', { ...final, request_id: 'other' }, 'either'),
  ])
  assert.deepEqual(race.map(r => r.result ?? r.code).sort(), ['STALE_STEP', 'needs_you'])
  const gate = await c('aether_next', { task_id })
  assert.equal(gate.status, 'needs_you')
  assert.equal(gate.decision, undefined)
  assert.equal((await d('aether_step_done', { ...final, request_id: 'late' }, true)).code, 'STALE_STEP')
  const reviewed = await f.api(path)
  assert.deepEqual(reviewed.task.outputs, { n_list: submit.outputs })
  const old = reviewed.decision
  await f.api(path + '/approve', {}, 400)
  await f.api(path + '/approve', { ...old, expected_revision: old.expected_revision + 1 }, 409)
  const reject = { ...(await f.api(path)).decision, reason: 'Please retry' }
  const redo = await f.api(path + '/reject', reject)
  assert.deepEqual(await f.api(path + '/reject', reject), redo)
  const next = await c('aether_next', { task_id })
  await c('aether_step_done', { ...final, request_id: 'redo', expected_revision: next.expected_revision, attempt: next.attempt })
  await f.api(path + '/approve', old, 409)
  const approval = (await f.api(path)).decision
  const done = await f.api(path + '/approve', approval)
  assert.equal(done.task.status, 'completed')
  await f.restart()
  assert.deepEqual(await f.api(path + '/approve', approval), done)
  assert.equal(f.store().listTaskEvents(task_id).filter(e => e.event_type === 'human_approved').length, 1)
  await f.api(path + '/snapshots/missing/restore', {}, 405)
})

test('HTTP approval requires a matching preview, records the actual target, and can be disabled', async t => {
  const f = await setup(t)
  const call = await f.client()
  const propose = () => call('aether_propose_memory', {
    title: 'Test', target_rel_path: 'original.md', action_type: 'new_doc', proposed_markdown: 'An example',
    evidence_summary: 'Test fixture',
  })
  const id = (await propose()).proposal_id
  const path = 'proposals/' + id
  const edits = { target_rel_path: 'docs/other.md', proposed_markdown: 'Reviewed example' }
  const { preview } = await f.api(path + '/preview', edits)
  const submit = { ...edits, base_file_hash: preview.current_hash, request_id: preview.request_id }
  await f.api(path + '/approve', {}, 400)
  await f.api(path + '/approve', { ...submit, proposed_markdown: 'After preview' }, 409)
  const result = await f.api(path + '/approve', submit)
  assert.equal(result.proposal.target_rel_path, edits.target_rel_path)
  assert.equal(readFileSync(join(f.dir, 'vault', edits.target_rel_path), 'utf8'), preview.after_content)
  assert.ok(!existsSync(join(f.dir, 'vault/original.md')))
  await f.restart()
  assert.deepEqual(await f.api(path + '/approve', submit), result)
  const config = join(f.dir, 'config.yaml')
  writeFileSync(config, readFileSync(config, 'utf8').replace('writeback_mode: reviewed', 'writeback_mode: preview_only'))
  await f.restart()
  const client = await f.client()
  const second = await client('aether_propose_memory', {
    title: 'Other', target_rel_path: 'other.md', action_type: 'new_doc', proposed_markdown: 'Another note',
    evidence_summary: 'Test fixture',
  })
  const other = 'proposals/' + second.proposal_id
  const secondPreview = (await f.api(other + '/preview', {})).preview
  assert.equal(secondPreview.writeback_mode, 'preview_only')
  await f.api(other + '/approve', { request_id: secondPreview.request_id, base_file_hash: null }, 403)
  assert.ok(!existsSync(join(f.dir, 'vault/other.md')))
  const rejection = { request_id: (await f.api(other)).request_id, reason: 'Incorrect', scope: 'global' }
  const rejected = await f.api(other + '/reject', rejection)
  assert.deepEqual(await f.api(other + '/reject', rejection), rejected)
  assert.equal(f.store().listRejections().length, 1)
})


test('CLI requires explicit confirmation, replays approval and exports a backup without clobbering', async t => {
  const f = await setup(t)
  const config = join(f.dir, 'config.yaml')
  writeFileSync(config, readFileSync(config, 'utf8').replace(/port: \d+/, 'port: ' + f.port()))
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [
    '--import', 'tsx', join(import.meta.dirname, '../src/server/cli.ts'), ...args, '--home', f.dir,
  ], { timeout: 10_000, env: { ...process.env, AETHER_HOME: f.dir, HOME: f.dir } })
  const file = join(f.dir, 'vault', 'guide.md')
  const original = '# Guide\n\nOriginal paragraph\n'
  writeFileSync(file, original)
  const call = await f.client()
  const { proposal_id } = await call('aether_propose_memory', {
    title: 'Update', target_rel_path: 'guide.md', action_type: 'append_section',
    proposed_markdown: 'Reviewed paragraph', evidence_summary: 'Example',
  })
  const preview = await cli('approve', proposal_id)
  assert.equal(readFileSync(file, 'utf8'), original)
  const args = preview.stdout.match(/--review ([\w-]+) --base (\w+)/)
  assert.ok(args)
  const approve = () => cli('approve', proposal_id, '--review', args[1], '--base', args[2])
  await approve()
  await approve()
  assert.equal(readFileSync(file, 'utf8').split('Reviewed paragraph').length, 2)
  const out = join(f.dir, 'backup.md')
  await cli('backup', proposal_id, '--out', out)
  assert.equal(readFileSync(out, 'utf8'), original)
  writeFileSync(out, 'Keep this')
  await assert.rejects(cli('backup', proposal_id, '--out', out))
  assert.equal(readFileSync(out, 'utf8'), 'Keep this')
})
