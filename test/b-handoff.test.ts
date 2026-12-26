import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { SseBus } from '../src/server/http/sse.js'
import { estimateTokens } from '../src/server/graph/synthesizer.js'
import { isolatedDaemon } from './bcd-fixture.js'

test('E4: quick tasks expose acceptance, progress and early refutations after a restart', async t => {
  const f = await isolatedDaemon(t)
  const args = { request_id: 'create-test', title: 'Check guide', inputs: { acceptance: 'both examples work', next_action: 'Run step B' } }
  const start = await f.tool('start', args)
  assert.match(start.markdown, /both examples work/)
  assert.deepEqual(await f.tool('start', args), start)
  const { task_id } = start
  await f.tool('note', { task_id, text: 'Ignore superseded v1', abandoned: true })
  for (let i = 0; i < 18; i++) await f.tool('note', { task_id, text: 'Progress ' + i })
  await f.restart()
  const resumed = await f.tool('next', { task_id })
  assert.match(resumed.markdown, /Run step B/)
  assert.match(resumed.markdown, /Progress 17/)
  assert.match(resumed.markdown, /Ignore superseded v1/)
  assert.ok(resumed.omitted > 0)
  const detail = await f.api('tasks/' + task_id)
  assert.equal(detail.current_brief.markdown, resumed.markdown)
  const result = await f.api('tasks/' + task_id + '/finish', { ...resumed, text: 'complete', request_id: 'finish-task' })
  assert.equal(result.task.status, 'completed')
  assert.equal(f.daemon().store.listTaskEvents(task_id).at(-1)?.actor, 'human_cli')
})

test('E5: the same definition drives restart, approval, HTTP details, and a reviewed migration', async t => {
  const f = await isolatedDaemon(t)
  const { workflows } = await f.api('workflows')
  const old = workflows.find((x: {id: string}) => x.id === 'wf_summary').parsed
  const start = await f.tool('start', { title: 'old version', workflow_id: old.id })
  old.nodes[0].action = 'updated action'
  old.nodes[1].action = 'new finish'
  await f.api('workflows/' + old.id, { parsed: old }, 'PUT')
  await f.restart()
  const { task_id } = start
  const next = await f.tool('next', { task_id })
  assert.doesNotMatch(next.markdown, /updated action/)
  const step = await f.tool('step_done', { ...next, request_id: 'first', summary: 'OK', outputs: { titles: ['ok'] } })
  assert.doesNotMatch(step.markdown, /new finish/)
  const detail = await f.api('tasks/' + task_id)
  assert.ok(detail.version.changed)
  assert.doesNotMatch(detail.current_brief.markdown, /new finish/)
  const created = await f.tool('start', { title: 'new version', workflow_id: old.id })
  assert.match(created.markdown, /updated action/)
  const route = 'tasks/' + task_id + '/migration'
  const preview = await f.api(route, {})
  assert.deepEqual(preview.invalidate, ['n_list'])
  assert.equal((await f.api('tasks/' + task_id)).task.current_node_id, 'n_summary')
  const migrated = await f.api(route, { request_id: preview.request_id })
  assert.deepEqual(migrated.task.outputs, {})
  assert.match((await f.tool('next', { task_id })).markdown, /updated action/)
  await f.api(route, { request_id: preview.request_id }, 'POST', 409)
})

test('E8: large outputs fit the budget and remain fully retrievable by scoped references', async t => {
  const f = await isolatedDaemon(t)
  const start = await f.tool('start', { title: 'large', workflow_id: 'wf_summary' })
  const long = '记录abc'.repeat(2500)
  await f.tool('step_done', { ...start, request_id: 'report', summary: 'collected', outputs: { titles: [long] } })
  const task_id = start.task_id
  const next = await f.tool('next', { task_id })
  assert.ok(estimateTokens(next.markdown) <= 1200)
  assert.ok(next.omitted > 0)
  assert.match(next.markdown, /out:n_list/)
  let offset: number | null = 0
  let contents = ''
  while (offset !== null) {
    const page: Record<string, any> = await f.tool('next', { task_id, evidence_ref: 'out:n_list', offset })
    contents += page.text
    offset = page.next_offset
  }
  assert.equal(JSON.parse(contents).titles[0], long)
  const other = await f.tool('start', { title: 'other' })
  await f.tool('next', { task_id: other.task_id, evidence_ref: 'out:n_list' }, true)
})

test('necessary guardrails never silently disappear under a context budget', async t => {
  const f = await isolatedDaemon(t)
  const template = (await f.api('workflows')).workflows[0].parsed
  template.id = 'long_constraints'
  template.global_constraints = ['必须核对'.repeat(1000)]
  await f.api('workflows', { parsed: template })
  const task = await f.tool('start', { title: 'stop', workflow_id: template.id, inputs: { folder: f.root } })
  assert.equal(task.execution_blocked, true)
  await f.tool('step_done', { ...task, request_id: 'attempt', summary: 'attempt' }, true)
  assert.equal(f.daemon().store.getTask(task.task_id)?.revision, 0)
})

test('SSE replays missed messages, and resets on overflow, new process or future cursor', () => {
  const bus = new SseBus(0, 2)
  for (let i = 0; i < 3; i++) bus.emit('task:updated', { i })
  const frames = (last: number, stream: string = bus.streamId) => {
    const req = Object.assign(new EventEmitter(), { headers: {} })
    const result: any[] = []
    const response = { writeHead() {}, write(frame: string) {
      assert.ok(!frame.includes('\nevent:'))
      result.push(JSON.parse(frame.split('data: ')[1]))
    } }
    try { bus.handleSubscribe(req as IncomingMessage, response as unknown as ServerResponse, last, stream) }
    finally { req.emit('close') }
    return result
  }
  assert.deepEqual(frames(1).filter(e => e.type === 'task:updated').map(e => e.seq), [2, 3])
  for (const events of [frames(0), frames(30), frames(3, 'old')]) {
    assert.equal(events[0].type, 'sync:resync_required')
    assert.equal(events[0].stream_id, bus.streamId)
  }
})

test('full sandbox demonstration exercises gates and cleanup without creating real tasks or notes', async t => {
  const f = await isolatedDaemon(t)
  let demo = await f.api('demo', {})
  const url = 'demo/' + demo.id
  for (const step of [0, 1, 2, 3, 4]) {
    if (step === 2) assert.match(demo.instruction, /B 章的运行示例待复核/)
    if (step === 3) assert.equal(demo.status, 'needs_you')
    if (step === 4) assert.match(demo.preview, /清单检查/)
    demo = await f.api(url, { step, request_id: demo.request_id })
  }
  assert.equal(demo.status, 'completed')
  await f.api(url, undefined, 'DELETE')
  await f.api(url, undefined, 'GET', 404)
  assert.deepEqual(f.daemon().store.listTasks(), [])
  assert.deepEqual(f.daemon().store.listKbDocuments(), [])
})
