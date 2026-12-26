import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { AetherStore, nowIso } from '../src/server/db/store.js'
import { WorkflowEngine } from '../src/server/graph/engine.js'
import { PermissionsSchema, WorkflowSchema } from '../src/shared/schemas.js'
import type { TaskRecord } from '../src/shared/types.js'

const first = { id: 'a', name: 'First', action: 'collect', outputs: ['links'] }
const second = { id: 'b', name: 'Second', action: 'review', guard: { checkpoint: 'human' } }
const edge = { from: 'a', to: 'b' }

function fixture(t: TestContext, nodes: unknown[] = [first, second], edges: unknown[] = [edge]) {
  const dir = mkdtempSync(join(tmpdir(), 'aether-tasks-'))
  const file = join(dir, 'db.sqlite')
  const store = new AetherStore(file)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const parsed = WorkflowSchema.parse({ id: 'test', name: 'Test', entry_node: 'a', nodes, edges })
  store.upsertWorkflow({
    id: parsed.id, name: parsed.name, summary: '', parsed, file_hash: 'v1',
    raw_yaml: '', file_path: 'test.yaml', updated_at: nowIso(),
  })
  const engine = new WorkflowEngine(store, 'http://127.0.0.1')
  const task = engine.startTask({ title: 'Review', workflowId: parsed.id }).task
  return { store, engine, task, file }
}

function command(task: TaskRecord) {
  return {
    taskId: task.id, expected_revision: task.revision, node_id: task.current_node_id, attempt: task.attempt,
    request_id: randomUUID(), summary: 'Collected', outputs: { links: ['sample'] },
  }
}

test('E1: retries replay the first result, stale clients and altered retries cannot advance', t => {
  const { engine, task, store, file } = fixture(t)
  const request = command(task)
  const firstResult = engine.completeStep(request)
  assert.equal(firstResult.status, 'advanced')
  const seq = store.latestEventSeq()
  assert.deepEqual(engine.completeStep(request), firstResult)
  assert.throws(() => engine.completeStep({ ...request, summary: 'different' }), /REQUEST_ID_CONFLICT/)
  assert.throws(() => engine.completeStep(command(task)), /STALE/)
  const reopened = new AetherStore(file)
  try {
    const other = new WorkflowEngine(reopened, 'http://127.0.0.1')
    assert.deepEqual(other.completeStep(request), firstResult)
    assert.equal(reopened.latestEventSeq(), seq)
    const current = reopened.getTask(task.id)!
    assert.equal(current.current_node_id, 'b')
    assert.equal(current.status, 'running')
    assert.throws(() => other.completeStep({ ...command(current), node_id: 'a' }), /STALE/)
    assert.throws(() => other.completeStep({ ...command(current), attempt: current.attempt + 1 }), /STALE/)
  } finally {
    reopened.close()
  }
})

test('E2: validate declared outputs against this submission, accepting zero and false', t => {
  const { engine, task, store } = fixture(t)
  for (const outputs of [{}, { links: null }, { links: '' }, { links: '   ' }, { links: [] }, { links: {} }]) {
    assert.throws(() => engine.completeStep({ ...command(task), outputs }), /INVALID_OUTPUT.*links/)
  }
  assert.equal(store.getTask(task.id)!.revision, task.revision)
  assert.equal(engine.completeStep({ ...command(task), outputs: { links: false } }).status, 'advanced')
  const other = engine.startTask({ title: 'Zero', workflowId: 'test' }).task
  assert.equal(engine.completeStep({ ...command(other), outputs: { links: 0 } }).status, 'advanced')
})

test('E3: blocked and terminal tasks cannot be submitted, rejected or unblocked as normal approvals', t => {
  const { engine, store } = fixture(t)
  const dep = engine.startTask({ title: 'Prerequisite' }).task
  const wait = engine.startTask({ title: 'Dependent', dependsOn: [dep.id], workflowId: 'test' }).task
  assert.equal(wait.status, 'blocked')
  assert.equal(engine.getNextBrief(wait.id).brief, undefined)
  assert.throws(() => engine.completeStep(command(wait)), /BLOCKED/)
  assert.throws(() => engine.reviewTask(wait), /DEPENDENCIES/)
  assert.throws(() => engine.addNote({ taskId: wait.id, text: 'test', markBlocked: true }), /BLOCKED/)
  const done = engine.completeStep(command(dep)).task
  assert.equal(done.status, 'completed')
  assert.throws(() => engine.completeStep(command(done)), /TERMINAL/)
  assert.throws(() => engine.addNote({ taskId: done.id, text: 'test', markBlocked: true }), /TERMINAL/)
  const ready = store.getTask(wait.id)!
  assert.equal(ready.status, 'ready')
  assert.throws(() => engine.completeStep(command(wait)), /STALE/)
  assert.equal(engine.completeStep(command(ready)).status, 'advanced')
})

test('E6: unknown outcomes never take the first edge, omitted values require an unambiguous route', t => {
  const { engine, task } = fixture(t, [first, second, { ...second, id: 'c' }], [
    { ...edge, when: 'yes' }, { ...edge, to: 'c', when: 'no' },
  ])
  assert.throws(() => engine.completeStep({ ...command(task), outcome: 'maybe' }), /INVALID_OUTCOME/)
  assert.throws(() => engine.completeStep(command(task)), /INVALID_OUTCOME/)
  assert.equal(engine.completeStep({ ...command(task), outcome: 'no' }).task.current_node_id, 'c')
})

test('E7: failed checks stay in attempt history, never in downstream outputs or recovery', t => {
  const { engine, task, store } = fixture(t, [
    { ...first, guard: { checks: [{ id: 'must-exist', kind: 'file_exists' }] } }, second,
  ])
  const request = { ...command(task), outputs: { links: ['private-draft'] } }
  const fail = engine.completeStep(request)
  assert.equal(fail.status, 'check_failed')
  assert.equal(fail.checks[0].status, 'not_run')
  assert.deepEqual(fail.task.outputs, {})
  assert.doesNotMatch(engine.getNextBrief(task.id).brief!.markdown, /private-draft/)
  assert.match(JSON.stringify(store.listTaskEvents(task.id)), /private-draft/)
  assert.deepEqual(engine.completeStep(request), fail)
  assert.equal(store.listTaskCheckResults(task.id).length, 1)
  assert.equal(store.listTaskCheckResults(task.id)[0].attempt, task.attempt)
  assert.ok(fail.task.attempt > task.attempt)
})

test('checkpoint review is tied to a specific attempt and never approves a later write gate', t => {
  const { engine, task, store } = fixture(t, [
    { ...first, guard: { checkpoint: 'human' } }, { ...second, permission: 'mutating' },
  ])
  const guarded = engine.startTask({ title: 'Scheduled', workflowId: 'test', policy: 'non_destructive' }).task
  const pending = engine.completeStep(command(guarded)).task
  assert.equal(pending.status, 'needs_you')
  assert.deepEqual(pending.outputs, {})
  const ticket = engine.reviewTask(pending)
  const other = engine.reviewTask(pending)
  const accepted = engine.humanApproveTask(guarded.id, 'human_web', 'OK', ticket)
  assert.equal(accepted.task.status, 'needs_you')
  assert.match(accepted.task.wait_reason!, /^non_destructive_mutating_node/)
  assert.deepEqual(accepted.task.outputs.a, { links: ['sample'] })
  assert.deepEqual(engine.humanApproveTask(guarded.id, 'human_web', 'OK', ticket), accepted)
  assert.throws(() => engine.humanApproveTask(guarded.id, 'human_web', 'OK', other), /STALE/)
  assert.throws(() => engine.humanRejectTask(guarded.id, 'human_web', 'no', ticket), /REQUEST_ID_CONFLICT/)
  const denied = engine.humanRejectTask(guarded.id, 'human_web', 'no write', engine.reviewTask(accepted.task))
  assert.equal(denied.status, 'cancelled')
  assert.equal(engine.getNextBrief(guarded.id).brief, undefined)
  const review = engine.completeStep(command(task)).task
  const revoked = engine.reviewTask(review)
  const redo = engine.humanRejectTask(task.id, 'human_web', 'new evidence', engine.reviewTask(review))
  assert.deepEqual(redo.outputs, {})
  assert.ok(redo.attempt > review.attempt)
  const secondReview = engine.completeStep(command(redo)).task
  assert.throws(() => engine.humanApproveTask(task.id, 'human_web', 'late', revoked), /STALE/)
  assert.equal(store.getTask(task.id)!.revision, secondReview.revision)
})

test('fanout rejects duplicates and unknown IDs and never accepts a failed item as a completed result', t => {
  const { engine, task } = fixture(t, [first, { ...second, fanout: { items_from: '{{out.a.links}}', enabled: true } }])
  const next = engine.completeStep(command(task)).task
  const item = { item_id: 'sample', status: 'done' as const, finding: 'OK' }
  for (const subItems of [[item, item], [item, { ...item, item_id: 'other' }]]) {
    const result = engine.completeStep({ ...command(engine.getNextBrief(task.id).task), subItems })
    assert.equal(result.status, 'fanout_invalid')
  }
  const failed = engine.completeStep({ ...command(engine.getNextBrief(task.id).task), subItems: [
    { ...item, status: 'failed', reason: 'incomplete' },
  ] })
  assert.equal(failed.status, 'needs_you')
  assert.equal(failed.task.outputs.b, undefined)
  const retried = engine.humanApproveTask(task.id, 'human_web', '', engine.reviewTask(failed.task))
  assert.equal(retried.task.current_node_id, next.current_node_id)
  assert.equal(retried.task.outputs.b, undefined)
})


test('expiry and workflow edits invalidate a review, including requests from another task', t => {
  const { engine, task, store } = fixture(t)
  const gate = engine.completeStep(command(engine.completeStep(command(task)).task)).task
  const expired = engine.reviewTask(gate)
  store.db.prepare('UPDATE review_tickets SET expires_at = 0 WHERE request_id = ?').run(expired.request_id)
  assert.throws(() => engine.humanApproveTask(task.id, 'human_cli', 'expired', expired), /STALE_REVIEW/)
  const ticket = engine.reviewTask(gate)
  const other = engine.startTask({ title: 'second', workflowId: 'test' }).task
  const otherGate = engine.completeStep(command(engine.completeStep(command(other)).task)).task
  assert.throws(() => engine.humanApproveTask(otherGate.id, 'human_web', 'wrong task', ticket), /STALE_REVIEW/)
  store.upsertWorkflow({ ...store.getWorkflow('test')!, file_hash: 'v2' })
  assert.throws(() => engine.humanApproveTask(task.id, 'human_web', '', ticket), /CONTEXT_CHANGED/)
  assert.equal(store.getTask(task.id)?.status, 'needs_you')
})

test('a dependency resolving cannot bypass write permission, including after rejection and retries', t => {
  const { engine, store } = fixture(t, [{ ...first, permission: 'mutating', guard: { checkpoint: 'human' } }], [])
  const dep = engine.startTask({ title: 'first' }).task
  const blocked = engine.startTask({ title: 'write', workflowId: 'test', policy: 'non_destructive', dependsOn: [dep.id] }).task
  engine.completeStep(command(dep))
  const write = store.getTask(blocked.id)!
  assert.equal(write.pending?.kind, 'write')
  const ready = engine.humanApproveTask(write.id, 'human_web', '', engine.reviewTask(write)).task
  const gate = engine.completeStep(command(ready)).task
  const retry = engine.humanRejectTask(gate.id, 'human_web', 'retry', engine.reviewTask(gate))
  assert.equal(retry.pending?.kind, 'write')
  assert.equal(engine.getNextBrief(gate.id).brief, undefined)
})

test('interrupted shell check requires explicit review and the original request is never executed again', t => {
  const { engine, task, store, file } = fixture(t, [
    { ...first, guard: { checks: [{ kind: 'command_exit_zero', id: 'demo', command: 'ok' }] } }, second,
  ])
  const request = command(task)
  const old = t.mock.method(store, 'transitionTaskAtomically', () => { throw new Error('simulated interruption') })
  assert.throws(() => engine.completeStep(request))
  old.mock.restore()
  store.db.prepare('UPDATE command_receipts SET owner_pid = 999999 WHERE subject = ?').run(task.id)
  const reopened = new AetherStore(file)
  try {
    const other = new WorkflowEngine(reopened, 'http://127.0.0.1', undefined, undefined, PermissionsSchema.parse({
      check_commands: { ok: { program: process.execPath, args: ['-e', 'process.exit(0)'], cwd: tmpdir() } },
    }))
    other.reconcileInterruptedChecks()
    const pending = reopened.getTask(task.id)!
    assert.equal(pending.pending?.kind, 'interrupted')
    assert.throws(() => other.completeStep(request), /CHECK_INTERRUPTED/)
    const retry = other.humanApproveTask(task.id, 'human_cli', 'checked', other.reviewTask(pending)).task
    const current = command(retry)
    const advanced = other.completeStep(current)
    assert.equal(advanced.status, 'advanced')
    assert.deepEqual(other.completeStep(current), advanced)
    assert.equal(reopened.listTaskCheckResults(task.id).length, 1)
  } finally { reopened.close() }
})

test('a bounded backtrack returns to a fresh attempt, stale reports cannot leak old fields', t => {
  const { engine, task } = fixture(t, [first, { ...second, guard: {} }], [
    edge, { from: 'b', to: 'a', when: 'again', backtrack: true, max_triggers: 1 },
  ])
  const next = engine.completeStep(command(task)).task
  const back = engine.completeStep({ ...command(next), outcome: 'again', outputs: {} }).task
  assert.equal(back.current_node_id, 'a')
  assert.deepEqual(back.outputs, {})
  assert.throws(() => engine.completeStep(command(task)), /STALE/)
  assert.throws(() => engine.completeStep({ ...command(back), outputs: {} }), /INVALID_OUTPUT/)
  const again = engine.completeStep(command(back)).task
  const gate = engine.completeStep({ ...command(again), outcome: 'again' }).task
  assert.equal(gate.pending?.kind, 'loop')
  const ready = engine.humanApproveTask(task.id, 'human_cli', '', engine.reviewTask(gate)).task
  assert.equal(ready.current_node_id, 'a')
  assert.equal(ready.outputs.a, undefined)
  assert.equal(ready.visit_counts.edges['b->a:again'], 2)
})


test('opening a pre-A database quarantines old pending drafts and preserves completed records', t => {
  const { store, file, task, engine } = fixture(t)
  const done = engine.completeStep(command(engine.startTask({ title: 'Complete' }).task)).task
  const oldFields = { a: { links: ['unverified legacy draft'] } }
  store.db.prepare("UPDATE tasks SET status = 'needs_you', outputs_json = ? WHERE id = ?")
    .run(JSON.stringify(oldFields), task.id)
  // Model the column set shipped before this change without relying on Git at test time.
  store.db.exec(`
    ALTER TABLE tasks DROP COLUMN pending_json;
    ALTER TABLE tasks DROP COLUMN attempt;
    ALTER TABLE tasks DROP COLUMN revision;
    ALTER TABLE task_check_results DROP COLUMN attempt;
  `)
  const upgraded = new AetherStore(file)
  try {
    const migrated = upgraded.getTask(task.id)!
    assert.equal(migrated.pending?.kind, 'legacy')
    assert.deepEqual(migrated.outputs, {})
    assert.match(JSON.stringify(upgraded.listTaskEvents(task.id)), /unverified legacy draft/)
    assert.deepEqual(upgraded.getTask(done.id)?.outputs, done.outputs)
    const other = new WorkflowEngine(upgraded, 'http://127.0.0.1')
    const redo = other.humanApproveTask(task.id, 'human_cli', 'redo', other.reviewTask(migrated))
    assert.equal(redo.task.current_node_id, 'a')
    assert.equal(redo.completed, false)
    assert.equal(redo.task.attempt, 2)
  } finally { upgraded.close() }
  assert.equal(store.listTaskEvents(task.id).filter(e => e.event_type === 'legacy_task_review').length, 1)
})

test('manual blocks use a distinct decision and cannot impersonate other gates', t => {
  const { engine, task, store } = fixture(t)
  const blocked = engine.addNote({ taskId: task.id, text: 'Wait', markBlocked: true, blockedReason: 'human_checkpoint:a->__COMPLETE__' })
  const decision = engine.reviewTask(blocked)
  assert.throws(() => engine.humanApproveTask(task.id, 'human_web', '', decision), /INVALID_DECISION/)
  assert.equal(store.getTask(task.id)!.status, 'blocked')
  const resumed = engine.humanUnblockTask(task.id, 'human_web', 'available', decision)
  assert.equal(resumed.task.status, 'ready')
  assert.equal(resumed.task.current_node_id, 'a')
  assert.deepEqual(engine.getNextBrief(task.id).task, resumed.task)
})

test('invalid workflow definitions fail before execution', t => {
  const { store, engine } = fixture(t)
  const original = store.getWorkflow('test')!
  for (const change of [
    { entry_node: 'missing' },
    { nodes: [first, first] },
    { edges: [{ ...edge, to: 'missing' }] },
    { edges: [] },
    { edges: [edge, edge] },
    { edges: [{ ...edge, when: 'yes' }, { ...edge, when: 'yes' }] },
  ]) {
    const parsed = WorkflowSchema.parse({ ...original.parsed, ...change })
    store.upsertWorkflow({ ...original, parsed })
    assert.throws(() => engine.startTask({ title: 'Invalid', workflowId: 'test' }), /INVALID_WORKFLOW/)
  }
  assert.equal(store.listTasks().length, 1)
})


test('changing a write step after approval invalidates its permission before execution', t => {
  const { engine, store } = fixture(t, [{ ...first, permission: 'mutating' }], [])
  const entry = engine.startTask({ title: 'write', workflowId: 'test', policy: 'non_destructive' }).task
  const approved = engine.humanApproveTask(entry.id, 'human_web', 'once', engine.reviewTask(entry)).task
  assert.ok(engine.getNextBrief(entry.id).brief)
  const wf = store.getWorkflow('test')!
  wf.parsed.nodes[0].action = 'changed'
  store.upsertWorkflow({ ...wf, file_hash: 'changed' })
  assert.throws(() => engine.getNextBrief(entry.id), /WRITE_REVIEW_REQUIRED/)
  assert.throws(() => engine.completeStep(command(approved)), /WRITE_REVIEW_REQUIRED/)
})

test('reading multiple active tasks requires a choice and does not acquire a task implicitly', t => {
  const { engine, task, store } = fixture(t)
  engine.startTask({ title: 'Other' })
  const seq = store.latestEventSeq()
  assert.throws(() => engine.getNextBrief(), /TASK_ID_REQUIRED/)
  assert.equal(engine.getNextBrief(task.id).task.revision, task.revision)
  assert.equal(store.latestEventSeq(), seq)
})
