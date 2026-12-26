import {
  BookOpen,
  CalendarClock,
  Check,
  Copy,
  Kanban,
  Moon,
  Network,
  PlugZap,
  Plus,
  Sun,
  X,
} from 'lucide-react'
import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  BaselineRecord,
  MemoryProposalRecord,
  OverviewResponse,
  RejectionItem,
  SseEnvelope,
  TaskRecord,
  WorkflowRecord,
} from '../shared/types'
import { api, requestJson, useAetherSse } from './api'
import { AutomationsView } from './views/AutomationsView'
import { VaultAssetsView } from './views/VaultAssetsView'
import { WorkbenchView } from './views/WorkbenchView'

const ConstellationView = lazy(() =>
  import('./views/ConstellationView').then((m) => ({ default: m.ConstellationView })),
)

type MainTab = 'workbench' | 'constellation' | 'vault' | 'automations'

interface ToastItem {
  id: number
  text: string
  isError?: boolean
}

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<MainTab>('workbench')
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    localStorage.getItem('aether-theme') === 'dark' ? 'dark' : 'light',
  )

  const [overview, setOverview] = useState<OverviewResponse | null>(null)
  const [tasks, setTasks] = useState<TaskRecord[]>([])
  const [proposals, setProposals] = useState<MemoryProposalRecord[]>([])
  const [workflows, setWorkflows] = useState<WorkflowRecord[]>([])
  const [baselines, setBaselines] = useState<BaselineRecord[]>([])
  const [rejections, setRejections] = useState<RejectionItem[]>([])

  const [sseConnected, setSseConnected] = useState(true)
  const [latestSeq, setLatestSeq] = useState(0)
  const [automationRevision, setAutomationRevision] = useState(0)
  const [liveLogTick, setLiveLogTick] = useState<{ runId: string; chunk: string } | null>(null)
  const [focusTaskId, setFocusTaskId] = useState<string | null>(null)

  // Modals
  const [newTaskOpen, setNewTaskOpen] = useState(false)
  const [mcpGuideOpen, setMcpGuideOpen] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  // New Task Form
  const [ntMode, setNtMode] = useState<'workflow' | 'freeform'>('freeform')
  const [acceptance, setAcceptance] = useState('')
  const [nextAction, setNextAction] = useState('')
  const [ntTitle, setNtTitle] = useState('')
  const [ntWfId, setNtWfId] = useState('')
  const [ntBlId, setNtBlId] = useState('')
  const [ntInputs, setNtInputs] = useState<Record<string, string>>({})
  const [ntBusy, setNtBusy] = useState(false)

  // Toasts
  const [toasts, setToasts] = useState<ToastItem[]>([])

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    localStorage.setItem('aether-theme', theme)
  }, [theme])

  const notify = useCallback((text: string, isError = false) => {
    const id = Date.now() + Math.random()
    setToasts((prev) => [...prev.slice(-3), { id, text, isError }])
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id))
    }, 3600)
  }, [])

  useEffect(() => {
    const followLink = () => {
      const [view, params] = window.location.hash.split('?')
      if (view !== '#workbench') return
      const id = new URLSearchParams(params).get('task')
      if (!id) return
      if (!/^tsk_[\w-]+$/.test(id)) { notify('任务链接无效', true); return }
      setActiveTab('workbench')
      setFocusTaskId(id)
    }
    followLink()
    window.addEventListener('hashchange', followLink)
    return () => window.removeEventListener('hashchange', followLink)
  }, [notify])

  const refreshGeneration = useRef(0)
  const refreshAll = useCallback(async () => {
    const generation = ++refreshGeneration.current
    try {
      const [ov, tk, pr, wf, bl, rj] = await Promise.all([
        api.getOverview(),
        api.listTasks(true),
        api.listProposals(),
        api.listWorkflows(),
        api.listBaselines(),
        api.listRejections(),
      ])
      if (generation !== refreshGeneration.current) return
      setOverview(ov)
      setTasks(tk.tasks)
      setProposals(pr.proposals)
      setWorkflows(wf.workflows)
      setBaselines(bl.baselines)
      setRejections(rj.rejections)
      setLatestSeq(ov.event_seq)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }, [notify])

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  // Coalesce bursts without silently dropping the last change.
  const refreshTimer = useRef<number | undefined>(undefined)
  const needsFullRefresh = useRef(false)
  useEffect(() => () => window.clearTimeout(refreshTimer.current), [])
  const scheduleRefresh = (all: boolean) => {
    needsFullRefresh.current ||= all
    if (refreshTimer.current !== undefined) return
    refreshTimer.current = window.setTimeout(async () => {
      refreshTimer.current = undefined
      if (needsFullRefresh.current) {
        needsFullRefresh.current = false
        await refreshAll()
        return
      }
      const generation = refreshGeneration.current
      try {
        const [ov, tk] = await Promise.all([api.getOverview(), api.listTasks(true)])
        if (generation === refreshGeneration.current) {
          setOverview(ov)
          setTasks(tk.tasks)
        }
      } catch { void refreshAll() }
    }, 75)
  }

  // Real-time SSE Event Bus Subscription
  useAetherSse(
    (env: SseEnvelope) => {
      if (env.type === 'automation:updated' || env.type === 'sync:resync_required') {
        setAutomationRevision(n => n + 1)
      }
      if (env.type === 'automation:log') {
        const runId = String(env.payload.run_id ?? '')
        const chunk = String(env.payload.chunk ?? '')
        if (runId && chunk) setLiveLogTick({ runId, chunk })
        return
      }
      if (
        env.type === 'sync:resync_required' ||
        env.type === 'task:updated' ||
        env.type === 'proposal:updated' ||
        env.type === 'vault:synced' ||
        env.type === 'graph:updated' ||
        env.type === 'automation:updated'
      ) {
        scheduleRefresh(env.type !== 'task:updated')
      }
    },
    (connected, seq) => {
      setSseConnected(connected)
      if (connected) setLatestSeq(seq)
    },
  )

  const selectedNewTaskWf = useMemo(
    () => workflows.find((w) => w.id === ntWfId) ?? workflows[0] ?? null,
    [workflows, ntWfId],
  )

  useEffect(() => {
    if (!selectedNewTaskWf) return
    const defaults: Record<string, string> = {}
    for (const inp of selectedNewTaskWf.parsed.inputs) {
      if (inp.default) defaults[inp.key] = inp.default
    }
    setNtInputs(defaults)
  }, [selectedNewTaskWf?.id])

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault()
    setNtBusy(true)
    try {
      const res = await api.createTask({
        title:
          ntTitle.trim() ||
          (ntMode === 'workflow' && selectedNewTaskWf
            ? `${selectedNewTaskWf.name} 任务`
            : '自由研发任务'),
        workflow_id: ntMode === 'workflow' ? selectedNewTaskWf?.id : undefined,
        baseline_id: ntBlId || undefined,
        inputs: ntMode === 'workflow' ? ntInputs : { acceptance: acceptance.trim(), next_action: nextAction.trim() },
      })
      setNewTaskOpen(false)
      setNtTitle('')
      setAcceptance('')
      setNextAction('')
      setActiveTab('workbench')
      setFocusTaskId(res.task.id)
      notify(`已创建任务 ${res.task.id}，已为您生成入口简报`)
      await refreshAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    } finally {
      setNtBusy(false)
    }
  }

  const copySnippet = (key: string, text: string) => {
    void navigator.clipboard.writeText(text)
    setCopiedKey(key)
    setTimeout(() => setCopiedKey(null), 1800)
  }

  const attentionCount =
    (overview?.counts.needs_you_tasks ?? 0) + (overview?.counts.pending_proposals ?? 0)
  const primaryVault = overview?.vaults?.[0]
  const disconnect = async () => {
    await requestJson('/api/session', { method: 'DELETE' })
    window.dispatchEvent(new Event('aether-expired'))
  }

  return (
    <div className="app-shell">
      {/* Top Global Header */}
      <header className="topbar">
        <div className="brand-cluster">
          <div className="brand-mark">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
              <circle cx="12" cy="12" r="8" stroke="currentColor" strokeWidth="2" opacity="0.92" />
              <path
                d="M6.5 15.2C9.3 10.2 14.7 10.2 17.5 15.2"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              />
              <circle cx="12" cy="8.2" r="2" fill="currentColor" />
            </svg>
          </div>
          <div>
            <div className="brand-title">
              Aether
              <span className="badge badge-brand" style={{ fontSize: 10, padding: '1px 6px' }}>
                v1.0
              </span>
            </div>
            <div className="brand-sub">任务交接与项目记忆</div>
          </div>
        </div>

        {/* Center Four-View Segmented Pills */}
        <nav className="nav-pills">
          <button
            className={`nav-pill ${activeTab === 'workbench' ? 'active' : ''}`}
            onClick={() => setActiveTab('workbench')}
          >
            <Kanban size={15} />
            工作台
            {attentionCount > 0 && (
              <span className={`nav-badge ${overview?.counts.needs_you_tasks ? 'urgent' : ''}`}>
                {attentionCount}
              </span>
            )}
          </button>

          <button
            className={`nav-pill ${activeTab === 'constellation' ? 'active' : ''}`}
            onClick={() => setActiveTab('constellation')}
          >
            <Network size={15} />
            流程模板
          </button>

          <button
            className={`nav-pill ${activeTab === 'vault' ? 'active' : ''}`}
            onClick={() => setActiveTab('vault')}
          >
            <BookOpen size={15} />
            知识与资产
          </button>

          <button
            className={`nav-pill ${activeTab === 'automations' ? 'active' : ''}`}
            onClick={() => setActiveTab('automations')}
          >
            <CalendarClock size={15} />
            自动化
          </button>
        </nav>

        {/* Right Status & Actions */}
        <div className="topbar-actions">
          <div
            className="vault-status-pill"
            onClick={() => setActiveTab('vault')}
            title="点击查看本地 Markdown 唯一事实源与双向索引状态"
          >
            <span className={`status-dot ${sseConnected ? '' : 'offline'}`} />
            <span>
              Vault <strong>{primaryVault?.doc_count ?? 0}</strong> 篇 ·{' '}
              <strong>{primaryVault?.chunk_count ?? 0}</strong> 节
            </span>
            <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-faint)' }}>
              #{latestSeq}
            </span>
          </div>

          <button
            className="btn btn-sm"
            onClick={() => setMcpGuideOpen(true)}
            title="查看跨宿主 MCP 一键接入配置"
          >
            <PlugZap size={14} color="var(--brand)" /> 宿主接入
          </button>

          <button
            className="btn btn-icon btn-sm"
            onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
            title="切换清透亮色 / 深邃暗色主题"
          >
            {theme === 'light' ? <Moon size={15} /> : <Sun size={15} />}
          </button>

          <button className="btn btn-sm" onClick={disconnect}>断开</button>
          <button className="btn btn-primary btn-sm" onClick={() => setNewTaskOpen(true)}>
            <Plus size={14} /> 发起任务
          </button>
        </div>
      </header>

      {/* Main Active View */}
      <main className="main-viewport">
        {activeTab === 'workbench' && (
          <WorkbenchView
            overview={overview}
            tasks={tasks}
            proposals={proposals}
            workflows={workflows}
            baselines={baselines}
            focusTaskId={focusTaskId}
            onClearFocusTask={() => setFocusTaskId(null)}
            onOpenNewTaskModal={() => { setNtMode('freeform'); setNewTaskOpen(true) }}
            onRefreshAll={refreshAll}
            notify={notify}
          />
        )}

        {activeTab === 'constellation' && (
          <Suspense fallback={<div className="empty-box" style={{ margin: 'auto' }}>正在加载知识星图拓扑引擎...</div>}>
            <ConstellationView
              workflows={workflows}
              baselines={baselines}
              rejections={rejections}
              onRefreshAll={refreshAll}
              notify={notify}
            />
          </Suspense>
        )}

        {activeTab === 'vault' && (
          <VaultAssetsView
            rejections={rejections}
            onRefreshAll={refreshAll}
            notify={notify}
          />
        )}

        {activeTab === 'automations' && (
          <AutomationsView
            workflows={workflows}
            baselines={baselines}
            liveLogTick={liveLogTick}
            revision={automationRevision}
            onJumpToTask={(taskId) => {
              setActiveTab('workbench')
              setFocusTaskId(taskId)
            }}
            onRefreshAll={refreshAll}
            notify={notify}
          />
        )}
      </main>

      {/* New Task Modal */}
      {newTaskOpen && (
        <div className="modal-backdrop" onClick={() => setNewTaskOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div
              style={{
                padding: '15px 18px',
                borderBottom: '1px solid var(--border-subtle)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <div style={{ fontWeight: 700, fontSize: 15 }}>新建任务</div>
              <button className="btn btn-icon btn-sm" onClick={() => setNewTaskOpen(false)}>
                <X size={15} />
              </button>
            </div>

            <form
              onSubmit={handleCreateTask}
              style={{ padding: 18, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 12 }}
            >
              <div className="subtabs" style={{ alignSelf: 'flex-start' }}>
                <button
                  type="button"
                  className={`subtab ${ntMode === 'workflow' ? 'active' : ''}`}
                  onClick={() => setNtMode('workflow')}
                >
                  流程模板
                </button>
                <button
                  type="button"
                  className={`subtab ${ntMode === 'freeform' ? 'active' : ''}`}
                  onClick={() => setNtMode('freeform')}
                >
                  快速任务
                </button>
              </div>

              <div>
                <label className="field-label">任务标题</label>
                <input
                  className="input"
                  placeholder="例如：检查文档中的失效链接"
                  value={ntTitle}
                  onChange={(e) => setNtTitle(e.target.value)}
                  required
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                {ntMode === 'freeform' && (
                  <>
                    <label className="field-label">完成条件（可选）</label>
                    <input className="input" placeholder="例如，两章示例都能独立运行" value={acceptance}
                      onChange={e => setAcceptance(e.target.value)} />
                    <label className="field-label">下一步（可选）</label>
                    <input className="input" placeholder="先核对哪一项？" value={nextAction}
                      onChange={e => setNextAction(e.target.value)} />
                  </>
                )}
                {ntMode === 'workflow' && (
                  <div>
                    <label className="field-label">选择流程模板</label>
                    <select
                      className="select"
                      value={selectedNewTaskWf?.id ?? ''}
                      onChange={(e) => setNtWfId(e.target.value)}
                    >
                      {workflows.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div>
                  <label className="field-label">项目设置</label>
                  <select
                    className="select"
                    value={ntBlId}
                    onChange={(e) => setNtBlId(e.target.value)}
                  >
                    <option value="">(不关联项目)</option>
                    {baselines.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {ntMode === 'workflow' &&
                selectedNewTaskWf &&
                selectedNewTaskWf.parsed.inputs.length > 0 && (
                  <div
                    style={{
                      padding: 12,
                      borderRadius: 10,
                      background: 'var(--bg-subtle)',
                      border: '1px solid var(--border-subtle)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 9,
                    }}
                  >
                    <div className="field-label" style={{ marginBottom: 0 }}>
                      流程参数 ({selectedNewTaskWf.parsed.inputs.length})
                    </div>
                    {selectedNewTaskWf.parsed.inputs.map((inp) => (
                      <div key={inp.key}>
                        <label style={{ fontSize: 11.5, color: 'var(--text-secondary)', display: 'block', marginBottom: 3 }}>
                          <span className="mono" style={{ fontWeight: 600 }}>
                            {inp.key}
                          </span>
                          {inp.required ? ' *' : ''} — {inp.description}
                        </label>
                        <input
                          className="input"
                          required={Boolean(inp.required)}
                          placeholder={inp.default || `输入 ${inp.key}...`}
                          value={ntInputs[inp.key] ?? ''}
                          onChange={(e) =>
                            setNtInputs((prev) => ({ ...prev, [inp.key]: e.target.value }))
                          }
                        />
                      </div>
                    ))}
                  </div>
                )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
                <button type="button" className="btn" onClick={() => setNewTaskOpen(false)}>
                  取消
                </button>
                <button type="submit" className="btn btn-primary" disabled={ntBusy}>
                  创建任务并查看简报
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Cross-Host MCP Connection Guide Modal */}
      {mcpGuideOpen && (
        <div className="modal-backdrop" onClick={() => setMcpGuideOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div
              style={{
                padding: '15px 18px',
                borderBottom: '1px solid var(--border-subtle)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <div style={{ fontWeight: 700, fontSize: 15 }}>跨宿主统一接入 Aether (MCP & DSH Plugin)</div>
              <button className="btn btn-icon btn-sm" onClick={() => setMcpGuideOpen(false)}>
                <X size={15} />
              </button>
            </div>

            <div style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto' }}>
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 5 }}>
                  <span className="field-label" style={{ marginBottom: 0 }}>
                    1. 本机标准输入输出连接 · 凭据由本机自动读取
                  </span>
                  <button
                    className="btn btn-sm"
                    onClick={() =>
                      copySnippet(
                        'http',
                        JSON.stringify(
                          { mcpServers: { aether: { command: 'aether', args: ['mcp'] } } },
                          null,
                          2,
                        ),
                      )
                    }
                  >
                    {copiedKey === 'http' ? <Check size={12} /> : <Copy size={12} />} 复制 JSON
                  </button>
                </div>
                <pre className="markdown-preview" style={{ margin: 0 }}>
                  {JSON.stringify(
                    { mcpServers: { aether: { command: 'aether', args: ['mcp'] } } },
                    null,
                    2,
                  )}
                </pre>
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 5 }}>
                  <span className="field-label" style={{ marginBottom: 0 }}>
                    2. Claude Code · 需先将 aether 加入 PATH
                  </span>
                  <button
                    className="btn btn-sm"
                    onClick={() =>
                      copySnippet(
                        'stdio',
                        'claude mcp add --transport stdio aether -- aether mcp',
                      )
                    }
                  >
                    {copiedKey === 'stdio' ? <Check size={12} /> : <Copy size={12} />} 复制命令
                  </button>
                </div>
                <pre className="markdown-preview" style={{ margin: 0 }}>
                  claude mcp add --transport stdio aether -- aether mcp
                </pre>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Bottom-Right Toast Notifications */}
      <div className="toast-stack">
        {toasts.map((t) => (
          <div key={t.id} className={`toast-item ${t.isError ? 'error' : ''}`}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  )
}
