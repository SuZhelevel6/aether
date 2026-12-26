// Run with node --import tsx scripts/review-baseline.ts. This reports observations,
// not assertions that the current behavior is desirable. All inputs are synthetic.
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CommandError } from '../src/server/db/requests.js'
import { AetherStore, nowIso } from '../src/server/db/store.js'
import { WorkflowEngine } from '../src/server/graph/engine.js'
import { SerialWriteQueue, sha256Text } from '../src/server/sync/write-queue.js'
import { applyProposalWriteback, previewProposalWriteback } from '../src/server/vault/writeback.js'
import { WorkflowSchema } from '../src/shared/schemas.js'
import type { WorkflowDef } from '../src/shared/types.js'

const store = new AetherStore(':memory:')
const root = mkdtempSync(join(tmpdir(), 'aether-review-'))
const engine = new WorkflowEngine(store, 'http://127.0.0.1')
const observed: Record<string, unknown> = {}

function register(id: string, nodes: unknown[], edges: WorkflowDef['edges']) {
  const parsed = WorkflowSchema.parse({ id, name: 'Review', entry_node: 'a', nodes, edges })
  const raw = JSON.stringify(parsed)
  store.upsertWorkflow({
    id, name: parsed.name, summary: '', file_path: join(root, id + '.yaml'),
    file_hash: sha256Text(raw), raw_yaml: raw, parsed, updated_at: nowIso(),
  })
}

const start = (workflowId?: string, dependsOn?: string[]) =>
  engine.startTask({ title: 'Review', workflowId, dependsOn }).task

function binding(taskId: string) {
  const task = store.getTask(taskId)!
  return { taskId, request_id: randomUUID(), expected_revision: task.revision, node_id: task.current_node_id, attempt: task.attempt }
}

function observe(fn: () => unknown) {
  try { return fn() } catch (err) {
    if (err instanceof CommandError) return err.code
    throw err
  }
}

try {
  const a = { id: 'a', name: 'Collect', action: 'Collect evidence', outputs: ['links'] }
  const b = { id: 'b', name: 'Review', action: 'Review evidence', guard: { checkpoint: 'human' } }
  const edges = [{ from: 'a', to: 'b' }]
  register('review', [a, b], edges)

  const request = { ...binding(start('review').id), summary: 'Collected', outputs: { links: ['sample'] } }
  observed.repeatedSubmit = [1, 2].map(() => {
    const result = engine.completeStep(request)
    return [result.status, result.task.current_node_id]
  })

  const task = start('review')
  observed.missingDeclaredOutput = observe(() => engine.completeStep({ ...binding(task.id), summary: 'No links' }).status)
  const wait = start('review', [start().id])
  observed.dependency = [wait.status, observe(() => engine.completeStep({ ...binding(wait.id), summary: 'Early' }).status)]

  const free = start()
  engine.addNote({ taskId: free.id, text: 'Return here' })
  observed.freeformHasResumeBrief = Boolean(engine.getNextBrief(free.id).brief)

  const existing = start('review')
  register('review', [{ ...a, action: 'Revised instruction' }, b], edges)
  observed.activeTaskReadsNewInstructions =
    engine.getNextBrief(existing.id).brief?.markdown.includes('Revised instruction')

  register('branch', [a, b, { ...b, id: 'c' }], [
    { from: 'a', to: 'b', when: 'accept' }, { from: 'a', to: 'c', when: 'revise' },
  ])
  observed.unknownOutcomeTarget = observe(() => engine.completeStep({
    ...binding(start('branch').id), outputs: { links: ['sample'] }, summary: 'Unknown', outcome: 'undecided',
  }).task.current_node_id)

  register('check', [{ ...a, guard: { checks: [
    { id: 'artifact', kind: 'file_exists', path: join(root, 'missing.txt') },
  ] } }, b], edges)
  const checked = start('check')
  const failed = engine.completeStep({ ...binding(checked.id), summary: 'Try', outputs: { links: ['draft-only'] } })
  const resumed = engine.getNextBrief(checked.id).brief?.markdown ?? ''
  observed.failedOutput = { result: failed.status, inCompletedSection: /已完成节点产出[^]*draft-only/.test(resumed) }

  observed.briefGrowth = [0, 1000, 10000].map((characters) => {
    const taskId = start('review').id
    const result = engine.completeStep({ ...binding(taskId), summary: 'Collect', outputs: { links: ['x'.repeat(characters)] } })
    const brief = engine.getNextBrief(taskId).brief
    return { characters, next: result.brief?.estimated_tokens, resume: brief?.estimated_tokens, length: brief?.markdown.length }
  })

  const vault = { id: 'main', name: 'Review', root_path: root, include_dirs: [], exclude_patterns: [] }
  const proposal = store.createProposal({
    id: 'prop_review', task_id: null, workflow_id: null, node_id: null, baseline_id: null, title: 'Draft',
    action_type: 'new_doc', vault_id: vault.id, target_rel_path: 'draft.md', target_heading: null,
    proposed_markdown: 'Generated text', trigger_text: null, evidence_summary: 'Synthetic case',
    base_file_hash: null, status: 'pending', created_at: nowIso(), reviewed_at: null,
  })
  const preview = previewProposalWriteback(vault, proposal, {}, store)
  const file = join(root, 'draft.md')
  writeFileSync(file, 'Human text', { flag: 'wx' })
  try {
    await applyProposalWriteback({
      vault, store, writeQueue: new SerialWriteQueue(), proposalId: proposal.id, requestId: preview.request_id, expectedBaseHash: preview.current_hash,
    })
    observed.newFileConflict = 'write_accepted'
  } catch (err) {
    observed.newFileConflict = (err as Error).name
  }
  observed.humanTextPreserved = readFileSync(file, 'utf8').includes('Human text')
  console.log(JSON.stringify(observed, null, 2))
} finally {
  store.close()
  rmSync(root, { recursive: true, force: true })
}
