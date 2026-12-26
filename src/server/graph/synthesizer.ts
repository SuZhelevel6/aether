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
  lines.push(interpolateTemplate(node.action.trim(), ctx))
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
  const linkedChunks = store.findLinkedChunks(node.knowledge)
  const matchedKbItems = linkedChunks.map((ch) => ({
    short_id: ch.short_id,
    chunk_id: ch.chunk_id,
    heading: ch.heading,
    trigger_text: ch.trigger_text,
    rel_path: ch.rel_path ?? '',
  }))

  if (matchedKbItems.length > 0) {
    lines.push('## 4. 关联知识目录（两级按需加载 — 命中特征时调 `aether_kb_read(id)` 读正文）')
    for (const item of matchedKbItems.slice(0, 20)) {
      lines.push(`- [\`${item.short_id}\`] **${item.heading}** *(${item.rel_path})* — 触发特征：${item.trigger_text}`)
    }
    if (matchedKbItems.length > 20) {
      lines.push(`- *(另有 ${matchedKbItems.length - 20} 个章节已省略，可用 \`aether_kb_search\` 按关键词精确检索)*`)
    }
    lines.push('')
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

  // 6. Context-Compression Recovery Trail (when invoked via aether_next)
  if (includeResumeContext && task) {
    lines.push('## 6. 现场恢复轨迹（Completed Outputs & Active Notes）')
    const completedNodes = Object.keys(task.outputs)
    if (completedNodes.length > 0) {
      lines.push('- **已完成节点产出**:')
      for (const nid of completedNodes) {
        lines.push(`  - \`${nid}\`: \`${JSON.stringify(task.outputs[nid])}\``)
      }
    }
    const notes = (events ?? []).filter((ev) => ev.event_type === 'note_added')
    if (notes.length > 0) {
      lines.push('- **已记录关键笔记与排除项**:')
      for (const n of notes.slice(-12)) {
        const prefix = n.payload.abandoned ? '[已证伪排除]' : '[进展笔记]'
        lines.push(`  - ${prefix} (${n.node_id ?? 'global'}): ${String(n.payload.text ?? '')}`)
      }
    }
    lines.push('')
  }

  const rawMarkdown = lines.join('\n')
  const redactedMarkdown = store.redactor.redact(rawMarkdown)

  return {
    markdown: redactedMarkdown,
    estimated_tokens: estimateTokens(redactedMarkdown),
    matched_kb_items: matchedKbItems,
    matched_rejections: matchedRejections,
    resolved_fanout_items: resolvedFanout,
  }
}
