import type {
  BaselineDef,
  SubItemResult,
  SynthesizedBrief,
  TaskPolicy,
  TaskRecord,
  WorkflowDef,
  WorkflowEdgeDef,
  WorkflowNodeDef,
} from '../../shared/types.js'
import type { AetherStore } from '../db/store.js'
import { genId, nowIso } from '../db/store.js'
import { type EvaluatedCheck, runNodeArtifactChecks, validateFanoutSubItems } from './checker.js'
import { captureShadowGitSnapshot } from './git-snapshot.js'
import { synthesizeNodeBrief } from './synthesizer.js'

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

export class WorkflowEngine {
  constructor(
    private readonly store: AetherStore,
    private readonly baseUrl: string,
    private readonly onTaskUpdated?: (task: TaskRecord, eventSeq: number) => void,
    private readonly onHeadlessResumeReady?: (task: TaskRecord) => void,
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
      return { task }
    }

    const wfRec = this.store.getWorkflow(params.workflowId)
    if (!wfRec) throw new Error(`未知母图 workflow_id: ${params.workflowId}`)
    const wf = wfRec.parsed

    const blRec = params.baselineId ? this.store.getBaseline(params.baselineId) : null
    if (params.baselineId && !blRec) {
      throw new Error(`未知基线 baseline_id: ${params.baselineId}`)
    }

    const entryNode = wf.nodes.find((n) => n.id === wf.entry_node) ?? wf.nodes[0]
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
      task =
        candidates.find((t) => t.status === 'ready') ??
        candidates.find((t) => t.status === 'running') ??
        candidates[0] ??
        null
      if (!task) throw new Error('当前没有可推进的活跃任务')
    }

    if (task.status === 'needs_you') {
      return {
        task,
        approval_url: `${this.baseUrl}/#workbench?task=${task.id}`,
        cli_hint: `aether approve ${task.id}`,
      }
    }

    if (task.status === 'ready') {
      const promoted = this.store.transitionTaskAtomically({
        taskId: task.id,
        status: 'running',
        waitReason: null,
        eventType: 'node_entered',
        eventPayload: { resumed_from_ready: true, node_id: task.current_node_id },
        actor: 'agent',
      })
      task = promoted.task
      this.onTaskUpdated?.(task, promoted.eventSeq)
    }

    if (task.mode !== 'workflow' || !task.workflow_id || !task.current_node_id) {
      return { task }
    }

    const wf = this.store.getWorkflow(task.workflow_id)?.parsed
    if (!wf) throw new Error(`任务关联的母图已不存在: ${task.workflow_id}`)
    const node = wf.nodes.find((n) => n.id === task!.current_node_id)
    if (!node) throw new Error(`当前节点不存在: ${task.current_node_id}`)
    const bl = task.baseline_id ? this.store.getBaseline(task.baseline_id)?.merged : null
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

  completeStep(params: {
    taskId: string
    summary: string
    outputs?: Record<string, unknown>
    outcome?: string
    subItems?: SubItemResult[]
  }): StepDoneOutcome {
    const task = this.store.getTask(params.taskId)
    if (!task) throw new Error(`任务不存在: ${params.taskId}`)

    if (task.status === 'needs_you') {
      return {
        status: 'needs_you',
        task,
        checks: [],
        wait_reason: task.wait_reason ?? 'waiting_human_approval',
        approval_url: `${this.baseUrl}/#workbench?task=${task.id}`,
        cli_hint: `aether approve ${task.id}`,
      }
    }

    if (task.mode === 'freeform' || !task.workflow_id || !task.current_node_id) {
      const nextOutputs = {
        ...task.outputs,
        freeform: { ...(task.outputs.freeform ?? {}), ...(params.outputs ?? {}), summary: params.summary },
      }
      const { task: updated, eventSeq } = this.store.transitionTaskAtomically({
        taskId: task.id,
        status: 'completed',
        waitReason: null,
        outputs: nextOutputs,
        eventType: 'task_completed',
        eventPayload: { summary: params.summary, outputs: params.outputs ?? {} },
        actor: 'agent',
      })
      this.onTaskUpdated?.(updated, eventSeq)
      return { status: 'completed', task: updated, checks: [] }
    }

    const wf = this.store.getWorkflow(task.workflow_id)?.parsed
    if (!wf) throw new Error(`母图不存在: ${task.workflow_id}`)
    const currentNode = wf.nodes.find((n) => n.id === task.current_node_id)
    if (!currentNode) throw new Error(`节点不存在: ${task.current_node_id}`)
    const bl = task.baseline_id ? this.store.getBaseline(task.baseline_id)?.merged ?? null : null

    const candidateOutputs: Record<string, Record<string, unknown>> = {
      ...task.outputs,
      [currentNode.id]: {
        ...(task.outputs[currentNode.id] ?? {}),
        ...(params.outputs ?? {}),
        ...(params.subItems ? { sub_items: params.subItems } : {}),
      },
    }

    const templateCtx = {
      inputs: task.inputs,
      baseline: bl,
      out: candidateOutputs,
    }

    // 1. Validate fanout sub_items completeness & failure policy
    const fanoutRes = validateFanoutSubItems(currentNode, params.subItems, templateCtx)
    if (!fanoutRes.valid) {
      if (fanoutRes.hasFailedItems) {
        // Gate to needs_you for human judgment when fanout items failed
        const waitReason = `fanout_failed:${currentNode.id}:${fanoutRes.errorMessage}`
        const { task: gatedTask, eventSeq } = this.store.transitionTaskAtomically({
          taskId: task.id,
          status: 'needs_you',
          waitReason,
          outputs: candidateOutputs,
          eventType: 'gate_paused',
          eventPayload: { reason: waitReason, sub_items: params.subItems ?? [] },
          actor: 'agent',
        })
        this.onTaskUpdated?.(gatedTask, eventSeq)
        return {
          status: 'needs_you',
          task: gatedTask,
          checks: [],
          wait_reason: waitReason,
          approval_url: `${this.baseUrl}/#workbench?task=${task.id}`,
          cli_hint: `aether approve ${task.id}`,
          error_detail: fanoutRes.errorMessage,
        }
      }

      const seq = this.store.appendTaskEvent(
        task.id,
        currentNode.id,
        'fanout_validation_failed',
        { error: fanoutRes.errorMessage },
        'agent',
      )
      this.onTaskUpdated?.(task, seq)
      return {
        status: 'fanout_invalid',
        task,
        checks: [],
        error_detail: fanoutRes.errorMessage,
      }
    }

    // 2. Run deterministic artifact checks
    const checks = runNodeArtifactChecks(currentNode.guard.checks, templateCtx)
    const unpassed = checks.filter((c) => c.status !== 'pass')
    if (unpassed.length > 0) {
      const { task: unchangedTask, eventSeq } = this.store.transitionTaskAtomically({
        taskId: task.id,
        status: 'running',
        outputs: candidateOutputs,
        checkResults: checks.map((c) => ({
          nodeId: currentNode.id,
          checkId: c.checkId,
          status: c.status,
          detail: c.detail,
        })),
        eventType: 'check_ran',
        eventPayload: { all_passed: false, checks },
        actor: 'agent',
      })
      this.onTaskUpdated?.(unchangedTask, eventSeq)
      return {
        status: 'check_failed',
        task: unchangedTask,
        checks,
        error_detail: `存在未通过的客观校验项 (${unpassed.map((u) => `${u.checkId}:${u.status}`).join(', ')})`,
      }
    }

    // Capture 'after' Git snapshot if current node was mutating
    this.maybeCaptureMutatingSnapshot(task, currentNode, bl, 'after')

    // 3. Determine outgoing edge & target node
    const selectedEdge = this.selectOutgoingEdge(wf, currentNode.id, params.outcome)
    const nextNode = selectedEdge ? wf.nodes.find((n) => n.id === selectedEdge.to) ?? null : null

    // 4. Check current node human checkpoint gate BEFORE advancing
    if (currentNode.guard.checkpoint === 'human') {
      const pendingTarget = nextNode ? nextNode.id : '__COMPLETE__'
      const waitReason = `human_checkpoint:${currentNode.id}->${pendingTarget}`
      const { task: gatedTask, eventSeq } = this.store.transitionTaskAtomically({
        taskId: task.id,
        status: 'needs_you',
        waitReason,
        outputs: candidateOutputs,
        checkResults: checks.map((c) => ({
          nodeId: currentNode.id,
          checkId: c.checkId,
          status: c.status,
          detail: c.detail,
        })),
        eventType: 'gate_paused',
        eventPayload: {
          summary: params.summary,
          checkpoint_node: currentNode.id,
          next_target: pendingTarget,
        },
        actor: 'agent',
      })
      this.onTaskUpdated?.(gatedTask, eventSeq)
      return {
        status: 'needs_you',
        task: gatedTask,
        checks,
        wait_reason: waitReason,
        approval_url: `${this.baseUrl}/#workbench?task=${task.id}`,
        cli_hint: `aether approve ${task.id}`,
      }
    }

    // 5. If no outgoing edge, complete workflow!
    if (!nextNode || !selectedEdge) {
      const { task: doneTask, eventSeq } = this.store.transitionTaskAtomically({
        taskId: task.id,
        status: 'completed',
        waitReason: null,
        currentNodeId: null,
        outputs: candidateOutputs,
        checkResults: checks.map((c) => ({
          nodeId: currentNode.id,
          checkId: c.checkId,
          status: c.status,
          detail: c.detail,
        })),
        eventNodeId: currentNode.id,
        eventType: 'task_completed',
        eventPayload: { summary: params.summary },
        actor: 'agent',
      })
      this.onTaskUpdated?.(doneTask, eventSeq)
      return { status: 'completed', task: doneTask, checks }
    }

    // 6. Check loop / backtrack circuit-breaker limits
    const edgeKey = `${selectedEdge.from}->${selectedEdge.to}:${selectedEdge.when ?? 'default'}`
    const nextEdgeCount = (task.visit_counts.edges[edgeKey] ?? 0) + 1
    const nextNodeVisits = (task.visit_counts.nodes[nextNode.id] ?? 0) + 1
    const extraQuota = task.visit_counts.extra_node_quota?.[nextNode.id] ?? 0
    const maxNodeAllowed = (nextNode.guard.max_visits ?? wf.limits.max_node_visits) + extraQuota
    const maxBacktrackAllowed = selectedEdge.max_triggers ?? wf.limits.max_backtracks_per_edge

    if (
      nextNodeVisits > maxNodeAllowed ||
      (selectedEdge.backtrack && nextEdgeCount > maxBacktrackAllowed)
    ) {
      const waitReason = `exceeded_loop_limit:${currentNode.id}->${nextNode.id}`
      const { task: loopPaused, eventSeq } = this.store.transitionTaskAtomically({
        taskId: task.id,
        status: 'needs_you',
        waitReason,
        outputs: candidateOutputs,
        checkResults: checks.map((c) => ({
          nodeId: currentNode.id,
          checkId: c.checkId,
          status: c.status,
          detail: c.detail,
        })),
        eventNodeId: currentNode.id,
        eventType: 'gate_paused',
        eventPayload: {
          reason: waitReason,
          summary: params.summary,
          next_node_visits: nextNodeVisits,
          max_allowed: maxNodeAllowed,
        },
        actor: 'system',
      })
      this.onTaskUpdated?.(loopPaused, eventSeq)
      return {
        status: 'needs_you',
        task: loopPaused,
        checks,
        wait_reason: waitReason,
        approval_url: `${this.baseUrl}/#workbench?task=${task.id}`,
        cli_hint: `aether approve ${task.id}`,
      }
    }

    // 7. Check non-destructive policy before entering a mutating node
    if (task.policy === 'non_destructive' && nextNode.permission === 'mutating') {
      const waitReason = `non_destructive_mutating_node:${nextNode.id}`
      const { task: policyPaused, eventSeq } = this.store.transitionTaskAtomically({
        taskId: task.id,
        status: 'needs_you',
        waitReason,
        currentNodeId: nextNode.id,
        outputs: candidateOutputs,
        checkResults: checks.map((c) => ({
          nodeId: currentNode.id,
          checkId: c.checkId,
          status: c.status,
          detail: c.detail,
        })),
        eventNodeId: currentNode.id,
        eventType: 'gate_paused',
        eventPayload: { reason: waitReason, summary: params.summary, target_node: nextNode.id },
        actor: 'system',
      })
      this.onTaskUpdated?.(policyPaused, eventSeq)
      return {
        status: 'needs_you',
        task: policyPaused,
        checks,
        wait_reason: waitReason,
        approval_url: `${this.baseUrl}/#workbench?task=${task.id}`,
        cli_hint: `aether approve ${task.id}`,
      }
    }

    // 8. Advance smoothly to nextNode
    const updatedVisits = {
      nodes: { ...task.visit_counts.nodes, [nextNode.id]: nextNodeVisits },
      edges: { ...task.visit_counts.edges, [edgeKey]: nextEdgeCount },
      extra_node_quota: task.visit_counts.extra_node_quota ?? {},
    }

    const { task: advancedTask, eventSeq } = this.store.transitionTaskAtomically({
      taskId: task.id,
      status: 'running',
      waitReason: null,
      currentNodeId: nextNode.id,
      outputs: candidateOutputs,
      visitCounts: updatedVisits,
      checkResults: checks.map((c) => ({
        nodeId: currentNode.id,
        checkId: c.checkId,
        status: c.status,
        detail: c.detail,
      })),
      eventNodeId: currentNode.id,
      eventType: 'step_completed',
      eventPayload: {
        from_node: currentNode.id,
        to_node: nextNode.id,
        outcome: params.outcome ?? 'default',
        summary: params.summary,
      },
      actor: 'agent',
    })

    this.maybeCaptureMutatingSnapshot(advancedTask, nextNode, bl, 'before')
    this.onTaskUpdated?.(advancedTask, eventSeq)

    const brief = synthesizeNodeBrief({
      store: this.store,
      workflow: wf,
      node: nextNode,
      baseline: bl,
      task: advancedTask,
    })

    return {
      status: 'advanced',
      task: advancedTask,
      brief,
      checks,
    }
  }

  addNote(params: {
    taskId: string
    text: string
    abandoned?: boolean
    markBlocked?: boolean
    blockedReason?: string
  }): TaskRecord {
    const task = this.store.getTask(params.taskId)
    if (!task) throw new Error(`任务不存在: ${params.taskId}`)

    if (params.markBlocked) {
      const { task: blockedTask, eventSeq } = this.store.transitionTaskAtomically({
        taskId: task.id,
        status: 'blocked',
        waitReason: params.blockedReason || params.text,
        eventType: 'note_added',
        eventPayload: {
          text: params.text,
          abandoned: Boolean(params.abandoned),
          marked_blocked: true,
        },
        actor: 'agent',
      })
      this.onTaskUpdated?.(blockedTask, eventSeq)
      return blockedTask
    }

    const seq = this.store.appendTaskEvent(
      task.id,
      task.current_node_id,
      'note_added',
      { text: params.text, abandoned: Boolean(params.abandoned) },
      'agent',
    )
    const latest = this.store.getTask(task.id)!
    this.onTaskUpdated?.(latest, seq)
    return latest
  }

  /**
   * Physical human approval from Web UI or local CLI (never exposed as an MCP tool).
   */
  humanApproveTask(
    taskId: string,
    actor: 'human_web' | 'human_cli',
    note?: string,
  ): { task: TaskRecord; completed: boolean } {
    const task = this.store.getTask(taskId)
    if (!task) throw new Error(`任务不存在: ${taskId}`)
    if (task.status !== 'needs_you' && task.status !== 'blocked') {
      throw new Error(`任务 ${taskId} 当前状态为 ${task.status}，无需放行`)
    }

    const wf = task.workflow_id ? this.store.getWorkflow(task.workflow_id)?.parsed : null
    const bl = task.baseline_id ? this.store.getBaseline(task.baseline_id)?.merged ?? null : null
    const wr = task.wait_reason ?? ''

    // Case 1: human_checkpoint:<curNode>->__COMPLETE__
    if (wr.startsWith('human_checkpoint:') && wr.endsWith('->__COMPLETE__')) {
      const { task: doneTask, eventSeq } = this.store.transitionTaskAtomically({
        taskId: task.id,
        status: 'completed',
        waitReason: null,
        currentNodeId: null,
        eventType: 'human_approved',
        eventPayload: { note: note ?? '', completed: true },
        actor,
      })
      this.onTaskUpdated?.(doneTask, eventSeq)
      return { task: doneTask, completed: true }
    }

    // Determine target node after approval
    let targetNodeId = task.current_node_id
    const nextVisits = {
      nodes: { ...task.visit_counts.nodes },
      edges: { ...task.visit_counts.edges },
      extra_node_quota: { ...(task.visit_counts.extra_node_quota ?? {}) },
    }

    if (wr.startsWith('human_checkpoint:')) {
      const arrowIdx = wr.indexOf('->')
      if (arrowIdx !== -1) {
        targetNodeId = wr.slice(arrowIdx + 2)
        if (targetNodeId) {
          nextVisits.nodes[targetNodeId] = (nextVisits.nodes[targetNodeId] ?? 0) + 1
        }
      }
    } else if (wr.startsWith('exceeded_loop_limit:')) {
      const arrowIdx = wr.indexOf('->')
      if (arrowIdx !== -1) {
        targetNodeId = wr.slice(arrowIdx + 2)
        if (targetNodeId) {
          // Grant +2 extra visits quota upon explicit human approval
          nextVisits.extra_node_quota[targetNodeId] = (nextVisits.extra_node_quota[targetNodeId] ?? 0) + 2
          nextVisits.nodes[targetNodeId] = (nextVisits.nodes[targetNodeId] ?? 0) + 1
        }
      }
    } else if (wr.startsWith('non_destructive_mutating_node:') && targetNodeId) {
      nextVisits.nodes[targetNodeId] = (nextVisits.nodes[targetNodeId] ?? 0) + 1
    }

    const { task: readyTask, eventSeq } = this.store.transitionTaskAtomically({
      taskId: task.id,
      status: 'ready',
      waitReason: null,
      currentNodeId: targetNodeId,
      visitCounts: nextVisits,
      eventType: 'human_approved',
      eventPayload: { note: note ?? '', resumed_node: targetNodeId },
      actor,
    })

    if (wf && targetNodeId) {
      const targetNode = wf.nodes.find((n) => n.id === targetNodeId)
      if (targetNode) {
        this.maybeCaptureMutatingSnapshot(readyTask, targetNode, bl, 'before')
      }
    }

    this.onTaskUpdated?.(readyTask, eventSeq)

    // Auto-wake headless runner if task originated from cron / headless automation
    if (readyTask.source.startsWith('cron:') || readyTask.source.startsWith('headless:')) {
      this.onHeadlessResumeReady?.(readyTask)
    }

    return { task: readyTask, completed: false }
  }

  humanRejectTask(
    taskId: string,
    actor: 'human_web' | 'human_cli',
    reason: string,
  ): TaskRecord {
    const task = this.store.getTask(taskId)
    if (!task) throw new Error(`任务不存在: ${taskId}`)

    // Keep task on current node in 'ready' state with human rejection feedback recorded in event log
    const { task: updated, eventSeq } = this.store.transitionTaskAtomically({
      taskId: task.id,
      status: 'ready',
      waitReason: null,
      eventType: 'human_rejected',
      eventPayload: { reason },
      actor,
    })
    const noteSeq = this.store.appendTaskEvent(
      task.id,
      task.current_node_id,
      'note_added',
      { text: `[人工打回重做要求] ${reason}`, abandoned: false },
      actor,
    )
    this.onTaskUpdated?.(updated, noteSeq || eventSeq)
    return this.store.getTask(taskId)!
  }

  private selectOutgoingEdge(wf: WorkflowDef, fromNodeId: string, outcome?: string): WorkflowEdgeDef | null {
    const edges = wf.edges.filter((e) => e.from === fromNodeId)
    if (edges.length === 0) return null
    if (outcome) {
      const exact = edges.find((e) => e.when === outcome)
      if (exact) return exact
    }
    const nonBacktrack = edges.filter((e) => !e.backtrack)
    return (
      nonBacktrack.find((e) => e.default) ??
      nonBacktrack.find((e) => !e.when) ??
      nonBacktrack[0] ??
      edges[0] ??
      null
    )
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
