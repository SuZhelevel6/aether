import { admin, mcp } from './local-client.js'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  aggregateFanoutResults,
  apply as applyDshPlugin,
  buildCompactionResumeAnchor,
} from '../plugins/dsh-plugin/src/index.js'
import { computeNextCronIso, matchesCron, parseCronExpression } from '../src/server/automation/cron.js'
import { isProcessAlive } from '../src/server/automation/spawner.js'
import { ensureAetherDirs, loadOrCreateConfig, resolveAetherPaths } from '../src/server/config.js'
import { AetherStore } from '../src/server/db/store.js'
import { startAetherDaemon } from '../src/server/daemon.js'

test('Module 7: Cron 5-field parser & next trigger calculation', () => {
  const parsed = parseCronExpression('30 21 * * 1-5')
  // Wednesday 21:30 local
  const matchDate = new Date(2026, 11, 9, 21, 30, 0)
  assert.equal(matchesCron(parsed, matchDate), true)

  const nonMatch = new Date(2026, 11, 9, 21, 31, 0)
  assert.equal(matchesCron(parsed, nonMatch), false)

  const nextIso = computeNextCronIso('30 21 * * *', new Date(2026, 11, 9, 21, 0, 0))
  assert.ok(nextIso)
  const nextDate = new Date(nextIso!)
  assert.equal(nextDate.getHours(), 21)
  assert.equal(nextDate.getMinutes(), 30)
})

test('Module 7: Startup orphan reconciliation, single-flight overlap lock, process-group timeout kill & DSH plugin bridge', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aether-m7-'))
  const aetherHome = join(tmp, 'home')
  const vaultDir = join(tmp, 'vault')

  // 1. Pre-populate a stale 'running' automation run with dead PID 999999 to verify startup reconciliation
  const paths = resolveAetherPaths(aetherHome)
  ensureAetherDirs(paths)
  const cfg = await loadOrCreateConfig(paths, new (await import('../src/server/sync/write-queue.js')).SerialWriteQueue())
  cfg.permissions.allow_headless = true
  cfg.headless_runners = {
    default: 'slow_runner',
    runners: {
      slow_runner: {
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
      },
    },
  }
  const preStore = new AetherStore(paths.dbPath)
  preStore.upsertAutomation({
    id: 'auto_timeout_test',
    name: 'Slow Timeout & Overlap Test',
    cron_expr: null,
    enabled: true,
    allow_overlap: false,
    timeout_sec: 1,
    workflow_id: 'wf_summary',
    baseline_id: null,
    runner_id: 'slow_runner',
    inputs: { lookback_hours: '12' },
    prompt_override: '',
    policy: 'non_destructive',
    last_run_at: null,
    next_run_at: null,
    created_at: new Date().toISOString(),
  })
  preStore.insertAutomationRun({
    id: 'run_orphan_stale',
    automation_id: 'auto_timeout_test',
    task_id: null,
    status: 'running',
    pid: 999_991,
    exit_code: null,
    log_path: join(paths.runsLogDir, 'run_orphan_stale.log'),
    started_at: new Date().toISOString(),
    finished_at: null,
  })
  preStore.close()

  // Write custom config with slow_runner
  const { writeFileSync } = await import('node:fs')
  const YAML = (await import('yaml')).default
  writeFileSync(paths.configPath, YAML.stringify(cfg), 'utf8')

  const daemon = await startAetherDaemon({
    aetherHome,
    portOverride: 0,
    vaultOverride: vaultDir,
    enableWatchers: false,
    enableCron: false,
    enableInitialAssetScan: false,
  })

  try {
    // Verify orphan run was reconciled to 'interrupted' on startup
    const reconciledRun = daemon.store.getAutomationRun('run_orphan_stale')
    assert.equal(reconciledRun?.status, 'interrupted')

    // 2. Trigger slow_runner (timeout_sec = 1s) and immediately trigger a second time to verify single-flight skipped_overlap
    const preview = async () => {
      const res = await fetch(daemon.baseUrl + '/api/automations/auto_timeout_test/preview', {
        method: 'POST', headers: admin(aetherHome),
      })
      return JSON.stringify({ request_id: (await res.json()).request_id })
    }
    const firstRunRes = await fetch(`${daemon.baseUrl}/api/automations/auto_timeout_test/run`, {
      method: 'POST',
      headers: admin(aetherHome), body: await preview(),
    })
    const firstRun = ((await firstRunRes.json()) as { run: { id: string; pid: number; status: string } }).run
    assert.equal(firstRun.status, 'running')
    assert.ok(firstRun.pid > 0)

    const overlapRes = await fetch(`${daemon.baseUrl}/api/automations/auto_timeout_test/run`, {
      method: 'POST',
      headers: admin(aetherHome), body: await preview(),
    })
    const overlapRun = ((await overlapRes.json()) as { run: { status: string } }).run
    assert.equal(overlapRun.status, 'skipped_overlap', 'Second concurrent trigger must be skipped by single-flight lock')

    // Wait ~1.5s for 1s timeout_sec to kill the detached process group and mark 'timed_out'
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const check = daemon.store.getAutomationRun(firstRun.id)
      if (check?.status === 'timed_out') break
      await new Promise((r) => setTimeout(r, 120))
    }

    const afterTimeout = daemon.store.getAutomationRun(firstRun.id)
    assert.equal(afterTimeout?.status, 'timed_out')
    assert.equal(isProcessAlive(firstRun.pid), false, 'Timed-out process group must be completely terminated')

    // 3. Verify @aether/dsh-plugin thin bridge (MCP registration + compaction anchor + fanout aggregation)
    let registeredMcpUrl = ''
    let eventHandler: ((payload: unknown) => Promise<unknown>) | null = null

    const sample = await fetch(daemon.baseUrl + '/api/tasks', {
      method: 'POST', headers: admin(aetherHome), body: JSON.stringify({ title: 'Bound example' }),
    })
    const taskId = (await sample.json()).task.id
    const token = mcp(aetherHome).requestInit.headers.authorization.slice(7)
    applyDshPlugin(
      {
        mcp: {
          registerServer: (srvName, spec) => {
            if (srvName === 'aether') registeredMcpUrl = spec.url
          },
        },
        on: (ev, fn) => {
          if (ev === 'dsh/context-compacted') {
            eventHandler = fn as (payload: unknown) => Promise<unknown>
          }
        },
      },
      { endpoint: daemon.baseUrl, taskId, token },
    )

    assert.equal(registeredMcpUrl, `${daemon.baseUrl}/mcp`)
    const anchor = await buildCompactionResumeAnchor(daemon.baseUrl, taskId, token)
    assert.ok(anchor && anchor.includes('aether_next'), 'Anchor must reference active task recovery')

    const hintsPayload = { systemHints: [] as string[] }
    if (eventHandler) await (eventHandler as (p: unknown) => Promise<unknown>)(hintsPayload)
    assert.equal(hintsPayload.systemHints.length, 1)

    const normalized = aggregateFanoutResults([
      { itemId: 'cluster_1', ok: true, finding: 'E101 cache miss' },
      { itemId: 'cluster_2', ok: false, skipped: true, finding: 'benign', reason: 'out of window' },
    ])
    assert.equal(normalized[0].status, 'done')
    assert.equal(normalized[1].status, 'skipped')
  } finally {
    await daemon.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  }
})
