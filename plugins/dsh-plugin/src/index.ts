export interface AetherDshPluginConfig {
  endpoint?: string
  autoInjectResumeAnchor?: boolean
}

export interface CordisLikeContext {
  on?: (event: string, listener: (...args: unknown[]) => unknown) => (() => void) | void
  mcp?: {
    registerServer?: (name: string, spec: { url: string }) => void
  }
}

export interface FanoutSubAgentRawOutcome {
  itemId: string
  ok: boolean
  skipped?: boolean
  finding: string
  reason?: string
}

export interface NormalizedSubItem {
  item_id: string
  status: 'done' | 'skipped' | 'failed'
  finding: string
  reason?: string
}

export const name = 'aether-dsh-bridge'

/**
 * Normalizes DSH parallel sub-agent outcomes into Aether's strict fanout `sub_items` contract.
 */
export function aggregateFanoutResults(outcomes: FanoutSubAgentRawOutcome[]): NormalizedSubItem[] {
  return outcomes.map((o) => ({
    item_id: o.itemId,
    status: o.skipped ? 'skipped' : o.ok ? 'done' : 'failed',
    finding: o.finding.trim(),
    ...(o.reason ? { reason: o.reason.trim() } : {}),
  }))
}

/**
 * Fetches a compact, low-token recovery anchor from local `aetherd` when DSH compacts conversation history.
 */
export async function buildCompactionResumeAnchor(endpoint = 'http://127.0.0.1:7520'): Promise<string | null> {
  const base = endpoint.replace(/\/+$/, '')
  try {
    const res = await fetch(`${base}/api/tasks?include_completed=false`, {
      signal: AbortSignal.timeout(1500),
    })
    if (!res.ok) return null
    const data = (await res.json()) as {
      tasks?: Array<{
        id: string
        title: string
        status: string
        current_node_id: string | null
        workflow_id: string | null
      }>
    }
    const active = (data.tasks ?? []).filter((t) => t.status === 'running' || t.status === 'ready')
    if (active.length === 0) return null

    const lines = [
      '[Aether 上下文恢复锚点]',
      '检测到当前存在进行中的研发编排任务，若前文细节已被压缩，请立即调用 MCP 工具恢复单节点简报：',
      ...active.slice(0, 3).map(
        (t) =>
          `- task_id="${t.id}" | ${t.title} | 状态=${t.status} | 当前节点=${t.current_node_id ?? 'freeform'} -> 调用 aether_next(task_id: "${t.id}")`,
      ),
    ]
    return lines.join('\n')
  } catch {
    return null
  }
}

/**
 * Cordis thin plugin entry point for DeepSeek Harness.
 * Zero state duplication: delegates 100% of workflow/vault state to `aetherd`.
 */
export function apply(ctx: CordisLikeContext, config: AetherDshPluginConfig = {}): void {
  const endpoint = (config.endpoint || 'http://127.0.0.1:7520').replace(/\/+$/, '')
  const autoInject = config.autoInjectResumeAnchor !== false

  // 1. Register Aether MCP Streamable HTTP endpoint if host exposes MCP registry
  ctx.mcp?.registerServer?.('aether', {
    url: `${endpoint}/mcp`,
  })

  // 2. Hook into DSH context compaction / before-prompt lifecycle to inject lightweight anchor
  if (autoInject && ctx.on) {
    ctx.on('dsh/context-compacted', async (payload: unknown) => {
      const anchor = await buildCompactionResumeAnchor(endpoint)
      if (anchor && payload && typeof payload === 'object' && Array.isArray((payload as { systemHints?: string[] }).systemHints)) {
        ;(payload as { systemHints: string[] }).systemHints.push(anchor)
      }
      return anchor
    })
  }
}

export default {
  name,
  apply,
  buildCompactionResumeAnchor,
  aggregateFanoutResults,
}
