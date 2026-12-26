import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkflowSchema } from '../shared/schemas.js'
import type { DecisionTicket, VaultConfig } from '../shared/types.js'
import { AetherStore, genId, nowIso } from './db/store.js'
import { CommandError } from './db/requests.js'
import { WorkflowEngine } from './graph/engine.js'
import { SerialWriteQueue } from './sync/write-queue.js'
import { applyProposalWriteback, previewProposalWriteback, type WritebackPreview } from './vault/writeback.js'

// Only the bundled example is executable. No user templates, vaults, shell commands,
// credentials, models, real projects or session transcripts enter this workspace.
export class ReviewDemo {
  readonly id = genId('demo')
  readonly root = mkdtempSync(join(tmpdir(), 'aether-demo-'))
  private readonly db = join(this.root, 'demo.sqlite')
  private store = new AetherStore(this.db)
  private engine = new WorkflowEngine(this.store, '')
  private readonly taskId: string
  private readonly vault: VaultConfig = {
    id: 'example', name: '演示', root_path: join(this.root, 'notes'), include_dirs: [], exclude_patterns: [],
  }
  private approval?: DecisionTicket
  private preview?: WritebackPreview
  private step = 0
  private busy = false

  constructor() {
    mkdirSync(this.vault.root_path)
    writeFileSync(join(this.root, 'guide.md'), '# 安装指南\n## A\n阅读说明\n## B\n运行示例\n')
    this.manifest([])
    const parsed = WorkflowSchema.parse({
      id: 'demo_review', name: '安装指南评审', entry_node: 'manifest',
      nodes: [
        { id: 'manifest', name: '核对清单', action: '检查清单是否包含文件', guard: { checks: [
          { id: 'files', kind: 'json_fields', path: join(this.root, 'manifest.json'), non_empty_paths: ['files'] },
        ] } },
        { id: 'review', name: '核对两章', action: '根据上次笔记继续第二章。', outputs: ['report'], guard: { checkpoint: 'human' } },
      ],
      edges: [{ from: 'manifest', to: 'review' }],
    })
    this.store.upsertWorkflow({
      id: parsed.id, name: parsed.name, summary: '', file_path: '', file_hash: 'demo',
      raw_yaml: '', parsed, updated_at: nowIso(),
    })
    this.taskId = this.engine.startTask({ title: parsed.name, workflowId: parsed.id }).task.id
    if (this.submit('首次检查').status !== 'check_failed') throw new Error('示例校验未按预期拦截。')
  }

  private manifest(files: string[]) {
    writeFileSync(join(this.root, 'manifest.json'), JSON.stringify({ files }))
  }

  private submit(summary: string, outputs?: Record<string, string>) {
    const task = this.store.getTask(this.taskId)!
    return this.engine.completeStep({
      taskId: task.id, request_id: genId('demo'), expected_revision: task.revision, attempt: task.attempt,
      node_id: task.current_node_id, summary, outputs,
    })
  }

  state() {
    const task = this.store.getTask(this.taskId)!
    return {
      id: this.id, step: this.step, status: task.status,
      instruction: this.step === 2 ? this.engine.getNextBrief(task.id).brief?.markdown : undefined,
      preview: this.step === 4 ? this.preview?.unified_diff : undefined,
      request_id: this.step === 3 ? this.approval?.request_id : this.step === 4 ? this.preview?.request_id : undefined,
    }
  }

  async advance(step: number, requestId?: string) {
    if (this.busy || this.step !== step || this.step >= 5 || this.state().request_id !== requestId) {
      throw new CommandError('STALE_DEMO', '示例已推进，请重新打开。')
    }
    this.busy = true
    try {
      if (step === 0) {
        this.manifest(['guide.md'])
        this.submit('清单已通过')
        this.engine.addNote({ taskId: this.taskId, text: 'A 章已核对。B 章的运行示例待复核。' })
      } else if (step === 1) {
        this.store.close()
        this.store = new AetherStore(this.db)
        this.engine = new WorkflowEngine(this.store, '')
      } else if (step === 2) {
        const report = this.submit('安装指南评审完成', { report: '两章均已核对，未修改原文。' })
        this.approval = this.engine.reviewTask(report.task)
      } else if (step === 3) {
        this.engine.humanApproveTask(this.taskId, 'human_web', '接受演示报告', this.approval!)
        const proposal = this.store.createProposal({
          id: 'prop_example', task_id: this.taskId, workflow_id: 'demo_review', node_id: 'review', baseline_id: null,
          title: '清单检查', target_heading: null, target_rel_path: 'review.md', vault_id: this.vault.id,
          proposed_markdown: '评审前先核对清单中是否存在待审文件。', action_type: 'new_doc',
          evidence_summary: '清单缺项演练', base_file_hash: null, trigger_text: null,
          created_at: nowIso(), reviewed_at: null, status: 'pending',
        })
        this.preview = previewProposalWriteback(this.vault, proposal, {}, this.store)
      } else {
        await applyProposalWriteback({ store: this.store, vault: this.vault, writeQueue: new SerialWriteQueue(),
          proposalId: 'prop_example', requestId: requestId!, expectedBaseHash: null })
      }
      this.step++
      return this.state()
    } finally { this.busy = false }
  }

  close() {
    this.store.close()
    rmSync(this.root, { recursive: true, force: true })
  }
}

export class DemoSessions {
  private readonly sessions = new Map<string, { demo: ReviewDemo; timer: NodeJS.Timeout }>()

  start() {
    if (this.sessions.size >= 8) throw new Error('请先清理旧演示。')
    const demo = new ReviewDemo()
    const timer = setTimeout(() => this.remove(demo.id), 30 * 60_000).unref()
    this.sessions.set(demo.id, { demo, timer })
    return demo.state()
  }

  get(id: string) {
    const session = this.sessions.get(id)
    if (!session) throw new CommandError('DEMO_EXPIRED', '示例已清理，请重新体验。', 404)
    return session.demo
  }

  remove(id: string) {
    const session = this.sessions.get(id)
    if (session) {
      clearTimeout(session.timer)
      session.demo.close()
      this.sessions.delete(id)
    }
  }

  close() { for (const id of this.sessions.keys()) this.remove(id) }
}
