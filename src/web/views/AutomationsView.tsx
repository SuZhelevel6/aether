import {
  CalendarClock,
  ExternalLink,
  Pause,
  Play,
  Plus,
  Shield,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import React, { useCallback, useEffect, useState } from 'react'
import type {
  AutomationRecord,
  AutomationRunRecord,
  BaselineRecord,
  WorkflowRecord,
} from '../../shared/types'
import { api, formatRelativeTime } from '../api'

interface AutomationsViewProps {
  workflows: WorkflowRecord[]
  baselines: BaselineRecord[]
  liveLogTick: { runId: string; chunk: string } | null
  onJumpToTask: (taskId: string) => void
  onRefreshAll: () => void
  notify: (msg: string, isError?: boolean) => void
}

export const AutomationsView: React.FC<AutomationsViewProps> = ({
  workflows,
  baselines,
  liveLogTick,
  onJumpToTask,
  onRefreshAll,
  notify,
}) => {
  const [automations, setAutomations] = useState<AutomationRecord[]>([])
  const [runs, setRuns] = useState<AutomationRunRecord[]>([])
  const [runners, setRunners] = useState<string[]>([])
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [runLogText, setRunLogText] = useState<string>('')
  const [createOpen, setCreateOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  // Create Modal Fields
  const [formName, setFormName] = useState('')
  const [formCron, setFormCron] = useState('')
  const [formWfId, setFormWfId] = useState('')
  const selectedWorkflowId = workflows.find((w) => w.id === formWfId)?.id ?? workflows[0]?.id ?? ''
  const [formBlId, setFormBlId] = useState('')
  const [formRunner, setFormRunner] = useState('claude')
  const [formTimeout, setFormTimeout] = useState(900)

  const loadData = useCallback(async () => {
    try {
      const res = await api.listAutomations()
      setAutomations(res.automations)
      setRuns(res.runs)
      setRunners(res.runners)
      if (res.runners.length > 0 && !res.runners.includes(formRunner)) {
        setFormRunner(res.runners[0])
      }
      if (!selectedRunId && res.runs.length > 0) {
        setSelectedRunId(res.runs[0].id)
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }, [selectedRunId, formRunner, notify])

  useEffect(() => {
    void loadData()
  }, [loadData])

  useEffect(() => {
    if (!selectedRunId) {
      setRunLogText('')
      return
    }
    api
      .getAutomationRunLogs(selectedRunId)
      .then((res) => setRunLogText(res.logs || '(尚无日志输出)'))
      .catch(() => {})
  }, [selectedRunId, runs])

  // Stream live log chunks from SSE
  useEffect(() => {
    if (liveLogTick && liveLogTick.runId === selectedRunId) {
      setRunLogText((prev) =>
        prev === '(尚无日志输出)' ? liveLogTick.chunk : prev + liveLogTick.chunk,
      )
    }
  }, [liveLogTick, selectedRunId])

  const handleRunNow = async (auto: AutomationRecord) => {
    setBusy(true)
    try {
      const res = await api.runAutomationNow(auto.id)
      setSelectedRunId(res.run.id)
      notify(
        res.run.status === 'skipped_overlap'
          ? '单飞锁生效：上一个实例仍在运行，已跳过重叠调度'
          : `已拉起无头进程组 (Run ${res.run.id})`,
      )
      await loadData()
      onRefreshAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    } finally {
      setBusy(false)
    }
  }

  const handleToggleEnabled = async (auto: AutomationRecord) => {
    try {
      await api.updateAutomation(auto.id, { enabled: !auto.enabled })
      notify(auto.enabled ? `已暂停定时规则「${auto.name}」` : `已启用定时规则「${auto.name}」`)
      await loadData()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleDelete = async (auto: AutomationRecord) => {
    if (!window.confirm(`确定删除定时规则「${auto.name}」吗？`)) return
    try {
      await api.deleteAutomation(auto.id)
      notify('已删除无头调度规则')
      await loadData()
      onRefreshAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      await api.createAutomation({
        name: formName.trim() || '新建无头调度',
        cron_expr: formCron.trim() || null,
        workflow_id: selectedWorkflowId,
        baseline_id: formBlId || null,
        runner_id: formRunner,
        timeout_sec: Number(formTimeout) || 900,
        allow_overlap: false,
        policy: 'non_destructive',
      })
      setCreateOpen(false)
      notify('已创建定时无头调度规则')
      await loadData()
      onRefreshAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    } finally {
      setBusy(false)
    }
  }

  const statusBadgeClass = (st: AutomationRunRecord['status']) => {
    switch (st) {
      case 'succeeded':
        return 'badge-emerald'
      case 'running':
        return 'badge-brand'
      case 'paused_needs_you':
        return 'badge-amber'
      case 'skipped_overlap':
        return 'badge-neutral'
      default:
        return 'badge-rose'
    }
  }

  return (
    <div className="view-scroll">
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 16,
          flexWrap: 'wrap',
          gap: 10,
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: 17 }}>Cron 无头调度与单飞进程组中心</h2>
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 2 }}>
            所有后台任务默认运行在 <code className="mono">non_destructive</code> 物理安全策略与独立进程组超时保护下，遇写操作或人工关卡自动挂起等待你裁决。
          </div>
        </div>
        <button className="btn btn-primary" onClick={() => setCreateOpen(true)}>
          <Plus size={14} /> 新建定时规则
        </button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '430px minmax(0, 1fr)', gap: 16 }}>
        {/* Left: Automation Rule Cards */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {automations.length === 0 ? (
            <div className="card empty-box">
              暂无定时规则。点击右上角「新建定时规则」配置自动化任务。
            </div>
          ) : (
            automations.map((auto) => (
              <div key={auto.id} className="card" style={{ padding: 15 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 14 }}>{auto.name}</div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 6 }}>
                      <span className="badge badge-brand mono">
                        <CalendarClock size={11} /> {auto.cron_expr || '仅手动触发'}
                      </span>
                      <span className="badge badge-violet">{auto.workflow_id}</span>
                      <span className="badge badge-neutral mono">runner: {auto.runner_id}</span>
                      <span className="badge badge-emerald">
                        <Shield size={10} /> 单飞锁 · {auto.policy}
                      </span>
                    </div>
                  </div>
                  <span className={`badge ${auto.enabled ? 'badge-emerald' : 'badge-neutral'}`}>
                    {auto.enabled ? '已启用' : '已暂停'}
                  </span>
                </div>

                <div
                  style={{
                    marginTop: 10,
                    paddingTop: 10,
                    borderTop: '1px solid var(--border-subtle)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    fontSize: 11.5,
                    color: 'var(--text-muted)',
                  }}
                >
                  <div>
                    下次运行：{auto.enabled ? formatRelativeTime(auto.next_run_at) : '已暂停'} · 超时 {auto.timeout_sec}s
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      className="btn btn-sm"
                      onClick={() => handleToggleEnabled(auto)}
                      title={auto.enabled ? '暂停调度' : '恢复调度'}
                    >
                      <Pause size={12} />
                    </button>
                    <button
                      className="btn btn-soft btn-sm"
                      disabled={busy}
                      onClick={() => handleRunNow(auto)}
                    >
                      <Play size={12} /> 立即运行
                    </button>
                    <button className="btn btn-danger btn-sm" onClick={() => handleDelete(auto)}>
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>

        {/* Right: Run History & Live Streaming Terminal */}
        <div
          className="card"
          style={{
            display: 'grid',
            gridTemplateRows: '230px minmax(280px, 1fr)',
            overflow: 'hidden',
          }}
        >
          <div style={{ borderBottom: '1px solid var(--border-subtle)', overflowY: 'auto', padding: 14 }}>
            <div className="field-label">无头进程组执行记录 ({runs.length})</div>
            {runs.length === 0 ? (
              <div className="empty-box" style={{ padding: 16 }}>
                尚无运行历史，点击左侧「立即运行」可实时测试无头调度与日志流
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {runs.map((r) => {
                  const selected = r.id === selectedRunId
                  return (
                    <div
                      key={r.id}
                      onClick={() => setSelectedRunId(r.id)}
                      style={{
                        padding: '8px 11px',
                        borderRadius: 8,
                        cursor: 'pointer',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        background: selected ? 'var(--brand-soft)' : 'var(--bg-subtle)',
                        border: `1px solid ${selected ? 'var(--brand)' : 'var(--border-subtle)'}`,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span className={`badge ${statusBadgeClass(r.status)}`}>{r.status}</span>
                        <span className="mono" style={{ fontSize: 12, fontWeight: 600 }}>
                          {r.id}
                        </span>
                        {r.pid && (
                          <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            PGID {r.pid}
                          </span>
                        )}
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        {r.task_id && (
                          <button
                            className="btn btn-sm"
                            style={{ padding: '2px 7px', fontSize: 11 }}
                            onClick={(e) => {
                              e.stopPropagation()
                              onJumpToTask(r.task_id!)
                            }}
                          >
                            任务 {r.task_id} <ExternalLink size={10} />
                          </button>
                        )}
                        <span style={{ fontSize: 11.5, color: 'var(--text-faint)' }}>
                          {formatRelativeTime(r.started_at)}
                        </span>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          <div style={{ padding: 14, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
              <Terminal size={14} color="var(--brand)" />
              <span className="field-label" style={{ marginBottom: 0 }}>
                实时终端标准输出 / 错误流 {selectedRunId ? `(${selectedRunId})` : ''}
              </span>
            </div>
            <div className="terminal-box" style={{ flex: 1 }}>
              {selectedRunId ? runLogText : '选择上方任意执行记录查看进程组实时日志...'}
            </div>
          </div>
        </div>
      </div>

      {/* Create Automation Modal */}
      {createOpen && (
        <div className="modal-backdrop" onClick={() => setCreateOpen(false)}>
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
              <div style={{ fontWeight: 700, fontSize: 15 }}>新建无头自动化规则</div>
              <button className="btn btn-icon btn-sm" onClick={() => setCreateOpen(false)}>
                <X size={15} />
              </button>
            </div>
            <form onSubmit={handleCreate} style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div>
                <label className="field-label">规则名称</label>
                <input
                  className="input"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  required
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div>
                  <label className="field-label">5 段 Cron 表达式 (空则仅手动运行)</label>
                  <input
                    className="input mono"
                    placeholder="0 18 * * *"
                    value={formCron}
                    onChange={(e) => setFormCron(e.target.value)}
                  />
                  <div style={{ display: 'flex', gap: 6, marginTop: 5 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ fontSize: 11, padding: '2px 6px' }}
                      onClick={() => setFormCron('0 18 * * *')}
                    >
                      每天 18:00
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ fontSize: 11, padding: '2px 6px' }}
                      onClick={() => setFormCron('0 9 * * 1-5')}
                    >
                      工作日 09:00
                    </button>
                  </div>
                </div>

                <div>
                  <label className="field-label">超时强杀秒数 (SIGTERM → SIGKILL)</label>
                  <input
                    className="input mono"
                    type="number"
                    value={formTimeout}
                    onChange={(e) => setFormTimeout(Number(e.target.value))}
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
                <div>
                  <label className="field-label">绑定母图</label>
                  <select
                    className="select"
                    required
                    value={selectedWorkflowId}
                    onChange={(e) => setFormWfId(e.target.value)}
                  >
                    {workflows.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="field-label">挂载项目基线</label>
                  <select
                    className="select"
                    value={formBlId}
                    onChange={(e) => setFormBlId(e.target.value)}
                  >
                    <option value="">(不挂载)</option>
                    {baselines.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="field-label">无头执行宿主</label>
                  <select
                    className="select"
                    value={formRunner}
                    onChange={(e) => setFormRunner(e.target.value)}
                  >
                    {(runners.length > 0 ? runners : ['claude', 'dsh']).map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
                <button type="button" className="btn" onClick={() => setCreateOpen(false)}>
                  取消
                </button>
                <button type="submit" className="btn btn-primary" disabled={busy}>
                  保存规则
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  )
}
