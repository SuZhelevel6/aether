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
  revision: number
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
  revision,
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
  const [review, setReview] = useState<{ rule: AutomationRecord; preview: Awaited<ReturnType<typeof api.previewAutomation>>; enable: boolean } | null>(null)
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
  }, [loadData, revision])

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

  useEffect(() => {
    if (!runs.some(r => r.status === 'running')) return
    const timer = setTimeout(() => { void loadData() }, 1600)
    return () => clearTimeout(timer)
  }, [runs, loadData])

  // Stream live log chunks from SSE
  useEffect(() => {
    if (liveLogTick && liveLogTick.runId === selectedRunId) {
      setRunLogText((prev) =>
        prev === '(尚无日志输出)' ? liveLogTick.chunk : prev + liveLogTick.chunk,
      )
    }
  }, [liveLogTick, selectedRunId])

  const preview = async (rule: AutomationRecord, enable = false) => {
    try { setReview({ rule, enable, preview: await api.previewAutomation(rule.id, enable) }) }
    catch (err) { notify(String(err), true) }
  }

  const handleRunNow = async () => {
    if (!review || busy) return
    const { rule: auto, enable } = review
    const request_id = review.preview.request_id
    setReview(null)
    setBusy(true)
    try {
      if (enable) {
        await api.updateAutomation(auto.id, { enabled: true, request_id })
        await loadData()
        return
      }
      const res = await api.runAutomationNow(auto.id, request_id)
      setSelectedRunId(res.run.id)
      notify(
        res.run.status === 'skipped_overlap'
          ? '单飞锁生效：上一个实例仍在运行，已跳过重叠调度'
          : '运行状态 · ' + res.run.status,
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
    if (!auto.enabled) return preview(auto, true)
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
      {review && <div className="modal-backdrop">
        <section className="modal-card guide-card" role="dialog" aria-label="执行预演">
          <h2>执行预演 · {review.rule.name}</h2>
          <p>尚未启动任何进程。将用 {review.preview.program} 执行「{review.preview.template}」的 {review.preview.steps} 个步骤。</p>
          <p>需确认的写入步骤 · {review.preview.writes.join('、') || '无'}<br/>
            {review.preview.timezone} · 超时 {review.preview.timeout} 秒 · 同时最多 {review.preview.max_concurrent} 个 · 每天最多 {review.preview.max_daily} 次</p>
          <p>传入的自定义环境变量名 · {review.preview.environment_keys.join('、') || '无'}。外部工具可读取当前账号授权的文件，也可能联网或产生费用。</p>
          {review.rule.workflow_id === 'wf_summary' && <p>最近 {review.preview.hours} 小时内完成 {review.preview.count} 项。当前待决定 {review.preview.pending_decisions} 项，受阻 {review.preview.blocked} 项。
            {review.preview.titles.length > 0 && '前十项 · ' + review.preview.titles.join('、')}</p>}
          {!review.preview.enabled && <p role="alert">尚未授权外部执行。请检查本机 config.yaml 的 permissions.allow_headless 和执行器配置。</p>}
          <div className="handoff-row">
            <button className="btn" onClick={() => setReview(null)}>关闭预演</button>
            <button className="btn btn-primary" disabled={!review.preview.enabled || busy} onClick={handleRunNow}>
              {review.enable ? '确认启用规则' : '确认外部执行'}</button>
          </div>
        </section>
      </div>}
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
          <h2 style={{ margin: 0, fontSize: 17 }}>定时与手动运行</h2>
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 2 }}>
            先预演，确认后再启动外部程序。流程中的写入步骤需要授权，外部程序本身仍使用本机账号权限。
          </div>
        </div>
        <button className="btn btn-primary" onClick={() => setCreateOpen(true)}>
          <Plus size={14} /> 新建定时规则
        </button>
      </div>

      <div className="automation-grid">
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
                      onClick={() => preview(auto)}
                    >
                      <Play size={12} /> 预演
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
                尚无运行历史，先点击左侧「预演」，核对范围后再决定是否运行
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
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span className={`badge ${statusBadgeClass(r.status)}`}>{{ incomplete: '未交付', unverified: '仅报告', stopped: '手动停止', failed: '失败', interrupted: '已中断',
                            paused_needs_you: '待审阅', timed_out: '已超时', succeeded: '已完成', running: '执行中',
                            skipped_overlap: '已有运行', skipped_limit: '已达上限' }[r.status]}</span>
                        <span className="quiet">进程 {r.process_status && { skipped: '未启动', exited: '正常退出', failed: '异常退出', interrupted: '中断', running: '运行中' }[r.process_status]} · 任务 {r.task_status || '—'} · {r.verification && { human: '人工接受', checked: '系统校验', pending: '待核验', reported: '仅自述' }[r.verification]}</span>
                        {r.status === 'running' && <button className="btn btn-danger btn-sm" onClick={async e => {
                          e.stopPropagation()
                          try { await api.stopAutomation(r.id); await loadData() } catch (error) { notify(String(error), true) }
                        }}>停止</button>}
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
