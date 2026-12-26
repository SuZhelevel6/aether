import { resolveBaselineKeyLabel } from '../../shared/baseline-labels.js'
import type {
  BaselineDef,
  SynthesizedBrief,
  TaskEventRecord,
  TaskRecord,
  WorkflowDef,
  WorkflowNodeDef,
} from '../../shared/types.js'
import type { AetherStore } from '../db/store.js'

function getByDotPath(obj: unknown, dotPath: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined
  const parts = dotPath.split('.')
  let cur: unknown = obj
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[p]
    } else {
      return undefined
    }
  }
  return cur
}

export function interpolateTemplate(
  template: string,
  context: {
    inputs: Record<string, string>
    baseline?: BaselineDef | null
    out: Record<string, Record<string, unknown>>
  },
): string {
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (fullMatch, rawExpr: string) => {
    const expr = rawExpr.trim()
    if (expr.startsWith('inputs.')) {
      const k = expr.slice('inputs.'.length)
      return context.inputs[k] ?? `<未指定:${expr}>`
    }
    if (expr.startsWith('baseline.')) {
      const val = getByDotPath(context.baseline, expr.slice('baseline.'.length))
      if (val === undefined) return `<未配置:${expr}>`
      return typeof val === 'string' ? val : JSON.stringify(val)
    }
    if (expr.startsWith('out.')) {
      const val = getByDotPath(context.out, expr.slice('out.'.length))
      if (val === undefined) return fullMatch
      return typeof val === 'string' ? val : JSON.stringify(val)
    }
    return fullMatch
  })
}

export function resolveFanoutItems(
  node: WorkflowNodeDef,
  context: {
    inputs: Record<string, string>
    baseline?: BaselineDef | null
    out: Record<string, Record<string, unknown>>
  },
): string[] {
  if (!node.fanout?.enabled || !node.fanout.items_from) return []
  const expr = node.fanout.items_from.replace(/^\{\{\s*|\s*\}\}$/g, '').trim()
  let rawVal: unknown
  if (expr.startsWith('out.')) {
    rawVal = getByDotPath(context.out, expr.slice('out.'.length))
  } else if (expr.startsWith('inputs.')) {
    rawVal = context.inputs[expr.slice('inputs.'.length)]
  }
  if (Array.isArray(rawVal)) {
    return rawVal.map((v) => String(v).trim()).filter(Boolean)
  }
  if (typeof rawVal === 'string' && rawVal.trim()) {
    try {
      const parsed = JSON.parse(rawVal)
      if (Array.isArray(parsed)) return parsed.map((v) => String(v).trim()).filter(Boolean)
    } catch {
      return rawVal
        .split(/[,;\s]+/)
        .map((v) => v.trim())
        .filter(Boolean)
    }
  }
  return []
}

/**
 * Heuristic mixed CJK + ASCII token estimator (~1.5 chars/token for CJK, ~4 chars/token for ASCII).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  let hanCount = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 0x4e00 && code <= 0x9fff) hanCount++
  }
  const restCount = Math.max(0, text.length - hanCount)
  return Math.max(1, Math.ceil(hanCount * 0.68 + restCount * 0.26))
}

export const BRIEF_BUDGET = 1200

function excerpt(text: string, limit = 220): string {
  return text.length <= limit ? text : Array.from(text).slice(0, limit).join('') + '…'
}

function condense(
  store: AetherStore, task: TaskRecord | null | undefined, mandatory: string[], optional: string[],
  events: TaskEventRecord[] = [],
): Pick<SynthesizedBrief, 'markdown' | 'estimated_tokens' | 'omitted' | 'evidence_refs' | 'blocked'> {
  const safe = (value: string) => store.redactor.redact(value)
  const lines = [safe(mandatory.join('\n'))]
  const refs: string[] = []
  let used = estimateTokens(lines[0])
  if (used > BRIEF_BUDGET) {
    const markdown = '暂停执行 · 当前指令或必要约束超出 1,200 tokens。请缩小任务范围后重试，不得省略权限或检查。'
    return { markdown, estimated_tokens: estimateTokens(markdown), blocked: true, omitted: optional.length, evidence_refs: [] }
  }
  let omitted = 0
  const add = (line: string, ref?: string) => {
    const clean = safe(line)
    const snippet = excerpt(clean)
    const cost = estimateTokens(snippet) + 1
    if (used + cost > BRIEF_BUDGET - 55) { omitted++; return }
    lines.push(snippet)
    used += cost
    if (ref) refs.push(ref)
    if (snippet !== clean) omitted++
  }
  if (task && events.length) {
    const currentEvents = events.slice(events.findLastIndex(e => e.event_type === 'workflow_migrated') + 1)
    const notes = currentEvents.filter(e => e.event_type === 'note_added').reverse()
    const latest = currentEvents.findLast(e => e.event_type === 'check_ran' || e.event_type === 'fanout_validation_failed' ||
      e.event_type === 'step_completed' || e.event_type === 'human_approved' || e.event_type === 'human_rejected')
    if (latest?.payload.error) add('未通过 · ' + String(latest.payload.error))
    // Keep an early refutation visible even after a long series of progress notes.
    const note = (e: TaskEventRecord) => add(
      (e.payload.abandoned ? '已排除' : '进展') + ' [note:' + e.seq + '] ' + String(e.payload.text ?? ''), 'note:' + e.seq,
    )
    const rejected = notes.find(e => e.payload.abandoned)
    if (rejected) note(rejected)
    const active = notes.filter(e => e !== rejected)
    active.slice(0, 2).forEach(note)
    const outputs = Object.entries(task.outputs).reverse()
    if (outputs.length) add('已完成节点产出 · 按需展开')
    for (const [id, value] of outputs) add('[out:' + id + '] ' + JSON.stringify(value), 'out:' + id)
    optional.forEach(line => add(line))
    active.slice(2, 12).forEach(note)
    omitted += Math.max(0, active.length - 12)
  } else {
    optional.forEach(line => add(line))
  }
  if (omitted && used <= BRIEF_BUDGET - 55) {
    lines.push('折叠 ' + omitted + ' 项。用 aether_next 的 evidence_ref 按引用读取详情，或传 index 查看目录。')
  }
  const markdown = lines.join('\n')
  return { markdown, estimated_tokens: estimateTokens(markdown), omitted, evidence_refs: refs, blocked: false }
}

export function synthesizeFreeformBrief(store: AetherStore, task: TaskRecord): SynthesizedBrief {
  const events = store.listTaskEvents(task.id)
  const goals = [
    '# 快速任务 · ' + task.title,
    '任务 ' + task.id + ' · 版本 ' + task.revision + ' · ' + task.policy,
    '完成条件 · ' + (task.inputs.acceptance || '说明结果、依据和仍未核实的部分。'),
    '下一步 · ' + (task.inputs.next_action || '先核对最近的进展与已排除项，再继续尚未完成的工作。'),
  ]
  const matched = store.matchRejections(undefined, undefined, task.baseline_id)
  for (const r of matched) goals.push('已排除 · ' + r.title + ' · ' + r.reason)
  const fields = Object.entries(task.inputs).filter(([k]) => !['acceptance', 'next_action'].includes(k))
  return {
    ...condense(store, task, goals, fields.map(([k, v]) => '[input:' + k + '] ' + v), events),
    matched_kb_items: [], matched_rejections: matched, resolved_fanout_items: [],
  }
}

export function readTaskEvidence(store: AetherStore, id: string, ref: string, offset = 0) {
  const task = store.getTask(id)
  if (!task) throw new Error('任务不存在。')
  const notes = store.listTaskEvents(id).filter(e => e.event_type === 'note_added')
  let text: string
  if (ref === 'index') {
    text = [...Object.keys(task.outputs).map(k => 'out:' + k), ...Object.keys(task.inputs).map(k => 'input:' + k),
      ...notes.map(n => 'note:' + n.seq)].join('\n')
  } else if (ref.startsWith('out:') && Object.hasOwn(task.outputs, ref.slice(4))) {
    text = JSON.stringify(task.outputs[ref.slice(4)])
  } else if (ref.startsWith('input:') && Object.hasOwn(task.inputs, ref.slice(6))) {
    text = task.inputs[ref.slice(6)]
  } else {
    const note = notes.find(n => ref === 'note:' + n.seq)
    if (!note) throw new Error('该任务没有此证据引用。')
    text = String(note.payload.text)
  }
  const chars = Array.from(store.redactor.redact(text))
  const end = offset + 1600
  return { task_id: id, revision: task.revision, evidence_ref: ref, text: chars.slice(offset, end).join(''),
    next_offset: end < chars.length ? end : null }
}

export function synthesizeNodeBrief(params: {
  store: AetherStore
  workflow: WorkflowDef
  node: WorkflowNodeDef
  baseline?: BaselineDef | null
  inputs?: Record<string, string>
  outputs?: Record<string, Record<string, unknown>>
  task?: TaskRecord | null
  includeResumeContext?: boolean
  events?: TaskEventRecord[]
}): SynthesizedBrief {
  const { store, workflow, node, baseline, task, includeResumeContext, events } = params

  // Merge default inputs with task/preview inputs
  const effectiveInputs: Record<string, string> = {}
  for (const def of workflow.inputs) {
    effectiveInputs[def.key] = def.default ?? ''
  }
  for (const [k, v] of Object.entries(params.inputs ?? task?.inputs ?? {})) {
    effectiveInputs[k] = String(v)
  }

  const effectiveOutputs = params.outputs ?? task?.outputs ?? {}
  const ctx = { inputs: effectiveInputs, baseline, out: effectiveOutputs }

  const nodeIdx = workflow.nodes.findIndex((n) => n.id === node.id)
  const positionStr = `${nodeIdx >= 0 ? nodeIdx + 1 : '?'}/${workflow.nodes.length}`
  const taskIdLabel = task?.id ?? 'preview_mock'
  const policyLabel = task?.policy ?? 'interactive'

  const lines: string[] = []
  const optional: string[] = []
  lines.push(`# [Aether 节点简报] ${workflow.name} · ${node.name}`)
  lines.push(
    `> Task: \`${taskIdLabel}\` | 节点: \`${node.id}\` (${positionStr}) | 读写权限: \`${node.permission}\` | 运行策略: \`${policyLabel}\``,
  )
  lines.push('')

  // 1. Hard Constraints & Rejection Memory (Top Priority Guardrails)
  const matchedRejections = store.matchRejections(workflow.id, node.id, baseline?.id ?? null)
  const allConstraints = [...workflow.global_constraints, ...(node.guard.constraints ?? [])]

  if (matchedRejections.length > 0 || allConstraints.length > 0) {
    lines.push('## 1. 红线护栏与已证伪死胡同（严禁违背）')
    for (const rej of matchedRejections) {
      lines.push(`- **[拒绝记忆 · ${rej.id}] ${rej.title}**：${rej.reason}`)
    }
    for (const c of allConstraints) {
      lines.push(`- ${interpolateTemplate(c, ctx)}`)
    }
    lines.push('')
  }

  // 2. Action & Fanout Protocol
  lines.push('## 2. 本步行动（Action）')
  // Inline short values, but keep large data separate from executable instructions.
  lines.push(node.action.trim().replace(/\{\{\s*([^}]+?)\s*\}\}/g, (expr, raw: string) => {
    const value = store.redactor.redact(interpolateTemplate(expr, ctx))
    if (value.length <= 360) return value
    const path = raw.trim().split('.')
    if (path[0] === 'out' || path[0] === 'inputs') {
      const ref = (path[0] === 'out' ? 'out:' : 'input:') + path[1]
      return '[大字段 ' + raw + '，先调用 aether_next(evidence_ref="' + ref + '") 分段读取]'
    }
    return value
  }))
  lines.push('')

  const resolvedFanout = resolveFanoutItems(node, ctx)
  if (node.fanout?.enabled) {
    lines.push('### 并发扇出协议（Fanout Enabled）')
    lines.push(
      `- 扇出变量名: \`${node.fanout.item_var || 'item'}\` | 要求全覆盖: \`${node.fanout.require_all_items !== false}\` | 允许部分失败: \`${Boolean(node.fanout.allow_partial_fail)}\``,
    )
    if (resolvedFanout.length > 0) {
      lines.push(`- 待并发处理子项 (${resolvedFanout.length}): ${resolvedFanout.map((i) => `\`${i}\``).join(', ')}`)
    } else if (node.fanout.items_from) {
      lines.push(`- 子项来源表达式: \`${node.fanout.items_from}\``)
    }
    lines.push(
      '- 执行方式：在 DSH 中使用并行子代理、在 Cursor 中使用并行 Subagent 逐项分析，完成后在 `aether_step_done` 的 `sub_items` 数组一次性汇报每项的 `{ item_id, status, finding, reason }`。',
    )
    lines.push('')
  }

  // 3. Injected Baseline Facts (Scoped to node.baseline_keys)
  if (baseline && node.baseline_keys.length > 0) {
    lines.push(`## 3. 项目基线注入（${baseline.name} · \`${baseline.id}\`）`)
    for (const keyPath of node.baseline_keys) {
      const val = getByDotPath(baseline, keyPath)
      if (val !== undefined) {
        const cnLabel = resolveBaselineKeyLabel(baseline, keyPath)
        const formatted = typeof val === 'string' ? `\`${val}\`` : `\`${JSON.stringify(val)}\``
        lines.push(`- **${cnLabel}** (\`${keyPath}\`): ${formatted}`)
      }
    }
    lines.push('')
  }

  // 4. Two-Stage On-Demand Knowledge Index
  const linkedChunks = store.findLinkedChunks(node.knowledge).filter(c => store.memory.canUse(c.doc_id, baseline?.id ?? null))
  const matchedKbItems = linkedChunks.map((ch) => ({
    short_id: ch.short_id,
    chunk_id: ch.chunk_id,
    heading: ch.heading,
    trigger_text: ch.trigger_text,
    rel_path: ch.rel_path ?? '',
  }))

  if (matchedKbItems.length > 0) {
    optional.push('## 4. 关联知识目录（两级按需加载 — 命中特征时调 `aether_kb_read(id)` 读正文）')
    for (const item of matchedKbItems.slice(0, 20)) {
      optional.push(`- [\`${item.short_id}\`] **${item.heading}** *(${item.rel_path})* — 触发特征：${item.trigger_text}`)
    }
    if (matchedKbItems.length > 20) {
      optional.push(`- *(另有 ${matchedKbItems.length - 20} 个章节已省略，可用 \`aether_kb_search\` 按关键词精确检索)*`)
    }
    optional.push('')
  }

  // 5. Objective Gate & Outgoing Outcomes
  const outgoingEdges = workflow.edges.filter((e) => e.from === node.id)
  lines.push('## 5. 过关标准与完成上报（Guard & Check）')
  lines.push(`- **门禁类型**: \`checkpoint: ${node.guard.checkpoint}\``)
  if (node.outputs.length > 0) {
    lines.push(`- **需上报 outputs 键**: ${node.outputs.map((o) => `\`${o}\``).join(', ')}`)
  }
  if (node.guard.checks.length > 0) {
    lines.push('- **服务端客观校验项**:')
    for (const chk of node.guard.checks) {
      const targetDesc = chk.path ? interpolateTemplate(chk.path, ctx) : chk.command || ''
      lines.push(`  - \`${chk.id}\` (${chk.kind}): \`${targetDesc}\``)
    }
  }
  const namedOutcomes = outgoingEdges.filter((e) => e.when)
  if (namedOutcomes.length > 0) {
    lines.push(
      `- **可选分支 outcome**: ${namedOutcomes.map((e) => `\`${e.when}\`${e.label ? ` (${e.label})` : ''}`).join(' | ')}`,
    )
  }
  lines.push('')

  const summary = condense(store, task, lines, optional, includeResumeContext ? events : [])
  return {
    ...summary,
    matched_kb_items: matchedKbItems.filter(item => summary.markdown.includes(item.short_id)),
    matched_rejections: matchedRejections,
    resolved_fanout_items: resolvedFanout,
  }
}
