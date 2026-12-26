import type { WorkflowDef } from '../../shared/types.js'
import { CommandError } from '../db/requests.js'

// Reject ambiguous routing before saving a template, and again before executing
// an old or hand-edited template. Every visit is bounded by the schema's limits.
export function assertExecutableWorkflow(wf: WorkflowDef): void {
  const invalid = (message: string): never => { throw new CommandError('INVALID_WORKFLOW', message, 422) }
  const nodes = new Set(wf.nodes.map(n => n.id))
  if (nodes.size !== wf.nodes.length) invalid('节点编号重复。')
  if (!nodes.has(wf.entry_node)) invalid('入口节点不存在。')
  for (const node of wf.nodes) {
    if (!node.id.trim() || Object.hasOwn(Object.prototype, node.id)) invalid('无效节点编号 ' + node.id)
    const fields = node.outputs
    if (new Set(fields).size !== fields.length || fields.some(f => !f.trim())) invalid('产出名称重复或为空 ' + node.id)
    const checks = node.guard.checks.map(c => c.id)
    if (new Set(checks).size !== checks.length) invalid('校验编号重复 ' + node.id)
  }
  const routes = new Map<string, Set<string>>()
  const links = new Map<string, string[]>()
  for (const edge of wf.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) invalid('连线引用未知节点 ' + edge.from + ' → ' + edge.to)
    if (edge.when !== undefined && !edge.when.trim()) invalid('分支条件不能为空。')
    if (edge.backtrack && !edge.when) invalid('回退必须声明触发条件。')
    const names = routes.get(edge.from) ?? new Set<string>()
    const keys = edge.when ? [edge.when] : []
    if (edge.default || !edge.when) keys.push('')
    for (const key of keys) {
      if (names.has(key)) invalid('分支存在多个匹配项 ' + edge.from + ' · ' + (key || '默认'))
      names.add(key)
    }
    routes.set(edge.from, names)
    const targets = links.get(edge.from) ?? []
    targets.push(edge.to)
    links.set(edge.from, targets)
  }
  const reachable = new Set([wf.entry_node])
  for (const id of reachable) {
    for (const target of links.get(id) ?? []) reachable.add(target)
  }
  const missing = [...nodes].filter(n => !reachable.has(n))
  if (missing.length) invalid('存在不可达节点 ' + missing.join(', '))
}
