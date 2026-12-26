import type {
  BaselineDef,
  BaselineRecord,
  DecisionTicket,
  PendingDecision,
  Permissions,
  StepBinding,
  SubItemResult,
  SynthesizedBrief,
  TaskPolicy,
  TaskRecord,
  WorkflowDef,
  WorkflowEdgeDef,
  WorkflowNodeDef,
  WorkflowRecord,
} from '../../shared/types.js'
import type { AetherStore } from '../db/store.js'
import { CommandError, CommandRequest, issueReview, requireReview } from '../db/requests.js'
import { genId, nowIso } from '../db/store.js'
import { type EvaluatedCheck, runNodeArtifactChecks, validateFanoutSubItems, isNonEmptyValue } from './checker.js'
import { assertExecutableWorkflow } from './validation.js'
import { captureShadowGitSnapshot } from './git-snapshot.js'
import { synthesizeFreeformBrief, synthesizeNodeBrief } from './synthesizer.js'

export interface StepDoneOutcome {
  status: 'advanced' | 'completed' | 'check_failed' | 'fanout_invalid' | 'needs_you'
  task: TaskRecord
  brief?: SynthesizedBrief
  checks: EvaluatedCheck[]
  wait_reason?: string
  approval_url?: string
  cli_hint?: string
  error_detail?: string
}

export interface StepCommand extends StepBinding {
  taskId: string
  summary: string
  outputs?: Record<string, unknown>
  outcome?: string
  subItems?: SubItemResult[]
}

interface Submission {
  actor: Actor | 'agent'
  params: StepCommand
  task: TaskRecord
  workflow: WorkflowRecord | null
  baseline: BaselineRecord | null
  edge: WorkflowEdgeDef | null
  draft: Record<string, unknown>
  fanout: ReturnType<typeof validateFanoutSubItems> | null
  external: boolean
}

type Transition = Parameters<AetherStore['transitionTaskAtomically']>[0]
type Progress = Pick<Transition, 'status' | 'pending' | 'waitReason' | 'currentNodeId' | 'outputs' | 'visitCounts' | 'nextAttempt'>
type Actor = 'human_web' | 'human_cli'
type DecisionResult = { task: TaskRecord; completed: boolean }

function requireActive(task: TaskRecord) {
  if (task.status === 'completed' || task.status === 'cancelled') {
    throw new CommandError('TERMINAL_TASK', '任务已结束。')
  }
  if (task.status === 'blocked') throw new CommandError('BLOCKED_TASK', '依赖或外部条件尚未解除。')
  if (task.status === 'needs_you') throw new CommandError('DECISION_REQUIRED', '请先完成人工审批。')
}

function selectEdge(wf: WorkflowDef, nodeId: string, outcome?: string): WorkflowEdgeDef | null {
  const edges = wf.edges.filter(e => e.from === nodeId)
  if (!edges.length && outcome === undefined) return null
  const candidates = outcome !== undefined
    ? edges.filter(e => e.when === outcome)
    : edges.filter(e => e.default || (!e.when && !e.backtrack))
  if (candidates.length !== 1) {
    const choices = edges.flatMap(e => e.when ? [e.when] : [])
    throw new CommandError('INVALID_OUTCOME', '分支缺失、不匹配或不唯一。可选项 ' + choices.join(', '), 422)
  }
  return candidates[0]
}

export class WorkflowEngine {
  constructor(
    private readonly store: AetherStore,
    public baseUrl: string,
    private readonly onTaskUpdated?: (task: TaskRecord, eventSeq: number) => void,
    private readonly onHeadlessResumeReady?: (task: TaskRecord) => void,
    private readonly permissions?: Permissions,
  ) {}

  startTask(params: {
    title: string
    workflowId?: string
    baselineId?: string
    inputs?: Record<string, string>
    dependsOn?: string[]
    policy?: TaskPolicy
    source?: string
  }): { task: TaskRecord; brief?: SynthesizedBrief; gated?: boolean; approvalUrl?: string } {
    if (params.baselineId && !this.store.getBaseline(params.baselineId)) throw new CommandError('BASELINE_MISSING', '项目设置不存在。', 400)
    const now = nowIso()
    const taskId = genId('tsk')
    const dependsOn = params.dependsOn ?? []
    const unresolvedDeps = dependsOn.filter((depId) => this.store.getTask(depId)?.status !== 'completed')

    if (!params.workflowId) {
      // Freeform task mode
      const status = unresolvedDeps.length > 0 ? 'blocked' : 'running'
      const waitReason = unresolvedDeps.length > 0 ? `depends_on:${unresolvedDeps.join(',')}` : null
      const { task, eventSeq } = this.store.createTaskWithEvent(
        {
          id: taskId,
          title: params.title,
          mode: 'freeform',
          workflow_id: null,
          baseline_id: params.baselineId ?? null,
          status,
          wait_reason: waitReason,
          policy: params.policy ?? 'interactive',
          current_node_id: null,
          inputs: params.inputs ?? {},
          outputs: {},
          visit_counts: { nodes: {}, edges: {} },
          depends_on: dependsOn,
          source: params.source ?? 'manual',
          created_at: now,
          updated_at: now,
        },
        'task_created',
        { mode: 'freeform' },
        'agent',
      )
      this.onTaskUpdated?.(task, eventSeq)
      return { task, brief: status === 'running' ? synthesizeFreeformBrief(this.store, task) : undefined }
    }

    const wfRec = this.store.getWorkflow(params.workflowId)
    if (!wfRec) throw new Error(`未知母图 workflow_id: ${params.workflowId}`)
    const wf = wfRec.parsed
    assertExecutableWorkflow(wf)

    const blRec = params.baselineId ? this.store.getBaseline(params.baselineId) : null
    if (params.baselineId && !blRec) {
      throw new Error(`未知基线 baseline_id: ${params.baselineId}`)
    }

    const entryNode = wf.nodes.find((n) => n.id === wf.entry_node)
    if (!entryNode) throw new CommandError('INVALID_WORKFLOW', '流程入口不存在。', 422)
    const policy: TaskPolicy = params.policy ?? 'interactive'

    // Check required inputs
    const mergedInputs: Record<string, string> = {}
    for (const inp of wf.inputs) {
      const provided = params.inputs?.[inp.key]
      if (provided !== undefined && String(provided).trim() !== '') {
        mergedInputs[inp.key] = String(provided)
      } else if (inp.default !== undefined) {
        mergedInputs[inp.key] = inp.default
      } else if (inp.required) {
        throw new Error(`启动母图 ${wf.id} 缺少必填输入参数: ${inp.key} (${inp.description ?? ''})`)
      }
    }
    for (const [k, v] of Object.entries(params.inputs ?? {})) {
      if (!(k in mergedInputs)) mergedInputs[k] = String(v)
    }

    let initialStatus: TaskRecord['status'] = 'running'
    let waitReason: string | null = null

    if (unresolvedDeps.length > 0) {
      initialStatus = 'blocked'
      waitReason = `depends_on:${unresolvedDeps.join(',')}`
    } else if (policy === 'non_destructive' && entryNode.permission === 'mutating') {
      initialStatus = 'needs_you'
      waitReason = `non_destructive_mutating_node:${entryNode.id}`
    }

    const { task, eventSeq } = this.store.createTaskWithEvent(
      {
        id: taskId,
        title: params.title,
        mode: 'workflow',
        workflow_id: wf.id,
        baseline_id: blRec?.id ?? null,
        status: initialStatus,
        pending: initialStatus === 'needs_you'
          ? { kind: 'write', workflow_hash: wfRec.file_hash, baseline_hash: blRec?.file_hash ?? null }
          : null,
        wait_reason: waitReason,
        policy,
        current_node_id: entryNode.id,
        inputs: mergedInputs,
        outputs: {},
        visit_counts: {
          nodes: initialStatus === 'running' ? { [entryNode.id]: 1 } : {},
          edges: {},
        },
        depends_on: dependsOn,
        source: params.source ?? 'manual',
        created_at: now,
        updated_at: now,
      },
      'task_created',
      { workflow_id: wf.id, entry_node: entryNode.id, status: initialStatus },
      'agent',
    )

    if (initialStatus === 'running') {
      this.maybeCaptureMutatingSnapshot(task, entryNode, blRec?.merged ?? null, 'before')
    }

    this.onTaskUpdated?.(task, eventSeq)

    if (initialStatus === 'needs_you') {
      return {
        task,
        gated: true,
        approvalUrl: `${this.baseUrl}/#workbench?task=${task.id}`,
      }
    }

    if (initialStatus === 'blocked') {
      return { task }
    }

    const brief = synthesizeNodeBrief({
      store: this.store,
      workflow: wf,
      node: entryNode,
      baseline: blRec?.merged ?? null,
      task,
    })
    return { task, brief }
  }

  getNextBrief(taskId?: string): {
    task: TaskRecord
    brief?: SynthesizedBrief
    approval_url?: string
    cli_hint?: string
  } {
    let task: TaskRecord | null = null
    if (taskId) {
      task = this.store.getTask(taskId)
      if (!task) throw new Error(`任务不存在: ${taskId}`)
    } else {
      const candidates = this.store.listTasks({ includeCompleted: false })
      if (candidates.length > 1) throw new CommandError('TASK_ID_REQUIRED', '有多个进行中任务，请指定 task_id。', 400)
      task = candidates[0] ?? null
      if (!task) throw new Error('当前没有可推进的活跃任务')
    }

    if (task.status === 'needs_you') {
      return {
        task,
        approval_url: `${this.baseUrl}/#workbench?task=${task.id}`,
        cli_hint: `aether approve ${task.id}`,
      }
    }

    if (task.status !== 'ready' && task.status !== 'running') return { task }

    if (task.mode === 'freeform') return { task, brief: synthesizeFreeformBrief(this.store, task) }

    const wf = this.store.taskWorkflow(task)?.parsed
    if (!wf) throw new CommandError('MIGRATION_REQUIRED', '原任务缺少流程版本，请在工作台审阅后重新绑定。')
    const node = wf.nodes.find((n) => n.id === task!.current_node_id)
    if (!node) throw new Error(`当前节点不存在: ${task.current_node_id}`)
    const bl = task.baseline_id ? this.store.getBaseline(task.baseline_id)?.merged : null
    this.checkWriteGrant(task, node)
    const events = this.store.listTaskEvents(task.id)

    const brief = synthesizeNodeBrief({
      store: this.store,
      workflow: wf,
      node,
      baseline: bl,
      task,
      includeResumeContext: true,
      events,
    })

    return { task, brief }
  }

  // A process may have exited after an external check but before its receipt.
  // An unknown effect is never replayed or declared successful.
  reconcileInterruptedChecks(): void {
    const abandoned = this.store.db.prepare(`SELECT r.subject, r.request_id, r.owner_pid
      FROM command_receipts r JOIN tasks t ON t.id = r.subject WHERE r.response_json IS NULL`).all()
    for (const row of abandoned) {
      try {
        process.kill(Number(row.owner_pid), 0)
        continue
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue
      }
      this.interruptCheck(String(row.subject), String(row.request_id))
    }
  }

  private interruptCheck(taskId: string, requestId: string) {
    this.store.tx(() => {
      const updated = this.store.db.prepare(`UPDATE command_receipts SET response_json = 'null', owner_pid = NULL
        WHERE subject = ? AND request_id = ? AND response_json IS NULL`).run(taskId, requestId)
      if (!updated.changes) return
      const current = this.readTask(taskId)
      if (current.status === 'running' || current.status === 'ready') {
        this.store.transitionTaskAtomically({
          taskId, expectedRevision: current.revision, status: 'needs_you', pending: { kind: 'interrupted' },
          waitReason: 'check_interrupted', eventType: 'check_interrupted', eventPayload: {}, actor: 'system',
        })
      }
    })
  }

  // A previously accepted grant is valid only for this node, this attempt
  // and these project/workflow definitions. A hot reload cannot broaden it.
  private checkWriteGrant(task: TaskRecord, node: WorkflowNodeDef): void {
    const live = task.workflow_id ? this.store.getWorkflow(task.workflow_id)?.parsed.nodes.find(n => n.id === node.id) : null
    if (live && ((node.permission !== 'mutating' && live.permission === 'mutating') ||
        (node.guard.checkpoint !== 'human' && live.guard.checkpoint === 'human'))) {
      throw new CommandError('REVIEW_REQUIRED', '当前模板收紧了权限，请先在工作台核对并切换版本。')
    }
    if (task.policy !== 'non_destructive' || node.permission !== 'mutating') return
    const approval = this.store.listTaskEvents(task.id).findLast(e =>
      e.event_type === 'human_approved' && e.node_id === node.id && e.payload.decision === 'write' &&
      e.payload.attempt === task.attempt,
    )
    const versions = this.versions(task)
    if (!approval || approval.payload.workflow_hash !== versions.workflow_hash ||
        approval.payload.baseline_hash !== versions.baseline_hash) {
      throw new CommandError('WRITE_REVIEW_REQUIRED', '写入授权缺失或已失效，请在新任务中重新授权。')
    }
  }

  private requireFreshWritePermission(task: TaskRecord, progress: Progress): Progress {
    if (!progress.nextAttempt || task.policy !== 'non_destructive' || !task.workflow_id ||
        (progress.status !== 'ready' && progress.status !== 'running')) return progress
    const target = progress.currentNodeId ?? task.current_node_id
    const node = this.store.taskWorkflow(task)?.parsed.nodes.find(n => n.id === target)
    if (node?.permission !== 'mutating') return progress
    return {
      ...progress, status: 'needs_you', waitReason: 'non_destructive_mutating_node:' + target,
      pending: { kind: 'write', ...this.versions(task) },
    }
  }

  private readTask(id: string): TaskRecord {
    const task = this.store.getTask(id)
    if (!task) throw new CommandError('TASK_NOT_FOUND', '任务不存在。', 404)
    return task
  }

  private versions(task: TaskRecord) {
    return {
      workflow_hash: task.workflow_id ? this.store.getWorkflow(task.workflow_id)?.file_hash ?? '' : '',
      baseline_hash: task.baseline_id ? this.store.getBaseline(task.baseline_id)?.file_hash ?? null : null,
    }
  }

  // A human accepting evidence still has to approve loop exceptions and writes separately.
  private progress(
    task: TaskRecord, wf: WorkflowDef, node: WorkflowNodeDef, edge: WorkflowEdgeDef | null,
    draft: Record<string, unknown>, summary: string, outcome?: string, approved?: 'checkpoint' | 'loop',
  ): Progress {
    const target = edge ? wf.nodes.find(n => n.id === edge.to) : null
    if (edge && !target) throw new CommandError('INVALID_WORKFLOW', '流程引用了不存在的节点。')
    const pause = (kind: 'checkpoint' | 'loop', reason: string): Progress => ({
      status: 'needs_you', waitReason: reason,
      pending: { kind, target: target?.id ?? null, draft, summary, outcome, ...this.versions(task) },
    })
    if (!approved && node.guard.checkpoint === 'human') {
      return pause('checkpoint', `human_checkpoint:${node.id}->${target?.id ?? '__COMPLETE__'}`)
    }
    const outputs = { ...task.outputs, [node.id]: draft }
    if (!target || !edge) return { status: 'completed', currentNodeId: null, waitReason: null, outputs }

    const visits = structuredClone(task.visit_counts)
    const key = `${edge.from}->${edge.to}:${edge.when ?? 'default'}`
    const crossings = (visits.edges[key] ?? 0) + 1
    const entries = (visits.nodes[target.id] ?? 0) + 1
    const max = (target.guard.max_visits ?? wf.limits.max_node_visits) + (visits.extra_node_quota?.[target.id] ?? 0)
    if (approved !== 'loop' && (entries > max ||
        (edge.backtrack && crossings > (edge.max_triggers ?? wf.limits.max_backtracks_per_edge)))) {
      return pause('loop', `exceeded_loop_limit:${node.id}->${target.id}`)
    }
    visits.edges[key] = crossings
    // Old accepted values stay in the event log. A backtrack also invalidates
    // downstream results that depended on the step now being repeated.
    const invalidated = new Set([target.id])
    for (const id of invalidated) {
      delete outputs[id]
      if (edge.backtrack) {
        for (const link of wf.edges) {
          if (link.from === id && !link.backtrack) invalidated.add(link.to)
        }
      }
    }
    const next = { currentNodeId: target.id, outputs, visitCounts: visits, nextAttempt: true }
    if (task.policy === 'non_destructive' && target.permission === 'mutating') {
      return {
        ...next, status: 'needs_you', waitReason: `non_destructive_mutating_node:${target.id}`,
        pending: { kind: 'write', ...this.versions(task) },
      }
    }
    visits.nodes[target.id] = entries
    return { ...next, status: approved ? 'ready' : 'running', waitReason: null }
  }

  completeStep(params: StepCommand, actor: Actor | 'agent' = 'agent'): StepDoneOutcome {
    const request = new CommandRequest(this.store, params.taskId, params.request_id, { operation: 'step', actor, params })
    const previous = request.replay<StepDoneOutcome>()
    if (previous) return previous
    const task = this.readTask(params.taskId)
    if (task.revision !== params.expected_revision || task.current_node_id !== params.node_id || task.attempt !== params.attempt) {
      throw new CommandError('STALE_STEP', '任务版本、节点或轮次已变，请调用 aether_next 重新核对。')
    }
    requireActive(task)
    if (!params.summary?.trim()) throw new CommandError('INVALID_SUMMARY', '请提交本步结论。', 422)
    const workflow = this.store.taskWorkflow(task)
    const wf = workflow?.parsed
    if (wf) assertExecutableWorkflow(wf)
    const node = wf?.nodes.find(n => n.id === task.current_node_id)
    if (task.mode === 'workflow' && !node) throw new CommandError('INVALID_WORKFLOW', '当前流程或节点已不存在。')
    const baseline = task.baseline_id ? this.store.getBaseline(task.baseline_id) : null
    if (task.baseline_id && !baseline) throw new CommandError('BASELINE_MISSING', '项目设置已不可用。')

    if (node) this.checkWriteGrant(task, node)
    if (this.getNextBrief(task.id).brief?.blocked) {
      throw new CommandError('BRIEF_TOO_LARGE', '必要约束无法完整显示，暂停执行。')
    }
    const draft: Record<string, unknown> = {
      ...params.outputs,
      ...(params.subItems ? { sub_items: params.subItems } : {}),
    }
    const missing = (node?.outputs ?? []).filter(key => !Object.hasOwn(draft, key) || !isNonEmptyValue(draft[key]))
    if (missing.length) throw new CommandError('INVALID_OUTPUT', '本次提交缺少有效产出 ' + missing.join(', '), 422)
    const edge = wf && node ? selectEdge(wf, node.id, params.outcome) : null
    const context = { inputs: task.inputs, baseline: baseline?.merged ?? null, out: task.outputs }
    const fanout = node ? validateFanoutSubItems(node, params.subItems, context) : null
    const valid = !fanout || fanout.valid
    const external = valid && !!node?.guard.checks.some(c => c.kind === 'command_exit_zero')
    // Commit an intent before starting a user-defined process. Never run a shell inside a SQLite transaction.
    if (external) {
      const raced = this.store.tx(() => {
        const replay = request.replay<StepDoneOutcome>()
        if (replay) return replay
        if (this.readTask(task.id).revision !== task.revision) throw new CommandError('STALE_STEP', '任务已更新。')
        request.reserve()
      })
      if (raced) return raced
    }
    try {
      return this.recordSubmission(request, { actor, params, task, workflow, baseline, edge, draft, fanout, external })
    } catch (err) {
      if (external) this.interruptCheck(task.id, request.id)
      throw err
    }
  }

  private recordSubmission(request: CommandRequest, submission: Submission): StepDoneOutcome {
    const { params, task, workflow, baseline, edge, draft, fanout, external } = submission
    const wf = workflow?.parsed
    const node = wf?.nodes.find(n => n.id === task.current_node_id)
    const valid = !fanout || fanout.valid
    const checks: EvaluatedCheck[] = []
    const context = { inputs: task.inputs, baseline: baseline?.merged ?? null, out: task.outputs }
    if (node && valid) {
      const out = { ...task.outputs, [node.id]: draft }
      checks.push(...this.store.redactor.redactValue(runNodeArtifactChecks(node.guard.checks, { ...context, out }, this.permissions)))
    }
    const failed = checks.filter(c => c.status !== 'pass')
    let eventSeq = 0
    const result = this.store.tx(() => {
      if (!external) {
        const replay = request.replay<StepDoneOutcome>()
        if (replay) return replay
        request.reserve()
      }
      if (this.store.taskWorkflow(task)?.file_hash !== workflow?.file_hash ||
          this.store.getBaseline(task.baseline_id ?? '')?.file_hash !== baseline?.file_hash) {
        throw new CommandError('CONTEXT_CHANGED', '执行期间配置发生变化，请重新核对。')
      }

      let progress: Progress
      let error: string | undefined
      let eventType: string
      if (!valid || failed.length) {
        const manual = fanout?.hasFailedItems
        error = !valid ? fanout!.errorMessage : '未通过校验 ' + failed.map(c => c.checkId + ':' + c.status).join(', ')
        progress = manual
          ? { status: 'needs_you', waitReason: `fanout_failed:${node!.id}`, pending: { kind: 'retry' } }
          : { status: 'running', waitReason: null, nextAttempt: true }
        eventType = manual ? 'gate_paused' : !valid ? 'fanout_validation_failed' : 'check_ran'
      } else if (wf && node) {
        progress = this.progress(task, wf, node, edge, draft, params.summary, params.outcome)
        eventType = progress.status === 'needs_you' ? 'gate_paused'
          : progress.status === 'completed' ? 'task_completed' : 'step_completed'
      } else {
        progress = {
          status: 'completed', waitReason: null,
          outputs: { freeform: { ...draft, summary: params.summary } },
        }
        eventType = 'task_completed'
      }
      progress = this.requireFreshWritePermission(task, progress)
      const accepted = valid && !failed.length && Boolean(progress.outputs)
      const { task: updated, eventSeq: seq } = this.store.transitionTaskAtomically({
        taskId: task.id, expectedRevision: task.revision, ...progress, eventType,
        eventPayload: {
          summary: params.summary, outcome: params.outcome, from_node: task.current_node_id,
          to_node: edge?.to, checks, error, ...(accepted ? { accepted: draft } : { draft }),
          evidence: error ? 'failed' : checks.length ? 'checked' : 'reported',
        },
        checkResults: checks.map(c => ({ ...c, nodeId: node!.id })), actor: submission.actor,
      })
      eventSeq = seq
      const response: StepDoneOutcome = {
        status: updated.status === 'needs_you' ? 'needs_you' : !valid ? 'fanout_invalid'
          : failed.length ? 'check_failed' : updated.status === 'completed' ? 'completed' : 'advanced',
        task: updated, checks, error_detail: error && this.store.redactor.redact(error),
      }
      if (updated.status === 'needs_you') {
        response.wait_reason = updated.wait_reason ?? undefined
        response.approval_url = `${this.baseUrl}/#workbench?task=${task.id}`
        response.cli_hint = `aether approve ${task.id}`
      } else if (response.status === 'advanced' && wf) {
        const next = wf.nodes.find(n => n.id === updated.current_node_id)!
        response.brief = this.store.redactor.redactValue(synthesizeNodeBrief({
          store: this.store, workflow: wf, node: next, baseline: context.baseline, task: updated,
        }))
      }
      return request.finish(response)
    })
    if (!eventSeq) return result
    if (node && valid && !failed.length) {
      this.maybeCaptureMutatingSnapshot(task, node, context.baseline, 'after')
      if (result.status === 'advanced') {
        const next = wf!.nodes.find(n => n.id === result.task.current_node_id)!
        this.maybeCaptureMutatingSnapshot(result.task, next, context.baseline, 'before')
      }
    }
    this.onTaskUpdated?.(result.task, eventSeq)
    return result
  }

  addNote(params: { taskId: string; text: string; abandoned?: boolean; markBlocked?: boolean; blockedReason?: string }, actor: Actor | 'agent' = 'agent'): TaskRecord {
    const task = this.readTask(params.taskId)
    requireActive(task)
    if (params.markBlocked && this.store.db.prepare('SELECT 1 FROM command_receipts WHERE subject = ? AND response_json IS NULL').get(task.id)) {
      throw new CommandError('IN_PROGRESS', '当前任务正在校验。')
    }
    const payload = { text: params.text, abandoned: !!params.abandoned, marked_blocked: !!params.markBlocked }
    const eventSeq = params.markBlocked
      ? this.store.transitionTaskAtomically({
          taskId: task.id, expectedRevision: task.revision, status: 'blocked', pending: { kind: 'unblock' },
          waitReason: params.blockedReason || params.text, eventType: 'note_added', eventPayload: payload, actor,
        }).eventSeq
      : this.store.appendTaskEvent(task.id, task.current_node_id, 'note_added', payload)
    const latest = this.readTask(task.id)
    this.onTaskUpdated?.(latest, eventSeq)
    return latest
  }

  // A migration is deliberately a reviewed restart, never a guessed node mapping.
  migrate(task: TaskRecord, actor: Actor, requestId?: string) {
    if (!task.workflow_id || !['running', 'ready', 'needs_you'].includes(task.status)) {
      throw new CommandError('INVALID_MIGRATION', '当前任务不能迁移。')
    }
    const live = this.store.getWorkflow(task.workflow_id)
    if (!live) throw new CommandError('MISSING_TEMPLATE', '当前模板不存在。')
    assertExecutableWorkflow(live.parsed)
    const entry = live.parsed.nodes.find(n => n.id === live.parsed.entry_node)!
    const missing = live.parsed.inputs.filter(i => i.required && !task.inputs[i.key] && !i.default)
    if (missing.length) throw new Error('新版本需要额外输入，请另建任务。')
    const inputs = Object.fromEntries(live.parsed.inputs.map(input =>
      [input.key, task.inputs[input.key] ?? input.default ?? '']))
    const binding = { operation: 'migrate', task, target: this.versions(task) }
    if (!requestId) return {
      request_id: issueReview(this.store, task.id, binding), entry: entry.name,
      invalidate: Object.keys(task.outputs), checks: this.store.listTaskCheckResults(task.id).length,
      steps: live.parsed.nodes.map(n => n.name), permission: entry.permission,
    }
    const updated = this.store.tx(() => {
      requireReview(this.store, task.id, requestId, binding)
      if (this.store.db.prepare('SELECT 1 FROM command_receipts WHERE subject=? AND response_json IS NULL').get(task.id)) {
        throw new CommandError('IN_PROGRESS', '存在未完成操作。')
      }
      this.store.pinWorkflow(task.id, live, task.baseline_id)
      const gate = task.policy === 'non_destructive' && entry.permission === 'mutating'
      const result = this.store.transitionTaskAtomically({
        taskId: task.id, expectedRevision: task.revision, nextAttempt: true, currentNodeId: entry.id,
        waitReason: gate ? 'non_destructive_mutating_node:' + entry.id : null,
        pending: gate ? { kind: 'write', ...binding.target } : null, status: gate ? 'needs_you' : 'ready',
        inputs, outputs: {}, visitCounts: { nodes: { [entry.id]: gate ? 0 : 1 }, edges: {} },
        actor, eventType: 'workflow_migrated', eventPayload: { from: task.current_node_id, to: entry.id, previous: task.outputs },
      })
      this.store.db.prepare('DELETE FROM review_tickets WHERE subject=?').run(task.id)
      return result
    })
    this.onTaskUpdated?.(updated.task, updated.eventSeq)
    return { task: updated.task }
  }

  reviewTask(task: TaskRecord): DecisionTicket {
    if (task.status === 'blocked' && task.pending?.kind !== 'unblock') {
      throw new CommandError('DEPENDENCIES_PENDING', '请先完成前置任务。')
    }
    if (!task.pending || (task.status !== 'needs_you' && task.status !== 'blocked')) {
      throw new CommandError('NO_DECISION', '没有可确认的待决事项。')
    }
    return {
      expected_revision: task.revision,
      request_id: issueReview(this.store, task.id, task),
    }
  }

  humanApproveTask(taskId: string, actor: Actor, note: string | undefined, ticket: DecisionTicket) {
    return this.decide(taskId, 'approve', actor, note ?? '', ticket)
  }

  humanUnblockTask(taskId: string, actor: Actor, note: string, ticket: DecisionTicket) {
    return this.decide(taskId, 'unblock', actor, note, ticket)
  }

  humanRejectTask(taskId: string, actor: Actor, reason: string, ticket: DecisionTicket) {
    return this.decide(taskId, 'reject', actor, reason, ticket).task
  }

  private decide(
    taskId: string, action: 'approve' | 'reject' | 'unblock', actor: Actor, note: string, ticket: DecisionTicket,
  ): DecisionResult {
    const request = new CommandRequest(this.store, taskId, ticket?.request_id, { action, actor, note, ticket })
    let eventSeq = 0
    const decision = this.store.tx(() => {
      const replay = request.replay<DecisionResult>()
      if (replay) return replay
      const task = this.readTask(taskId)
      const gate = task.pending
      if (!gate || task.revision !== ticket.expected_revision) {
        throw new CommandError('STALE_REVIEW', '待决事项已经变化。')
      }
      requireReview(this.store, taskId, request.id, task)
      const unblocking = gate.kind === 'unblock'
      if (unblocking !== (action === 'unblock') || task.status !== (unblocking ? 'blocked' : 'needs_you')) {
        throw new CommandError('INVALID_DECISION', '该操作与当前待决类型不匹配。')
      }
      request.reserve()
      const versions = this.versions(task)
      if (action === 'approve' && 'workflow_hash' in gate &&
          (gate.workflow_hash !== versions.workflow_hash || gate.baseline_hash !== versions.baseline_hash)) {
        throw new CommandError('CONTEXT_CHANGED', '审批依据已变化，请退回后重新执行。')
      }
      let progress: Progress
      if (action === 'reject') {
        progress = ['write', 'interrupted', 'legacy'].includes(gate.kind)
          ? { status: 'cancelled', waitReason: null }
          : { status: 'ready', waitReason: null, nextAttempt: true }
      } else if (gate.kind === 'checkpoint' || gate.kind === 'loop') {
        const wf = this.store.taskWorkflow(task)?.parsed
        const node = wf?.nodes.find(n => n.id === task.current_node_id)
        if (!wf || !node) throw new CommandError('INVALID_WORKFLOW', '审批节点不存在。')
        const edge = selectEdge(wf, node.id, gate.outcome)
        if ((edge?.to ?? null) !== gate.target) throw new CommandError('STALE_REVIEW', '下一步已经改变。')
        progress = this.progress(task, wf, node, edge, gate.draft, gate.summary, gate.outcome, gate.kind)
      } else if (gate.kind === 'write') {
        const visits = structuredClone(task.visit_counts)
        const id = task.current_node_id!
        visits.nodes[id] = (visits.nodes[id] ?? 0) + 1
        progress = { status: 'ready', waitReason: null, visitCounts: visits }
      } else {
        progress = { status: 'ready', waitReason: null, nextAttempt: !unblocking }
      }
      progress = this.requireFreshWritePermission(task, progress)
      const result = this.store.transitionTaskAtomically({
        taskId, expectedRevision: task.revision, ...progress, actor,
        eventType: action === 'reject' ? 'human_rejected' : unblocking ? 'human_unblocked' : 'human_approved',
        eventPayload: {
          ...(gate.kind === 'write' && action === 'approve' ? versions : {}),
          note, decision: gate.kind, completed: progress.status === 'completed',
          accepted: progress.outputs && 'draft' in gate ? gate.draft : undefined,
        },
      })
      eventSeq = result.eventSeq
      if (action === 'reject') {
        eventSeq = this.store.appendTaskEvent(taskId, task.current_node_id, 'note_added', {
          text: '[人工打回] ' + note, abandoned: false,
        }, actor)
      }
      return request.finish({ task: result.task, completed: result.task.status === 'completed' })
    })
    if (!eventSeq) return decision
    const next = decision.task
    this.onTaskUpdated?.(next, eventSeq)
    if (action !== 'reject' && next.status === 'ready') {
      const node = next.workflow_id ? this.store.taskWorkflow(next)?.parsed.nodes.find(n => n.id === next.current_node_id) : null
      const baseline = next.baseline_id ? this.store.getBaseline(next.baseline_id)?.merged ?? null : null
      if (node) this.maybeCaptureMutatingSnapshot(next, node, baseline, 'before')
      if (next.source.startsWith('cron:') || next.source.startsWith('headless:')) this.onHeadlessResumeReady?.(next)
    }
    return decision
  }


  private maybeCaptureMutatingSnapshot(
    task: TaskRecord,
    node: WorkflowNodeDef,
    baseline: BaselineDef | null,
    phase: 'before' | 'after',
  ): void {
    if (node.permission !== 'mutating' || !baseline) return
    const candidates = [
      ...(baseline.assets?.git_repos?.map((r) => r.path) ?? []),
      ...(baseline.paths?.code_root ? [baseline.paths.code_root] : []),
    ]
    const uniquePaths = [...new Set(candidates)]
    for (const repoPath of uniquePaths) {
      try {
        const snap = captureShadowGitSnapshot({
          repoPath,
          taskId: task.id,
          nodeId: node.id,
          phase,
        })
        if (snap) {
          this.store.saveGitSnapshot(snap)
        }
      } catch {
        // Non-fatal if repoPath doesn't exist locally
      }
    }
  }
}
