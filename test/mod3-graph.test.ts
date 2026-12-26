import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import YAML from 'yaml'
import { ensureAetherDirs, resolveAetherPaths } from '../src/server/config.js'
import { AetherStore } from '../src/server/db/store.js'
import { WorkflowEngine } from '../src/server/graph/engine.js'
import { diffShadowSnapshots, restoreShadowSnapshot } from '../src/server/graph/git-snapshot.js'
import { GraphConfigLoader } from '../src/server/graph/loader.js'
import { SecretRedactor } from '../src/server/security/redactor.js'
import { SerialWriteQueue } from '../src/server/sync/write-queue.js'

test('Saving a merged baseline keeps local overrides and secrets out of the public YAML', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aether-private-'))
  const paths = resolveAetherPaths(tmp)
  ensureAetherDirs(paths)
  const store = new AetherStore(paths.dbPath)
  try {
    const publicPath = join(paths.baselinesDir, 'demo.yaml')
    const localPath = join(paths.baselinesDir, 'demo.local.yml')
    const local = YAML.stringify({
      paths: { code_root: 'local-only', notes: 'local-notes' },
      vars: { nested: { value: 'local-field' } },
      assets: { git_repos: [{ id: 'personal', path: 'local-repo' }] },
      secrets: { pin: '123' },
    })
    writeFileSync(publicPath, YAML.stringify({ id: 'demo', name: 'Demo', paths: { code_root: '' } }))
    writeFileSync(localPath, local)
    const loader = new GraphConfigLoader(paths, store, new SerialWriteQueue())
    loader.syncBaselinesDir()
    const merged = store.getBaseline('demo')!.merged
    assert.equal(merged.paths?.code_root, 'local-only')
    assert.equal(merged.secrets, undefined)
    await loader.saveBaselineYaml({ ...merged, description: 'Updated', paths: { ...merged.paths, docs: 'docs' } })
    const raw = readFileSync(publicPath, 'utf8')
    assert.doesNotMatch(raw, /local-|personal|secrets/)
    assert.deepEqual(YAML.parse(raw).paths, { code_root: '', docs: 'docs' })
    assert.equal(YAML.parse(raw).description, 'Updated')
    assert.equal(readFileSync(localPath, 'utf8'), local)
    await assert.rejects(
      loader.saveBaselineYaml('demo', 'id: demo\nname: Demo\nsecrets:\n  pin: "123"\n'),
      /\.local\.yaml/,
    )
    assert.equal(readFileSync(publicPath, 'utf8'), raw)
    await assert.rejects(loader.saveBaselineYaml({ id: 'demo.local', name: 'Demo' }), /\.local/)
    assert.equal(readFileSync(localPath, 'utf8'), local)
  } finally {
    store.close()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('Module 3: Seed wf_review workflow state machine, checks, fanout, loop breaker & shadow git snapshots', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aether-m3-'))
  try {
    const paths = resolveAetherPaths(join(tmp, 'aether-home'))
    ensureAetherDirs(paths)

    // Copy real seed files into temporary Aether home
    const repoRoot = resolve(import.meta.dirname, '..')
    copyFileSync(
      join(repoRoot, 'seeds', 'workflows', 'wf_review.yaml'),
      join(paths.workflowsDir, 'wf_review.yaml'),
    )
    copyFileSync(
      join(repoRoot, 'seeds', 'workflows', 'wf_summary.yaml'),
      join(paths.workflowsDir, 'wf_summary.yaml'),
    )
    copyFileSync(join(repoRoot, 'seeds', 'baselines', 'demo.yaml'), join(paths.baselinesDir, 'demo.yaml'))
    writeFileSync(
      join(paths.baselinesDir, 'demo.local.yaml'),
      'secrets:\n  test_secret: "TestOnlyValue9988"\n',
      'utf8',
    )

    const store = new AetherStore(paths.dbPath, new SecretRedactor())
    const writeQueue = new SerialWriteQueue()
    const loader = new GraphConfigLoader(paths, store, writeQueue)
    const loaded = loader.syncAllFromDisk()
    assert.equal(loaded.workflows, 2)
    assert.equal(loaded.baselines, 1)

    const engine = new WorkflowEngine(store, 'http://127.0.0.1:7520')

    const complete = (step: Omit<Parameters<typeof engine.completeStep>[0], 'request_id' | 'node_id' | 'expected_revision' | 'attempt'>) => {
      const current = store.getTask(step.taskId)!
      return engine.completeStep({
        ...step, request_id: randomUUID(), expected_revision: current.revision,
        node_id: current.current_node_id, attempt: current.attempt,
      })
    }

    // Start wf_review
    const started = engine.startTask({
      title: '评审示例文档 TestOnlyValue9988',
      workflowId: 'wf_review',
      baselineId: 'demo',
      inputs: { folder: '/tmp/mock-issue' },
      source: 'cursor',
    })
    assert.equal(started.task.current_node_id, 'n_manifest')
    assert.ok(started.brief!.markdown.includes('每条建议都需指明文档章节'))
    assert.ok(!started.brief!.markdown.includes('TestOnlyValue9988'))

    // Attempt step_done on n_manifest BEFORE creating manifest.json -> check1 fails, check2 marked 'not_run'!
    const issueDir = join(tmp, 'issue-01')
    mkdirSync(issueDir, { recursive: true })
    const failRes = complete({
      taskId: started.task.id,
      summary: 'Checked manifest',
      outputs: { folder: issueDir },
    })
    assert.equal(failRes.status, 'check_failed')
    assert.equal(failRes.checks[0].status, 'fail')
    assert.equal(failRes.checks[1].status, 'not_run', 'Dependent JSON check must be marked not_run when file is missing')

    // Create valid manifest.json -> advances to n_sections
    writeFileSync(
      join(issueDir, 'manifest.json'),
      JSON.stringify({ files: ['app.txt'] }),
      'utf8',
    )
    const step1 = complete({
      taskId: started.task.id,
      summary: 'Manifest checked',
      outputs: { folder: issueDir },
    })
    assert.equal(step1.status, 'advanced')
    assert.equal(step1.task.current_node_id, 'n_sections')

    // Complete n_sections with outcome 'ready' and 2 sections -> jumps directly to n_review
    writeFileSync(join(issueDir, 'sections.json'), JSON.stringify({ sections: ['C1', 'C2'] }), 'utf8')
    const step2 = complete({
      taskId: started.task.id,
      summary: 'Read sections C1, C2',
      outcome: 'ready',
      outputs: {
        section_ids: ['C1', 'C2'],
      },
    })
    assert.equal(step2.status, 'advanced')
    assert.equal(step2.task.current_node_id, 'n_review')
    assert.deepEqual(step2.brief!.resolved_fanout_items, ['C1', 'C2'])

    // Test fanout missing item C2 -> rejected with fanout_invalid
    const badFanout = complete({
      taskId: started.task.id,
      summary: 'Partial fanout',
      subItems: [{ item_id: 'C1', status: 'done', finding: 'Matched #1' }],
    })
    assert.equal(badFanout.status, 'fanout_invalid')
    assert.ok(badFanout.error_detail!.includes('C2'))

    // Complete n_review properly with both C1 & C2 -> advances to n_check
    const step3 = complete({
      taskId: started.task.id,
      summary: 'Matched all sections',
      subItems: [
        { item_id: 'C1', status: 'done', finding: 'Hit #1' },
        { item_id: 'C2', status: 'skipped', finding: '', reason: 'Duplicate of C1' },
      ],
    })
    assert.equal(step3.status, 'advanced')
    assert.equal(step3.task.current_node_id, 'n_check')

    // Trigger backtrack edge n_check -> n_clarify repeatedly to verify loop circuit breaker!
    const btSubItems = [
      { item_id: 'C1', status: 'done' as const, finding: 'Needs clarification' },
      { item_id: 'C2', status: 'done' as const, finding: 'Needs clarification' },
    ]
    // Backtrack #1 (allowed, max_triggers = 2)
    const bt1 = complete({
      taskId: started.task.id,
      summary: 'Backtrack 1',
      outcome: 'revisit',
      subItems: btSubItems,
    })
    assert.equal(bt1.status, 'advanced')
    assert.equal(bt1.task.current_node_id, 'n_clarify')

    // Move n_clarify -> n_review -> n_check (#2 visit)
    complete({ taskId: started.task.id, summary: 'Clarification 1' })
    complete({ taskId: started.task.id, summary: 'Match 2', subItems: btSubItems })

    // Backtrack #2 (allowed)
    const bt2 = complete({
      taskId: started.task.id,
      summary: 'Backtrack 2',
      outcome: 'revisit',
      subItems: btSubItems,
    })
    assert.equal(bt2.status, 'advanced')

    // Move n_clarify -> n_review (3rd visit) -> n_check (3rd visit)
    complete({ taskId: started.task.id, summary: 'Clarification 2' })
    complete({ taskId: started.task.id, summary: 'Match 3', subItems: btSubItems })

    // Backtrack #3 -> exceeds max_triggers=2 AND max_node_visits=3 -> MUST trip circuit breaker into needs_you!
    const bt3 = complete({
      taskId: started.task.id,
      summary: 'Backtrack 3 infinite loop attempt',
      outcome: 'revisit',
      subItems: btSubItems,
    })
    assert.equal(bt3.status, 'needs_you')
    assert.ok(bt3.wait_reason!.startsWith('exceeded_loop_limit:'))

    // Test human approval grants quota, or let's test normal completion on a Mutating Git Snapshot workflow!
    const gitDir = join(tmp, 'mock-repo')
    mkdirSync(gitDir, { recursive: true })
    execFileSync('git', ['init'], { cwd: gitDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: gitDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: gitDir, stdio: 'ignore' })
    writeFileSync(join(gitDir, 'app.kt'), 'fun main() = println("v1")\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: gitDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: gitDir, stdio: 'ignore' })

    await loader.saveBaselineYaml(
      'mock-bl',
      `id: mock-bl\nname: Mock Repo\npaths:\n  code_root: "${gitDir}"\n`,
    )
    await loader.saveWorkflowYaml({
      id: 'wf_fix',
      name: 'Mutating Fix Flow',
      summary: '',
      entry_node: 'n_edit',
      limits: { max_node_visits: 3, max_backtracks_per_edge: 2 },
      inputs: [],
      global_constraints: [],
      nodes: [
        {
          id: 'n_edit',
          name: 'Edit Code',
          permission: 'mutating',
          action: 'Modify app.kt',
          baseline_keys: ['paths.code_root'],
          knowledge: [],
          outputs: [],
          guard: { checkpoint: 'human', checks: [] },
        },
      ],
      edges: [],
    })

    // Verify non_destructive policy blocks mutating node immediately at start
    const cronStart = engine.startTask({
      title: 'Cron mutating attempt',
      workflowId: 'wf_fix',
      baselineId: 'mock-bl',
      policy: 'non_destructive',
      source: 'cron:nightly',
    })
    assert.equal(cronStart.gated, true)
    assert.equal(cronStart.task.status, 'needs_you')

    // Interactive mutating task captures before & after shadow git snapshots without altering HEAD/log
    const fixTask = engine.startTask({
      title: 'Interactive code fix',
      workflowId: 'wf_fix',
      baselineId: 'mock-bl',
      policy: 'interactive',
    })
    writeFileSync(join(gitDir, 'app.kt'), 'fun main() = println("v2-fixed")\n', 'utf8')
    const gatedDone = complete({
      taskId: fixTask.task.id,
      summary: 'Updated to v2-fixed',
    })
    assert.equal(gatedDone.status, 'needs_you')
    assert.ok(gatedDone.wait_reason!.startsWith('human_checkpoint:'))

    const snaps = store.listGitSnapshots(fixTask.task.id)
    assert.equal(snaps.length, 2)
    const patch = diffShadowSnapshots(gitDir, snaps[0].commit_sha, snaps[1].commit_sha)
    assert.ok(patch.includes('+fun main() = println("v2-fixed")'))

    // Verify git log still has only 1 commit ("init")
    const commitCount = execFileSync('git', ['rev-list', '--count', 'HEAD'], {
      cwd: gitDir,
      encoding: 'utf8',
    }).trim()
    assert.equal(commitCount, '1')

    // A preview must never overwrite local changes.
    assert.throws(() => restoreShadowSnapshot(gitDir, snaps[0].commit_sha), /SNAPSHOT_READ_ONLY/)
    assert.ok(readFileSync(join(gitDir, 'app.kt'), 'utf8').includes('v2-fixed'))

    // Human approve finishes the workflow
    const approved = engine.humanApproveTask(fixTask.task.id, 'human_cli', 'LGTM', engine.reviewTask(gatedDone.task))
    assert.equal(approved.completed, true)
    assert.equal(approved.task.status, 'completed')

    store.close()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
