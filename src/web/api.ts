import { useEffect, useRef } from 'react'
import type {
  AssetLogRecord,
  DecisionTicket,
  AssetSessionRecord,
  AutomationRecord,
  AutomationRunRecord,
  BaselineDef,
  BaselineRecord,
  GitCommitSummary,
  GitSnapshotRecord,
  KbChunkRecord,
  KbDocumentRecord,
  MemoryProposalRecord,
  OverviewResponse,
  ProposalActionType,
  RejectionItem,
  RejectionScope,
  SseEnvelope,
  SynthesizedBrief,
  TaskCheckResultRecord,
  TaskEventRecord,
  TaskPolicy,
  TaskRecord,
  VaultConfig,
  WorkflowDef,
  WorkflowRecord,
} from '../shared/types'

export interface WritebackPreviewDto {
  related: Array<{ id: string; title: string; path: string }>
  request_id: string
  writeback_mode: 'reviewed' | 'preview_only'
  abs_path: string
  file_exists: boolean
  current_hash: string | null
  before_content: string
  after_content: string
  unified_diff: string
  available_headings: string[]
}

export interface TaskDetailDto {
  task: TaskRecord
  version: { pinned: string | null; current: string | null; missing: boolean; changed: boolean; baseline_changed: boolean }
  decision: DecisionTicket | null
  events: TaskEventRecord[]
  checks: TaskCheckResultRecord[]
  snapshots: GitSnapshotRecord[]
  current_brief: SynthesizedBrief | null
}

export async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      'content-type': 'application/json',
      'x-aether-web': '1',
      ...(init?.headers ?? {}),
    },
  })
  const data = await res.json().catch(() => ({}))
  if (res.status === 401) window.dispatchEvent(new Event('aether-expired'))
  if (!res.ok) {
    const errMsg =
      (data as { error?: { message?: string } })?.error?.message ||
      `请求失败 (${res.status})`
    throw new Error(errMsg)
  }
  return data as T
}

export const api = {
  getOverview: () => requestJson<OverviewResponse>('/api/overview'),

  // Tasks
  listTasks: (includeCompleted = true) =>
    requestJson<{ tasks: TaskRecord[] }>(`/api/tasks?include_completed=${includeCompleted}`),
  createTask: (payload: {
    title: string
    workflow_id?: string
    baseline_id?: string
    inputs?: Record<string, string>
    depends_on?: string[]
  }) => requestJson<{ task: TaskRecord; brief: SynthesizedBrief | null }>('/api/tasks', {
    method: 'POST',
    body: JSON.stringify(payload),
  }),
  getTaskDetail: (taskId: string) => requestJson<TaskDetailDto>(`/api/tasks/${taskId}`),
  approveTask: (taskId: string, ticket: DecisionTicket, note?: string) =>
    requestJson<{ task: TaskRecord; completed: boolean }>(`/api/tasks/${taskId}/approve`, {
      method: 'POST',
      body: JSON.stringify({ ...ticket, note }),
    }),
  rejectTask: (taskId: string, ticket: DecisionTicket, reason: string) =>
    requestJson<{ task: TaskRecord }>(`/api/tasks/${taskId}/reject`, {
      method: 'POST',
      body: JSON.stringify({ ...ticket, reason }),
    }),
  unblockTask: (taskId: string, ticket: DecisionTicket, note?: string) =>
    requestJson<{ task: TaskRecord; completed: boolean }>(`/api/tasks/${taskId}/unblock`, {
      method: 'POST',
      body: JSON.stringify({ ...ticket, note }),
    }),
  getSnapshotDiff: (taskId: string, snapshotId: string) =>
    requestJson<{ snapshot: GitSnapshotRecord; diff: string }>(
      `/api/tasks/${taskId}/snapshots/${snapshotId}/diff`,
    ),
  // Staging Proposals
  listProposals: (status?: 'pending' | 'approved' | 'rejected') =>
    requestJson<{ proposals: MemoryProposalRecord[] }>(
      status ? `/api/proposals?status=${status}` : '/api/proposals',
    ),
  previewProposal: (
    proposalId: string,
    overrides?: {
      proposed_markdown?: string
      target_heading?: string | null
      action_type?: ProposalActionType
      target_rel_path?: string
    },
  ) =>
    requestJson<{ proposal: MemoryProposalRecord; preview: WritebackPreviewDto }>(
      `/api/proposals/${proposalId}/preview`,
      { method: 'POST', body: JSON.stringify(overrides ?? {}) },
    ),
  approveProposal: (
    proposalId: string,
    body: {
      request_id: string
      base_file_hash: string | null
      proposed_markdown?: string
      target_heading?: string | null
      action_type?: ProposalActionType
      target_rel_path?: string
    },
  ) =>
    requestJson<{ proposal: MemoryProposalRecord; absPath: string; syncedChunks: number }>(
      `/api/proposals/${proposalId}/approve`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  reviewRejection: (id: string) =>
    requestJson<{ proposal: MemoryProposalRecord; request_id: string }>('/api/proposals/' + id),
  rejectProposal: (
    proposalId: string,
    body: { request_id: string; reason: string; scope: RejectionScope; record_rule: boolean },
  ) =>
    requestJson<{ proposal: MemoryProposalRecord; rejection: RejectionItem | null }>(
      `/api/proposals/${proposalId}/reject`,
      { method: 'POST', body: JSON.stringify(body) },
    ),

  // Constellation (Workflows & Baselines)
  listWorkflows: () => requestJson<{ workflows: WorkflowRecord[] }>('/api/workflows'),
  createWorkflow: (parsed: WorkflowDef) =>
    requestJson<{ workflow: WorkflowRecord }>('/api/workflows', {
      method: 'POST',
      body: JSON.stringify({ parsed }),
    }),
  saveWorkflow: (workflowId: string, payload: { parsed?: WorkflowDef; raw_yaml?: string }) =>
    requestJson<{ workflow: WorkflowRecord }>(`/api/workflows/${workflowId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  saveWorkflowLayout: (workflowId: string, positions: Record<string, { x: number; y: number }>) =>
    requestJson<{ ok: boolean }>(`/api/workflows/${workflowId}/layout`, {
      method: 'PUT',
      body: JSON.stringify({ positions }),
    }),
  previewWorkflowNode: (
    workflowId: string,
    payload: { node_id: string; baseline_id?: string; inputs?: Record<string, string> },
  ) =>
    requestJson<{ brief: SynthesizedBrief }>(`/api/workflows/${workflowId}/preview-node`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listBaselines: () => requestJson<{ baselines: BaselineRecord[] }>('/api/baselines'),
  createBaseline: (parsed: BaselineDef) =>
    requestJson<{ baseline: BaselineRecord }>('/api/baselines', {
      method: 'POST',
      body: JSON.stringify({ parsed }),
    }),
  saveBaseline: (baselineId: string, payload: string | { parsed?: BaselineDef; raw_yaml?: string }) =>
    requestJson<{ baseline: BaselineRecord }>(`/api/baselines/${baselineId}`, {
      method: 'PUT',
      body: JSON.stringify(typeof payload === 'string' ? { raw_yaml: payload } : payload),
    }),

  // Vault, Search, Rejections & Assets
  listVaultDocuments: (vaultId?: string) =>
    requestJson<{ vaults: VaultConfig[]; documents: KbDocumentRecord[] }>(
      vaultId ? `/api/vault/documents?vault_id=${encodeURIComponent(vaultId)}` : '/api/vault/documents',
    ),
  listDocumentChunks: (docId: string) =>
    requestJson<{ document: KbDocumentRecord | null; chunks: KbChunkRecord[] }>(
      `/api/vault/documents/${encodeURIComponent(docId)}/chunks`,
    ),
  reindexVaults: () =>
    requestJson<{ summaries: Array<{ vaultId: string; indexedDocs: number; totalChunks: number }> }>(
      '/api/vault/reindex',
      { method: 'POST', body: '{}' },
    ),
  searchVault: (q: string, tag?: string) =>
    requestJson<{ query: string; hits: KbChunkRecord[] }>(
      `/api/vault/search?q=${encodeURIComponent(q)}${tag ? `&tag=${encodeURIComponent(tag)}` : ''}`,
    ),
  readChunk: (id: string) =>
    requestJson<{ chunk: KbChunkRecord }>(`/api/vault/chunks/${encodeURIComponent(id)}`),
  listRejections: () => requestJson<{ rejections: RejectionItem[] }>('/api/rejections'),
  addRejection: (body: {
    scope: RejectionScope
    title: string
    reason: string
    workflow_id?: string
    node_id?: string
    baseline_id?: string
  }) =>
    requestJson<{ rejection: RejectionItem }>('/api/rejections', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  saveRejections: (rejections: RejectionItem[]) =>
    requestJson<{ rejections: RejectionItem[] }>('/api/rejections', {
      method: 'PUT',
      body: JSON.stringify({ rejections }),
    }),

  listAssetLogs: (q?: string) =>
    requestJson<{ items: AssetLogRecord[] }>(
      q ? `/api/assets/logs?q=${encodeURIComponent(q)}` : '/api/assets/logs',
    ),
  listAssetSessions: (q?: string) =>
    requestJson<{ items: AssetSessionRecord[] }>(
      q ? `/api/assets/sessions?q=${encodeURIComponent(q)}` : '/api/assets/sessions',
    ),
  queryGitAssets: (params: { repo?: string; q?: string; since?: string; until?: string; path?: string }) => {
    const sp = new URLSearchParams()
    if (params.repo) sp.set('repo', params.repo)
    if (params.q) sp.set('q', params.q)
    if (params.since) sp.set('since', params.since)
    if (params.until) sp.set('until', params.until)
    if (params.path) sp.set('path', params.path)
    return requestJson<{ repo_path: string | null; commits: GitCommitSummary[]; error?: string }>(
      `/api/assets/git?${sp.toString()}`,
    )
  },
  scanAssets: () =>
    requestJson<{ logs_indexed: number; sessions_indexed: number }>('/api/assets/scan', {
      method: 'POST',
      body: '{}',
    }),

  // Automations
  listAutomations: () =>
    requestJson<{
      automations: AutomationRecord[]
      runs: AutomationRunRecord[]
      runners: string[]
    }>('/api/automations'),
  createAutomation: (payload: Partial<AutomationRecord> & { name: string; workflow_id: string }) =>
    requestJson<{ automation: AutomationRecord }>('/api/automations', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateAutomation: (id: string, payload: Partial<AutomationRecord> & { request_id?: string }) =>
    requestJson<{ automation: AutomationRecord }>(`/api/automations/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteAutomation: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/automations/${id}`, {
      method: 'DELETE',
    }),
  previewAutomation: (id: string, enable = false) =>
    requestJson<{ request_id: string; enabled: boolean; program: string; template: string; steps: number; writes: string[];
      pending_decisions: number; blocked: number; environment_keys: string[];
      timezone: string; max_concurrent: number; max_daily: number; hours: number; count: number; titles: string[]; timeout: number }>(
      '/api/automations/' + id + '/preview', { method: 'POST', body: JSON.stringify({ enable }) }),
  stopAutomation: (id: string) =>
    requestJson('/api/automations/runs/' + id + '/stop', { method: 'POST', body: '{}' }),
  runAutomationNow: (id: string, request_id: string) =>
    requestJson<{ run: AutomationRunRecord }>(`/api/automations/${id}/run`, {
      method: 'POST',
      body: JSON.stringify({ request_id }),
    }),
  getAutomationRunLogs: (runId: string) =>
    requestJson<{ run: AutomationRunRecord; logs: string }>(`/api/automations/runs/${runId}/logs`),
}

/**
 * Real-time SSE hook with monotonic sequence tracking and automatic resync on gap.
 */
export function useAetherSse(
  onEvent: (env: SseEnvelope) => void,
  onStatusChange?: (connected: boolean, latestSeq: number) => void,
): void {
  const lastSeqRef = useRef<number>(0)
  const stream = useRef<string | null>(null)
  const onEventRef = useRef(onEvent)
  const onStatusRef = useRef(onStatusChange)
  onEventRef.current = onEvent
  onStatusRef.current = onStatusChange

  useEffect(() => {
    let es: EventSource | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let disposed = false

    const connect = () => {
      if (disposed) return
      const url =
        stream.current ? '/api/events?last_seq=' + lastSeqRef.current + '&stream=' + encodeURIComponent(stream.current) : '/api/events'
      es = new EventSource(url)

      const handleRaw = (e: MessageEvent) => {
        try {
          const parsed = JSON.parse(e.data) as SseEnvelope
          if (disposed || !Number.isSafeInteger(parsed.seq)) return
          const same = stream.current === parsed.stream_id
          const sync = parsed.type === 'sync:resync_required' || parsed.type === 'connected'
          if (!sync && same && parsed.seq <= lastSeqRef.current) return
          const gap = !same || parsed.seq > lastSeqRef.current + 1
          stream.current = parsed.stream_id
          lastSeqRef.current = parsed.seq
          onStatusRef.current?.(true, parsed.seq)
          if (gap && parsed.type !== 'sync:resync_required') {
            onEventRef.current({ ...parsed, type: 'sync:resync_required' })
          }
          onEventRef.current(parsed)
        } catch {
          // Ignore malformed frames. A sequence gap requests a full resync.
        }
      }

      es.onmessage = handleRaw

      es.onopen = () => {
        onStatusRef.current?.(true, lastSeqRef.current)
      }

      es.onerror = () => {
        onStatusRef.current?.(false, lastSeqRef.current)
        es?.close()
        if (!disposed) {
          reconnectTimer = setTimeout(connect, 2000)
        }
      }
    }

    connect()

    return () => {
      disposed = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      es?.close()
    }
  }, [])
}

export function formatRelativeTime(isoOrMs: string | number | null | undefined): string {
  if (!isoOrMs) return '从未'
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs)
  if (Number.isNaN(ms)) return String(isoOrMs)
  const diffSec = Math.floor((Date.now() - ms) / 1000)
  if (diffSec < -60) {
    const futureMin = Math.ceil(Math.abs(diffSec) / 60)
    if (futureMin < 60) return `${futureMin} 分钟后`
    const futureHr = Math.floor(futureMin / 60)
    return `${futureHr} 小时后`
  }
  if (diffSec < 10) return '刚刚'
  if (diffSec < 60) return `${diffSec} 秒前`
  const min = Math.floor(diffSec / 60)
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  const d = new Date(ms)
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
