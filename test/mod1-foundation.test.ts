import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadOrCreateConfig, resolveAetherPaths } from '../src/server/config.js'
import { AetherStore, genId, nowIso } from '../src/server/db/store.js'
import { SecretRedactor } from '../src/server/security/redactor.js'
import { SerialWriteQueue, sha256Text } from '../src/server/sync/write-queue.js'
import { AetherConfigSchema, BaselineSchema, WorkflowSchema } from '../src/shared/schemas.js'

test('Module 1: SecretRedactor masks exact secrets and generic tokens', () => {
  const redactor = new SecretRedactor()
  const testValue = 'demo-only-value'
  redactor.registerSecrets({ test_secret: testValue, short: 'abc' }, 'demo')

  const raw = `Connect with ${testValue} and sk-${'x'.repeat(20)} and "password": "example"`
  const clean = redactor.redact(raw)

  assert.ok(!clean.includes(testValue))
  assert.ok(clean.includes('[REDACTED:demo.test_secret]'))
  assert.ok(clean.includes('[REDACTED:API_KEY]'))
  assert.ok(clean.includes('[REDACTED:SECRET]'))
})

test('Module 1: SerialWriteQueue atomic write & echo suppression window', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aether-m1-'))
  try {
    const queue = new SerialWriteQueue(1500)
    const target = join(tmp, 'sample.yaml')
    const { sha256, mtimeMs } = await queue.atomicWriteFile(target, 'hello: world\n')

    assert.equal(sha256, sha256Text('hello: world\n'))
    assert.equal(queue.shouldSuppressWatchEvent(target, mtimeMs, sha256), true)
    assert.equal(queue.shouldSuppressWatchEvent(target, mtimeMs + 5000, 'different_hash'), false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('Module 1: AetherStore BEGIN IMMEDIATE atomic commit & rollback integrity', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aether-db-'))
  try {
    const redactor = new SecretRedactor()
    redactor.registerSecrets({ token: 'secretTokenXYZ123' }, 'local')
    const store = new AetherStore(join(tmp, 'test.sqlite'), redactor)

    const taskId = genId('tsk')
    const now = nowIso()
    const { task, eventSeq } = store.createTaskWithEvent(
      {
        id: taskId,
        title: 'Diagnose issue with secretTokenXYZ123',
        mode: 'workflow',
        workflow_id: 'wf_review',
        baseline_id: 'demo',
        status: 'running',
        wait_reason: null,
        policy: 'interactive',
        current_node_id: 'n_manifest',
        inputs: { folder: 'secretTokenXYZ123' },
        outputs: {},
        visit_counts: { nodes: { n_manifest: 1 }, edges: {} },
        depends_on: [],
        source: 'cursor',
        created_at: now,
        updated_at: now,
      },
      'task_created',
      { token_leak: 'secretTokenXYZ123' },
      'agent',
    )

    assert.equal(eventSeq, 1)
    assert.ok(!task.title.includes('secretTokenXYZ123'))
    assert.equal(task.inputs.folder, '[REDACTED:local.token]')

    // Verify rollback leaves task state, check results, and events untouched
    assert.throws(() => {
      store.tx(() => {
        store.transitionTaskAtomically({
          taskId,
          expectedRevision: task.revision,
          status: 'needs_you',
          currentNodeId: 'n_report',
          checkResults: [{ nodeId: 'n_manifest', checkId: 'chk_1', status: 'pass', detail: 'ok' }],
          eventType: 'step_completed',
          eventPayload: { step: 'n_manifest' },
          actor: 'agent',
        })
        throw new Error('Simulated mid-transaction crash')
      })
    }, /Simulated mid-transaction crash/)

    const afterRollback = store.getTask(taskId)!
    assert.equal(afterRollback.status, 'running')
    assert.equal(afterRollback.current_node_id, 'n_manifest')
    assert.equal(store.listTaskEvents(taskId).length, 1)
    assert.equal(store.listTaskCheckResults(taskId).length, 0)

    // Verify Zod schemas validate cleanly
    const wf = WorkflowSchema.parse({
      id: 'wf_demo',
      name: 'Demo',
      entry_node: 'n1',
      nodes: [{ id: 'n1', name: 'Step 1', action: 'Do something' }],
    })
    assert.equal(wf.limits.max_node_visits, 3)

    const bl = BaselineSchema.parse({ id: 'bl_1', name: 'Base 1' })
    assert.equal(bl.id, 'bl_1')

    const cfg = AetherConfigSchema.parse({})
    assert.equal(cfg.server.port, 7520)

    store.close()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('New installations use an isolated vault and retain an explicitly configured directory', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aether-config-'))
  try {
    const queue = new SerialWriteQueue()
    const paths = resolveAetherPaths(join(tmp, 'default'))
    const cfg = await loadOrCreateConfig(paths, queue)
    assert.deepEqual(cfg.session_archives, [])
    assert.deepEqual(AetherConfigSchema.parse({}).session_archives, [])
    assert.equal(cfg.vaults[0].root_path, join(paths.homeDir, 'vault'))
    assert.ok(existsSync(cfg.vaults[0].root_path))

    const custom = resolveAetherPaths(join(tmp, 'custom'))
    const target = join(tmp, 'notes')
    await loadOrCreateConfig(custom, queue, target)
    const reloaded = await loadOrCreateConfig(custom, queue)
    assert.equal(reloaded.vaults[0].root_path, target)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
