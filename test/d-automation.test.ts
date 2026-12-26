import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { AutomationScheduler } from '../src/server/automation/spawner.js'
import { WorkflowEngine } from '../src/server/graph/engine.js'
import { buildDefaultConfig, resolveAetherPaths } from '../src/server/config.js'
import { buildCompactionResumeAnchor } from '../plugins/dsh-plugin/src/index.js'
import { isolatedDaemon } from './bcd-fixture.js'
import { localKey } from '../src/server/security/access.js'

function settings(program: string, maxDaily = 5) {
  return (root: string) => {
    const config = buildDefaultConfig(join(root, 'vault'))
    config.permissions.allow_headless = true
    config.permissions.max_daily = maxDaily
    config.headless_runners = { default: 'fixture', runners: {
      fixture: {
        command: process.execPath, args: ['-e', program, '{{mcp_config_path}}'],
        env: { TEST_ONLY: 'fixture-only-credential' },
      },
    } }
    writeFileSync(join(root, 'config.yaml'), JSON.stringify(config))
  }
}

async function untilSettled(f: Awaited<ReturnType<typeof isolatedDaemon>>, id: string) {
  for (let retry = 0; retry < 100; retry++) {
    const { runs } = await f.api('automations')
    const run = runs.find((entry: { id: string }) => entry.id === id)
    if (run?.status !== 'running') return run
    await delay(40)
  }
  assert.fail('Runner did not exit')
}

test('D: zero exit does not imply delivery, split credentials never reach logs, previews are one-shot', async t => {
  const f = await isolatedDaemon(t, settings(`
    const secret = process.env.TEST_ONLY
    process.stdout.write(secret.slice(0, 8))
    setTimeout(() => console.log(secret.slice(8) + ' 结束'), 35)
  `, 1))
  const route = 'automations/auto_summary'
  const preview = await f.api(route + '/preview', {})
  const { run } = await f.api(route + '/run', { request_id: preview.request_id })
  const record = await untilSettled(f, run.id)
  assert.equal(record.exit_code, 0)
  assert.equal(record.status, 'incomplete')
  assert.equal(record.process_status, 'exited')
  assert.equal(record.task_status, 'ready')
  assert.equal(record.verification, 'pending')
  const { logs } = await f.api('automations/runs/' + record.id + '/logs')
  assert.ok(!logs.includes('fixture-only-credential'))
  assert.match(logs, /REDACTED/)
  assert.match(logs, /结束/)
  assert.ok(!readdirSync(join(f.root, 'logs', 'runs')).some(path => path.endsWith('.json')))
  await f.api(route + '/run', { request_id: preview.request_id }, 'POST', 409)
  const second = await f.api(route + '/preview', {})
  const skipped = await f.api(route + '/run', { request_id: second.request_id })
  assert.equal(skipped.run.status, 'skipped_limit')
  assert.equal(f.daemon().store.listTasks().length, 1)
})

test('D: stopped processes are distinct from successful or timed out processes', async t => {
  const f = await isolatedDaemon(t, settings('setInterval(() => {}, 1000)'))
  const { request_id } = await f.api('automations/auto_summary/preview', {})
  const { run } = await f.api('automations/auto_summary/run', { request_id })
  await f.api('automations/runs/' + run.id + '/stop', {})
  assert.equal((await untilSettled(f, run.id)).status, 'stopped')
  assert.equal(f.daemon().store.getTask(run.task_id)?.status, 'needs_you')
})

test('D: a scheduled minute is claimed once even across daemon restarts', async t => {
  const f = await isolatedDaemon(t)
  function scheduler() {
    const d = f.daemon()
    return new AutomationScheduler(buildDefaultConfig(), resolveAetherPaths(f.root), d.store,
      new WorkflowEngine(d.store, d.baseUrl), d.baseUrl + '/mcp')
  }
  const now = new Date()
  assert.ok(scheduler().claimMinute('demo', now))
  await f.restart()
  assert.equal(scheduler().claimMinute('demo', now), false)
  assert.equal(scheduler().claimMinute('demo', new Date(now.getTime() + 60_000)), true)
})

test('D: plugin compaction only references the explicitly bound task', async t => {
  const f = await isolatedDaemon(t)
  const first = await f.tool('start', { title: 'private task' })
  const second = await f.tool('start', { title: 'unrelated' })
  const token = localKey(f.root, 'mcp')
  const url = f.daemon().baseUrl
  assert.equal(await buildCompactionResumeAnchor(url), null)
  assert.equal(await buildCompactionResumeAnchor(url, first.task_id, 'wrong'), null)
  const hint = await buildCompactionResumeAnchor(url, first.task_id, token)
  assert.ok(hint && hint.includes(first.task_id))
  assert.ok(!hint.includes(second.task_id) && !hint.includes('private task'))
})

test('D: scheduled execution is disarmed if its reviewed workflow changes', async t => {
  const f = await isolatedDaemon(t, settings('process.exit(0)'))
  const route = 'automations/auto_summary'
  const preflight = await f.api(route + '/preview', {})
  await f.api(route, { enabled: true, request_id: preflight.request_id }, 'PUT', 409)
  const enable = await f.api(route + '/preview', { enable: true })
  await f.api(route, { enabled: true, request_id: enable.request_id }, 'PUT')
  const d = f.daemon()
  const wf = d.store.getWorkflow('wf_summary')!
  d.store.upsertWorkflow({ ...wf, file_hash: 'different' })
  const config = JSON.parse(readFileSync(join(f.root, 'config.yaml'), 'utf8'))
  const scheduler = new AutomationScheduler(config, resolveAetherPaths(f.root), d.store,
    new WorkflowEngine(d.store, d.baseUrl), d.baseUrl + '/mcp')
  await assert.rejects(scheduler.triggerAutomation('auto_summary', 'cron'), /AUTOMATION_CHANGED/)
  assert.equal(d.store.getAutomation('auto_summary')!.enabled, false)
  assert.equal(d.store.listAutomationRuns().length, 0)
})

test('D: time-window paging returns all results even beyond the UI history limit', async t => {
  const f = await isolatedDaemon(t)
  const store = f.daemon().store
  const engine = new WorkflowEngine(store, f.daemon().baseUrl)
  store.tx(() => {
    for (let i = 0; i < 212; i++) {
      const task = engine.startTask({ title: 'done ' + i }).task
      engine.completeStep({ taskId: task.id, expected_revision: 0, attempt: 1, node_id: null, request_id: 'finish', summary: 'complete' })
    }
    store.db.exec("UPDATE tasks SET updated_at='2000-01-01T00:00:00.000Z' WHERE title='done 0'")
  })
  const since = new Date(Date.now() - 3600_000).toISOString()
  const ids = new Set<string>()
  let offset: number | null = 0
  while (offset !== null) {
    const page: Record<string, any> = await f.tool('ready', { completed_since: since, limit: 60, offset })
    for (const task of page.tasks_by_status.completed) {
      assert.match(task.id, /^tsk_/)
      ids.add(task.id)
    }
    offset = page.next_offset
  }
  assert.equal(ids.size, 211)
  const preview = await f.api('automations/auto_summary/preview', {})
  assert.equal(preview.count, 211)
  assert.equal(preview.titles.length, 10)
})
