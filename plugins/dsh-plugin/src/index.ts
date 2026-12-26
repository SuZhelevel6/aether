import { readFileSync } from 'node:fs'

export interface AetherDshPluginConfig {
  endpoint?: string
  taskId?: string
  token?: string
  tokenFile?: string
  autoInjectResumeAnchor?: boolean
}

export interface CordisLikeContext {
  on?: (event: string, listener: (...args: unknown[]) => unknown) => (() => void) | void
  mcp?: {
    registerServer?: (name: string, spec: { url: string; headers?: Record<string, string> }) => void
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
function localEndpoint(endpoint: string) {
  const url = new URL(endpoint)
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Only an explicit loopback endpoint is supported.')
  }
  return url.origin
}

export async function buildCompactionResumeAnchor(
  endpoint = 'http://127.0.0.1:7520', taskId?: string, token?: string,
): Promise<string | null> {
  if (!taskId || !/^tsk_[\w-]+$/.test(taskId) || !token) return null
  try {
    const res = await fetch(localEndpoint(endpoint) + '/api/anchor/' + taskId, {
      signal: AbortSignal.timeout(1500), redirect: 'error', headers: { authorization: 'Bearer ' + token },
    })
    if (!res.ok) return null
    const task = await res.json() as { id: string; status: string }
    if (task.id !== taskId || !['running', 'ready'].includes(task.status)) return null
    return '[Aether] 仅恢复本次绑定的任务。调用 aether_next(task_id: "' + task.id + '")，先核对当前状态。'
  } catch { return null }
}

/**
 * Cordis thin plugin entry point for DeepSeek Harness.
 * Zero state duplication: delegates 100% of workflow/vault state to `aetherd`.
 */
export function apply(ctx: CordisLikeContext, config: AetherDshPluginConfig = {}): void {
  const endpoint = localEndpoint(config.endpoint || 'http://127.0.0.1:7520')
  const token = config.token || process.env.AETHER_MCP_TOKEN || (config.tokenFile ? readFileSync(config.tokenFile, 'utf8').trim() : undefined)
  const taskId = config.taskId || process.env.AETHER_TASK_ID
  const autoInject = config.autoInjectResumeAnchor !== false

  // 1. Register Aether MCP Streamable HTTP endpoint if host exposes MCP registry
  ctx.mcp?.registerServer?.('aether', {
    url: endpoint + '/mcp',
    headers: token ? { Authorization: 'Bearer ' + token } : undefined,
  })

  // 2. Hook into DSH context compaction / before-prompt lifecycle to inject lightweight anchor
  if (autoInject && ctx.on) {
    ctx.on('dsh/context-compacted', async (payload: unknown) => {
      const anchor = await buildCompactionResumeAnchor(endpoint, taskId, token)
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
