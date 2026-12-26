import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { runNodeArtifactChecks } from '../src/server/graph/checker.js'
import { PermissionsSchema } from '../src/shared/schemas.js'
import { assertLoopback } from '../src/server/security/access.js'
import { isolatedDaemon } from './bcd-fixture.js'
import { admin, mcp } from './local-client.js'

test('C: browser pairing expires, only works once, and is independent of MCP and CLI access', async t => {
  const f = await isolatedDaemon(t)
  const { baseUrl, issuePairing } = f.daemon()
  const web = { 'x-aether-web': '1' }
  const cli = admin(f.root)
  const api = (path: string, headers: Record<string, string>, method = 'GET', body?: string) =>
    fetch(baseUrl + path, { headers, method, body })
  assert.throws(() => assertLoopback('0.0.0.0'))
  assert.equal((await api('/api/tasks', web)).status, 401)
  assert.equal((await api('/api/tasks', { 'x-aether-cli': '1' })).status, 403)
  assert.equal((await api('/api/tasks', { ...cli, origin: 'https://example.invalid' })).status, 403)
  assert.equal((await api('/mcp', cli, 'POST', '{}')).status, 401)
  assert.equal((await api('/api/tasks', mcp(f.root).requestInit.headers)).status, 403)
  assert.notEqual(cli.authorization, mcp(f.root).requestInit.headers.authorization)
  if (process.platform !== 'win32') assert.equal(statSync(join(f.root, '.access-cli')).mode & 0o077, 0)

  const code = issuePairing()
  const send = () => api('/api/session', web, 'POST', JSON.stringify({ code }))
  const first = await send()
  const cookie = first.headers.get('set-cookie')!
  assert.match(cookie, /HttpOnly/)
  assert.match(cookie, /SameSite=Strict/)
  assert.equal((await send()).status, 403)
  const headers = { ...web, cookie: cookie.split(';')[0] }
  assert.equal((await api('/api/tasks', headers)).status, 200)
  assert.equal((await api('/api/pair', headers, 'POST')).status, 403)
  assert.equal((await api('/api/session', headers, 'DELETE')).status, 200)
  assert.equal((await api('/api/tasks', headers)).status, 401)
  const expired = issuePairing()
  f.daemon().store.db.exec('UPDATE local_sessions SET expires_at=0')
  assert.equal((await api('/api/session', web, 'POST', JSON.stringify({ code: expired }))).status, 403)
})

test('C: artifact reads require an allowed root and never accept paths redirected outside it', async t => {
  const f = await isolatedDaemon(t)
  const dir = join(f.root, 'samples')
  mkdirSync(dir)
  writeFileSync(join(dir, 'guide.md'), '# Guide')
  const permissions = PermissionsSchema.parse({ check_roots: [dir] })
  const check = (path: string) => runNodeArtifactChecks([{ kind: 'file_exists', id: 'file', path }],
    { inputs: {}, out: {} }, permissions)[0].status
  assert.equal(check(join(dir, 'guide.md')), 'pass')
  assert.equal(check(join(f.root, 'config.yaml')), 'not_run')
  if (process.platform !== 'win32') {
    symlinkSync(join(f.root, 'config.yaml'), join(dir, 'link'))
    assert.equal(check(join(dir, 'link')), 'not_run')
  }
})

test('C: command checks require an explicit local program and arguments', async t => {
  const f = await isolatedDaemon(t)
  const run = (command: string) => runNodeArtifactChecks([{ kind: 'command_exit_zero', command, id: 'cmd' }],
    { inputs: {}, out: {} }, PermissionsSchema.parse({
      check_commands: { verify: { program: process.execPath, args: ['-e', 'process.exit(0)'], cwd: f.root } },
    }))[0]
  assert.equal(run('unlisted').status, 'not_run')
  assert.equal(run('verify').status, 'pass')
  assert.ok(readFileSync(join(f.root, 'config.yaml'), 'utf8').includes('allow_headless: false'))
})

test('C: previews do not dispatch runners, new rules start paused, and revocation blocks launch', async t => {
  const f = await isolatedDaemon(t)
  const { automation } = await f.api('automations', { workflow_id: 'wf_summary', name: 'test', enabled: true })
  assert.equal(automation.enabled, false)
  const root = 'automations/' + automation.id
  const preview = await f.api(root + '/preview', {})
  assert.equal(preview.enabled, false)
  assert.equal(f.daemon().store.listTasks().length, 0)
  await f.api(root + '/run', { request_id: preview.request_id }, 'POST', 403)
  await f.api(root, { enabled: true, request_id: preview.request_id }, 'PUT', 403)
  assert.equal(f.daemon().store.listAutomationRuns().length, 0)
})

test('C: previewing a host change leaves config alone, explicit removal preserves other entries', async t => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const f = await isolatedDaemon(t)
  const home = join(f.root, 'mock-home')
  mkdirSync(join(home, '.cursor'), { recursive: true })
  const file = join(home, '.cursor', 'mcp.json')
  const original = { mcpServers: { other: { command: 'example' } }, userSetting: true }
  writeFileSync(file, JSON.stringify(original))
  const cli = (...args: string[]) => promisify(execFile)(process.execPath,
    ['--import', 'tsx', join(import.meta.dirname, '../src/server/cli.ts'), ...args], {
      env: { ...process.env, HOME: home, AETHER_HOME: f.root }, timeout: 10000,
    })
  await cli('connect', 'cursor')
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(original))
  await cli('connect', 'cursor', '--apply')
  const added = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(added.mcpServers.aether.command, process.execPath)
  assert.ok(added.mcpServers.aether.args.includes(f.root))
  await cli('disconnect', 'cursor', '--apply')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), original)
  writeFileSync(file, '{invalid')
  await assert.rejects(cli('connect', 'cursor', '--apply'))
  assert.equal(readFileSync(file, 'utf8'), '{invalid')
})

test('C: a model proposal may be declined without persisting a new exclusion rule', async t => {
  const f = await isolatedDaemon(t)
  const { proposal_id } = await f.tool('propose_memory', {
    title: 'Sample', proposed_markdown: 'Draft', target_rel_path: 'notes.md', action_type: 'new_doc',
    evidence_summary: 'Example',
  })
  const path = 'proposals/' + proposal_id
  const { request_id } = await f.api(path)
  const result = await f.api(path + '/reject', { request_id, reason: 'Edit phrasing', record_rule: false })
  assert.equal(result.proposal.status, 'rejected')
  assert.equal(result.rejection, null)
  assert.deepEqual(f.daemon().store.listRejections(), [])
})
