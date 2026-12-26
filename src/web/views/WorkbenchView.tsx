import {
  AlertTriangle,
  CheckCircle2,
  CircleDashed,
  Clock,
  FileDiff,
  GitBranch,
  History,
  Layers,
  Play,
  Plus,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  X,
  XCircle,
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  BaselineRecord,
  MemoryProposalRecord,
  OverviewResponse,
  ProposalActionType,
  RejectionScope,
  TaskRecord,
  WorkflowRecord,
} from '../../shared/types'
import { api, formatRelativeTime, type TaskDetailDto, type WritebackPreviewDto } from '../api'

interface WorkbenchViewProps {
  overview: OverviewResponse | null
  tasks: TaskRecord[]
  proposals: MemoryProposalRecord[]
  workflows: WorkflowRecord[]
  baselines: BaselineRecord[]
  focusTaskId: string | null
  onClearFocusTask: () => void
  onOpenNewTaskModal: () => void
  onRefreshAll: () => void
  notify: (msg: string, isError?: boolean) => void
}

function renderUnifiedDiff(diffText: string): React.ReactNode {
  if (!diffText.trim()) {
    return <div className="empty-box">当前内容与目标本地 Markdown 完全一致（无差异）</div>
  }
  const lines = diffText.split('\n')
  return (
    <div className="diff-box">
      {lines.map((line, idx) => {
        let cls = 'diff-line'
        if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) {
          cls += ' hunk'
        } else if (line.startsWith('+')) {
          cls += ' add'
        } else if (line.startsWith('-')) {
          cls += ' del'
        }
        return (
          <div key={idx} className={cls}>
            {line || ' '}
          </div>
        )
      })}
    </div>
  )
}

export const WorkbenchView: React.FC<WorkbenchViewProps> = ({
  overview,
  tasks,
  proposals,
  workflows,
  baselines,
  focusTaskId,
  onClearFocusTask,
  onOpenNewTaskModal,
  onRefreshAll,
  notify,
}) => {
  const [subMode, setSubMode] = useState<'kanban' | 'staging'>('kanban')
  const [showCompleted, setShowCompleted] = useState(false)

  // Task Drawer State
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [taskDetail, setTaskDetail] = useState<TaskDetailDto | null>(null)
  const [drawerTab, setDrawerTab] = useState<'brief' | 'checks' | 'timeline' | 'snapshots'>('brief')
  const [decisionNote, setDecisionNote] = useState('')
  const [snapshotDiffs, setSnapshotDiffs] = useState<Record<string, string>>({})
  const [busyAction, setBusyAction] = useState(false)

  // Staging State
  const [proposalFilter, setProposalFilter] = useState<'pending' | 'approved' | 'rejected'>('pending')
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(null)
  const [editActionType, setEditActionType] = useState<ProposalActionType>('append_section')
  const [editRelPath, setEditRelPath] = useState('')
  const [editHeading, setEditHeading] = useState<string>('')
  const [editMarkdown, setEditMarkdown] = useState('')
  const [previewDto, setPreviewDto] = useState<WritebackPreviewDto | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [rejectModalOpen, setRejectModalOpen] = useState(false)
  const [rejectScope, setRejectScope] = useState<RejectionScope>('workflow_node')
  const [rejectReason, setRejectReason] = useState('')

  const wfMap = useMemo(() => new Map(workflows.map((w) => [w.id, w])), [workflows])
  const blMap = useMemo(() => new Map(baselines.map((b) => [b.id, b])), [baselines])

  const pendingProposals = useMemo(
    () => proposals.filter((p) => p.status === 'pending'),
    [proposals],
  )
  const filteredProposals = useMemo(
    () => proposals.filter((p) => p.status === proposalFilter),
    [proposals, proposalFilter],
  )

  const openTaskDrawer = useCallback(
    async (taskId: string) => {
      setSelectedTaskId(taskId)
      try {
        const detail = await api.getTaskDetail(taskId)
        setTaskDetail(detail)
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), true)
      }
    },
    [notify],
  )

  useEffect(() => {
    if (focusTaskId) {
      setSubMode('kanban')
      void openTaskDrawer(focusTaskId)
      onClearFocusTask()
    }
  }, [focusTaskId, openTaskDrawer, onClearFocusTask])

  // Refresh open task drawer when tasks prop updates
  useEffect(() => {
    if (selectedTaskId) {
      void api.getTaskDetail(selectedTaskId).then(setTaskDetail).catch(() => {})
    }
  }, [tasks, selectedTaskId])

  // Select first proposal in current filter automatically
  useEffect(() => {
    if (filteredProposals.length === 0) {
      setSelectedProposalId(null)
      setPreviewDto(null)
      return
    }
    if (!selectedProposalId || !filteredProposals.some((p) => p.id === selectedProposalId)) {
      const first = filteredProposals[0]
      setSelectedProposalId(first.id)
      setEditActionType(first.action_type)
      setEditRelPath(first.target_rel_path)
      setEditHeading(first.target_heading ?? '')
      setEditMarkdown(first.proposed_markdown)
    }
  }, [filteredProposals, selectedProposalId])

  const selectedProposal = useMemo(
    () => proposals.find((p) => p.id === selectedProposalId) ?? null,
    [proposals, selectedProposalId],
  )

  const handleSelectProposal = (p: MemoryProposalRecord) => {
    setSelectedProposalId(p.id)
    setEditActionType(p.action_type)
    setEditRelPath(p.target_rel_path)
    setEditHeading(p.target_heading ?? '')
    setEditMarkdown(p.proposed_markdown)
  }

  // Live debounced Unified Diff preview
  useEffect(() => {
    if (!selectedProposal) return
    const timer = setTimeout(() => {
      setPreviewLoading(true)
      api
        .previewProposal(selectedProposal.id, {
          action_type: editActionType,
          target_rel_path: editRelPath,
          target_heading: editHeading.trim() ? editHeading.trim() : null,
          proposed_markdown: editMarkdown,
        })
        .then((res) => setPreviewDto(res.preview))
        .catch((err) => notify(err instanceof Error ? err.message : String(err), true))
        .finally(() => setPreviewLoading(false))
    }, 220)
    return () => clearTimeout(timer)
  }, [selectedProposal, editActionType, editRelPath, editHeading, editMarkdown, notify])

  const columns = useMemo(() => {
    const byStatus = {
      needs_you: tasks.filter((t) => t.status === 'needs_you'),
      ready: tasks.filter((t) => t.status === 'ready'),
      running: tasks.filter((t) => t.status === 'running'),
      blocked: tasks.filter((t) => t.status === 'blocked'),
      completed: tasks.filter((t) => t.status === 'completed'),
    }
    return byStatus
  }, [tasks])

  const handleTaskApprove = async (taskId: string, isUnblock = false) => {
    setBusyAction(true)
    try {
      const res = isUnblock
        ? await api.unblockTask(taskId, decisionNote || '人工确认解除阻塞，继续推进')
        : await api.approveTask(taskId, decisionNote || 'Web 工作台人工审核放行')
      notify(res.completed ? '任务已放行并圆满完成' : `已放行推进至节点：${res.task.current_node_id}`)
      setDecisionNote('')
      onRefreshAll()
      const refreshed = await api.getTaskDetail(taskId)
      setTaskDetail(refreshed)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    } finally {
      setBusyAction(false)
    }
  }

  const handleTaskReject = async (taskId: string) => {
    setBusyAction(true)
    try {
      await api.rejectTask(taskId, decisionNote || '需补充客观证据后重新提交')
      notify('已打回当前节点要求重做')
      setDecisionNote('')
      onRefreshAll()
      const refreshed = await api.getTaskDetail(taskId)
      setTaskDetail(refreshed)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    } finally {
      setBusyAction(false)
    }
  }

  const handleLoadSnapshotDiff = async (taskId: string, snapshotId: string) => {
    try {
      const res = await api.getSnapshotDiff(taskId, snapshotId)
      setSnapshotDiffs((prev) => ({ ...prev, [snapshotId]: res.diff || '(工作区与该影子快照无差异)' }))
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleRestoreSnapshot = async (taskId: string, snapshotId: string) => {
    if (!window.confirm('确认将该 Git 影子快照还原至本地工作区？此操作会回滚该节点产生的文件改动。')) {
      return
    }
    setBusyAction(true)
    try {
      await api.restoreSnapshot(taskId, snapshotId)
      notify('已从影子快照安全还原工作区代码')
      const refreshed = await api.getTaskDetail(taskId)
      setTaskDetail(refreshed)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    } finally {
      setBusyAction(false)
    }
  }

  const handleApproveProposal = async () => {
    if (!selectedProposal) return
    setBusyAction(true)
    try {
      const res = await api.approveProposal(selectedProposal.id, {
        base_file_hash: previewDto?.current_hash ?? selectedProposal.base_file_hash,
        action_type: editActionType,
        target_rel_path: editRelPath,
        target_heading: editHeading.trim() ? editHeading.trim() : null,
        proposed_markdown: editMarkdown,
      })
      notify(`经验已原子回写至 ${res.proposal.target_rel_path}`)
      onRefreshAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    } finally {
      setBusyAction(false)
    }
  }

  const handleConfirmRejectProposal = async () => {
    if (!selectedProposal) return
    setBusyAction(true)
    try {
      await api.rejectProposal(selectedProposal.id, {
        scope: rejectScope,
        reason: rejectReason.trim() || '不符合团队知识沉淀规范，予以打回',
        title: selectedProposal.title,
      })
      notify('已打回提案并写入拒绝记忆护栏（后续简报将自动置顶警示）')
      setRejectModalOpen(false)
      setRejectReason('')
      onRefreshAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    } finally {
      setBusyAction(false)
    }
  }

  const renderTaskCard = (t: TaskRecord) => {
    const wf = t.workflow_id ? wfMap.get(t.workflow_id) : null
    const bl = t.baseline_id ? blMap.get(t.baseline_id) : null
    const currentNodeName =
      wf?.parsed.nodes.find((n) => n.id === t.current_node_id)?.name || t.current_node_id
    const currentVisits = t.current_node_id ? t.visit_counts?.nodes?.[t.current_node_id] ?? 0 : 0

    return (
      <div
        key={t.id}
        className={`task-card status-${t.status}`}
        onClick={() => openTaskDrawer(t.id)}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
          <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            {t.id}
          </span>
          <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>
            {formatRelativeTime(t.updated_at)}
          </span>
        </div>

        <div className="task-card-title">{t.title}</div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginBottom: 8 }}>
          {wf ? (
            <span className="badge badge-brand">{wf.name}</span>
          ) : (
            <span className="badge badge-neutral">自由探索 Freeform</span>
          )}
          {bl && <span className="badge badge-violet">{bl.name}</span>}
          {t.policy === 'non_destructive' && (
            <span className="badge badge-neutral">非破坏策略</span>
          )}
        </div>

        {currentNodeName && (
          <div
            style={{
              fontSize: 12,
              color: 'var(--text-secondary)',
              background: 'var(--bg-subtle)',
              padding: '5px 8px',
              borderRadius: 6,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <span>当前工序：{currentNodeName}</span>
            {currentVisits > 0 && (
              <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                #{currentVisits}
              </span>
            )}
          </div>
        )}

        {t.wait_reason && (
          <div
            style={{
              marginTop: 7,
              fontSize: 11.5,
              color: t.status === 'blocked' ? 'var(--rose-text)' : 'var(--amber-text)',
              display: 'flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <AlertTriangle size={13} />
            <span>{t.wait_reason}</span>
          </div>
        )}

        {t.status === 'needs_you' && (
          <div
            style={{ marginTop: 9, display: 'flex', justifyContent: 'flex-end' }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              className="btn btn-primary btn-sm"
              onClick={() => handleTaskApprove(t.id, false)}
            >
              <ThumbsUp size={12} /> 批准放行
            </button>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="view-scroll">
      {/* Top KPI Strip */}
      <div className="kpi-strip">
        <div className={`kpi-card ${columns.needs_you.length > 0 ? 'highlight' : ''}`}>
          <div>
            <div className="kpi-label">待你拍板 (Needs You)</div>
            <div className="kpi-value" style={{ color: columns.needs_you.length ? 'var(--amber)' : undefined }}>
              {columns.needs_you.length}
            </div>
          </div>
          <ShieldAlert size={22} color="var(--amber)" />
        </div>

        <div className="kpi-card">
          <div>
            <div className="kpi-label">就绪队列 (Ready)</div>
            <div className="kpi-value" style={{ color: 'var(--brand)' }}>
              {columns.ready.length}
            </div>
          </div>
          <Play size={20} color="var(--brand)" />
        </div>

        <div className="kpi-card">
          <div>
            <div className="kpi-label">活跃推进 (Running)</div>
            <div className="kpi-value" style={{ color: 'var(--emerald)' }}>
              {columns.running.length}
            </div>
          </div>
          <Layers size={20} color="var(--emerald)" />
        </div>

        <div
          className={`kpi-card ${pendingProposals.length > 0 ? 'highlight' : ''}`}
          style={{ cursor: 'pointer' }}
          onClick={() => setSubMode('staging')}
        >
          <div>
            <div className="kpi-label">待审海马体经验 (Staging)</div>
            <div className="kpi-value" style={{ color: 'var(--brand)' }}>
              {pendingProposals.length}
            </div>
          </div>
          <Sparkles size={20} color="var(--brand)" />
        </div>

        <div className="kpi-card">
          <div>
            <div className="kpi-label">Vault 知识切片库</div>
            <div className="kpi-value">
              {overview?.counts.kb_chunks ?? 0}
              <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-muted)', marginLeft: 4 }}>
                节 / {overview?.counts.kb_documents ?? 0} 篇
              </span>
            </div>
          </div>
          <FileDiff size={20} color="var(--text-muted)" />
        </div>
      </div>

      {/* Mode Switch Toolbar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: 14,
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div className="subtabs">
            <button
              className={`subtab ${subMode === 'kanban' ? 'active' : ''}`}
              onClick={() => setSubMode('kanban')}
            >
              <Layers size={14} /> 多线程任务流看板 ({tasks.filter((t) => t.status !== 'completed').length})
            </button>
            <button
              className={`subtab ${subMode === 'staging' ? 'active' : ''}`}
              onClick={() => setSubMode('staging')}
            >
              <Sparkles size={14} /> 海马体经验审阅台
              {pendingProposals.length > 0 && (
                <span className="nav-badge">{pendingProposals.length}</span>
              )}
            </button>
          </div>

          {subMode === 'kanban' && pendingProposals.length > 0 && (
            <button className="btn btn-soft btn-sm" onClick={() => setSubMode('staging')}>
              <Sparkles size={13} /> 有 {pendingProposals.length} 条新经验待审阅合入本地 Markdown →
            </button>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {subMode === 'kanban' && (
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12.5,
                color: 'var(--text-secondary)',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={showCompleted}
                onChange={(e) => setShowCompleted(e.target.checked)}
              />
              显示已完成归档 ({columns.completed.length})
            </label>
          )}
          <button className="btn btn-primary btn-sm" onClick={onOpenNewTaskModal}>
            <Plus size={14} /> 发起研发任务
          </button>
        </div>
      </div>

      {/* Mode 1: Four-Column Multi-threaded Kanban */}
      {subMode === 'kanban' && (
        <>
          <div className="kanban-grid">
            <div className="kanban-col">
              <div className="kanban-col-header">
                <span style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                  <span className="status-dot" style={{ background: 'var(--amber)', boxShadow: 'none' }} />
                  待你裁决 · Needs You
                </span>
                <span className="badge badge-amber">{columns.needs_you.length}</span>
              </div>
              <div className="kanban-col-body">
                {columns.needs_you.length === 0 ? (
                  <div className="empty-box">暂无需要人工放行的关卡</div>
                ) : (
                  columns.needs_you.map(renderTaskCard)
                )}
              </div>
            </div>

            <div className="kanban-col">
              <div className="kanban-col-header">
                <span style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                  <span className="status-dot" style={{ background: 'var(--brand)', boxShadow: 'none' }} />
                  就绪待领 · Ready
                </span>
                <span className="badge badge-brand">{columns.ready.length}</span>
              </div>
              <div className="kanban-col-body">
                {columns.ready.length === 0 ? (
                  <div className="empty-box">暂无排队就绪任务，点击右上角「发起研发任务」</div>
                ) : (
                  columns.ready.map(renderTaskCard)
                )}
              </div>
            </div>

            <div className="kanban-col">
              <div className="kanban-col-header">
                <span style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                  <span className="status-dot" />
                  活跃推进 · Running
                </span>
                <span className="badge badge-emerald">{columns.running.length}</span>
              </div>
              <div className="kanban-col-body">
                {columns.running.length === 0 ? (
                  <div className="empty-box">任何 AI 宿主调用 aether_start / next 后在此实时追踪</div>
                ) : (
                  columns.running.map(renderTaskCard)
                )}
              </div>
            </div>

            <div className="kanban-col">
              <div className="kanban-col-header">
                <span style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                  <span className="status-dot offline" style={{ boxShadow: 'none' }} />
                  受阻 / 熔断 · Blocked
                </span>
                <span className="badge badge-rose">{columns.blocked.length}</span>
              </div>
              <div className="kanban-col-body">
                {columns.blocked.length === 0 ? (
                  <div className="empty-box">无外部依赖受阻或回路超限任务</div>
                ) : (
                  columns.blocked.map(renderTaskCard)
                )}
              </div>
            </div>
          </div>

          {showCompleted && columns.completed.length > 0 && (
            <div className="card" style={{ marginTop: 18, padding: 14 }}>
              <div style={{ fontWeight: 600, marginBottom: 10, color: 'var(--text-secondary)' }}>
                已完成归档 ({columns.completed.length})
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(270px, 1fr))',
                  gap: 10,
                }}
              >
                {columns.completed.map(renderTaskCard)}
              </div>
            </div>
          )}
        </>
      )}

      {/* Mode 2: Memory Staging Review Studio */}
      {subMode === 'staging' && (
        <div
          className="card"
          style={{
            display: 'grid',
            gridTemplateColumns: '320px minmax(0, 1fr)',
            minHeight: 'calc(100vh - 240px)',
            overflow: 'hidden',
          }}
        >
          {/* Left Proposal List */}
          <div
            style={{
              borderRight: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              background: 'var(--bg-subtle)',
            }}
          >
            <div style={{ padding: 12, borderBottom: '1px solid var(--border-subtle)' }}>
              <div className="subtabs" style={{ width: '100%', justifyContent: 'space-between' }}>
                <button
                  className={`subtab ${proposalFilter === 'pending' ? 'active' : ''}`}
                  onClick={() => setProposalFilter('pending')}
                >
                  待审 ({proposals.filter((p) => p.status === 'pending').length})
                </button>
                <button
                  className={`subtab ${proposalFilter === 'approved' ? 'active' : ''}`}
                  onClick={() => setProposalFilter('approved')}
                >
                  已合入 ({proposals.filter((p) => p.status === 'approved').length})
                </button>
                <button
                  className={`subtab ${proposalFilter === 'rejected' ? 'active' : ''}`}
                  onClick={() => setProposalFilter('rejected')}
                >
                  已打回 ({proposals.filter((p) => p.status === 'rejected').length})
                </button>
              </div>
            </div>

            <div style={{ flex: 1, overflowY: 'auto', padding: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {filteredProposals.length === 0 ? (
                <div className="empty-box">
                  该列表下暂无提案。AI 通过 <code className="mono">aether_propose_memory</code> 提炼的经验会在此静候审阅。
                </div>
              ) : (
                filteredProposals.map((p) => {
                  const active = p.id === selectedProposalId
                  return (
                    <div
                      key={p.id}
                      onClick={() => handleSelectProposal(p)}
                      style={{
                        padding: '10px 12px',
                        borderRadius: 10,
                        cursor: 'pointer',
                        background: active ? 'var(--bg-surface)' : 'transparent',
                        border: `1px solid ${active ? 'var(--brand)' : 'var(--border-subtle)'}`,
                        boxShadow: active ? '0 0 0 2px var(--brand-soft)' : 'none',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                        <span className="badge badge-brand">{p.action_type}</span>
                        <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>
                          {formatRelativeTime(p.created_at)}
                        </span>
                      </div>
                      <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>{p.title}</div>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        {p.target_rel_path}
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </div>

          {/* Right Diff & Section Merge Studio */}
          <div style={{ padding: 18, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 14 }}>
            {!selectedProposal ? (
              <div className="empty-box" style={{ margin: 'auto' }}>
                请从左侧选择一条经验提案进行章节级比对审阅
              </div>
            ) : (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <h3 style={{ margin: 0, fontSize: 16 }}>{selectedProposal.title}</h3>
                      <span className="badge badge-neutral mono">{selectedProposal.id}</span>
                    </div>
                    {selectedProposal.evidence_summary && (
                      <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 4 }}>
                        提炼依据：{selectedProposal.evidence_summary}
                      </div>
                    )}
                  </div>

                  {selectedProposal.status === 'pending' && (
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        className="btn btn-danger"
                        disabled={busyAction}
                        onClick={() => setRejectModalOpen(true)}
                      >
                        <ThumbsDown size={14} /> 打回并记入拒绝红线
                      </button>
                      <button
                        className="btn btn-primary"
                        disabled={busyAction}
                        onClick={handleApproveProposal}
                      >
                        <ThumbsUp size={14} /> 批准并原子写入本地 Markdown
                      </button>
                    </div>
                  )}
                </div>

                {/* Merge Target Controls */}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '170px 1fr 240px',
                    gap: 10,
                    background: 'var(--bg-subtle)',
                    padding: 12,
                    borderRadius: 10,
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <div>
                    <label className="field-label">合入方式</label>
                    <select
                      className="select"
                      value={editActionType}
                      disabled={selectedProposal.status !== 'pending'}
                      onChange={(e) => setEditActionType(e.target.value as ProposalActionType)}
                    >
                      <option value="append_section">追加到章节 (append_section)</option>
                      <option value="replace_section">替换原章节 (replace_section)</option>
                      <option value="new_doc">新建独立文档 (new_doc)</option>
                    </select>
                  </div>

                  <div>
                    <label className="field-label">Vault 相对路径 (目标 .md 文件)</label>
                    <input
                      className="input mono"
                      value={editRelPath}
                      disabled={selectedProposal.status !== 'pending'}
                      onChange={(e) => setEditRelPath(e.target.value)}
                    />
                  </div>

                  <div>
                    <label className="field-label">定位二级标题 (可选，空则追加末尾)</label>
                    <input
                      className="input"
                      list="vault-h2-options"
                      placeholder="例如：排查步骤 或选择已有标题"
                      value={editHeading}
                      disabled={selectedProposal.status !== 'pending' || editActionType === 'new_doc'}
                      onChange={(e) => setEditHeading(e.target.value)}
                    />
                    <datalist id="vault-h2-options">
                      {(previewDto?.available_headings ?? []).map((h) => (
                        <option key={h} value={h} />
                      ))}
                    </datalist>
                  </div>
                </div>

                {/* Side-by-side Markdown Editor + Live Unified Diff */}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.15fr', gap: 14, flex: 1, minHeight: 360 }}>
                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                    <label className="field-label">拟写入 Markdown 段落（可直接在落盘前微调措辞）</label>
                    <textarea
                      className="textarea mono"
                      style={{ flex: 1, minHeight: 320, fontSize: 12.2 }}
                      value={editMarkdown}
                      disabled={selectedProposal.status !== 'pending'}
                      onChange={(e) => setEditMarkdown(e.target.value)}
                    />
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 5 }}>
                      <span className="field-label" style={{ marginBottom: 0 }}>
                        实时 Unified Diff 落盘预览 {previewLoading ? '(计算中...)' : ''}
                      </span>
                      {previewDto?.current_hash && (
                        <span className="mono" style={{ fontSize: 11, color: 'var(--text-faint)' }}>
                          SHA256: {previewDto.current_hash.slice(0, 10)}
                        </span>
                      )}
                    </div>
                    <div style={{ flex: 1, overflowY: 'auto', maxHeight: 460 }}>
                      {previewDto ? renderUnifiedDiff(previewDto.unified_diff) : <div className="empty-box">加载预览中...</div>}
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Reject Proposal Modal */}
      {rejectModalOpen && selectedProposal && (
        <div className="modal-backdrop" onClick={() => setRejectModalOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ padding: '15px 18px', borderBottom: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ fontWeight: 700, fontSize: 15 }}>打回提案并写入「拒绝记忆护栏」</div>
              <button className="btn btn-icon btn-sm" onClick={() => setRejectModalOpen(false)}>
                <X size={15} />
              </button>
            </div>
            <div style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div>
                <label className="field-label">生效护栏作用域</label>
                <select
                  className="select"
                  value={rejectScope}
                  onChange={(e) => setRejectScope(e.target.value as RejectionScope)}
                >
                  <option value="workflow_node">当前母图节点级 (workflow_node)</option>
                  <option value="baseline">当前项目基线级 (baseline)</option>
                  <option value="global">全局永久红线 (global)</option>
                </select>
              </div>
              <div>
                <label className="field-label">打回原因（后续 AI 执行同类节点时将置顶看到此禁令）</label>
                <textarea
                  className="textarea"
                  rows={4}
                  placeholder="例如：这条建议只适用于测试环境，请注明适用范围"
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                />
              </div>
            </div>
            <div style={{ padding: '12px 18px', borderTop: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button className="btn" onClick={() => setRejectModalOpen(false)}>
                取消
              </button>
              <button className="btn btn-danger" disabled={busyAction} onClick={handleConfirmRejectProposal}>
                确认打回并生成护栏
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Task Slide-over Inspector Drawer */}
      {selectedTaskId && taskDetail && (
        <div className="overlay-backdrop" onClick={() => setSelectedTaskId(null)}>
          <div className="drawer-panel" onClick={(e) => e.stopPropagation()}>
            <div
              style={{
                padding: '15px 20px',
                borderBottom: '1px solid var(--border-subtle)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'flex-start',
                gap: 12,
              }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                  <span className="badge badge-brand mono">{taskDetail.task.id}</span>
                  <span className="badge badge-neutral">{taskDetail.task.status.toUpperCase()}</span>
                  {taskDetail.task.workflow_id && (
                    <span className="badge badge-violet">{taskDetail.task.workflow_id}</span>
                  )}
                </div>
                <h3 style={{ margin: 0, fontSize: 16.5 }}>{taskDetail.task.title}</h3>
              </div>
              <button className="btn btn-icon" onClick={() => setSelectedTaskId(null)}>
                <X size={16} />
              </button>
            </div>

            {/* Human Decision Banner when Needs You or Blocked */}
            {(taskDetail.task.status === 'needs_you' || taskDetail.task.status === 'blocked') && (
              <div
                style={{
                  padding: '13px 20px',
                  background:
                    taskDetail.task.status === 'blocked' ? 'var(--rose-soft)' : 'var(--amber-soft)',
                  borderBottom: '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 9,
                }}
              >
                <div style={{ fontWeight: 600, fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <ShieldAlert size={15} />
                  <span>
                    等待人工物理确认：{taskDetail.task.wait_reason || '关键工序关卡审核'}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="input"
                    placeholder="输入审批意见或打回修改指令（可选）..."
                    value={decisionNote}
                    onChange={(e) => setDecisionNote(e.target.value)}
                  />
                  {taskDetail.task.status === 'needs_you' ? (
                    <>
                      <button
                        className="btn btn-danger"
                        disabled={busyAction}
                        onClick={() => handleTaskReject(taskDetail.task.id)}
                      >
                        <ThumbsDown size={13} /> 打回重做
                      </button>
                      <button
                        className="btn btn-primary"
                        disabled={busyAction}
                        onClick={() => handleTaskApprove(taskDetail.task.id, false)}
                      >
                        <ThumbsUp size={13} /> 批准放行
                      </button>
                    </>
                  ) : (
                    <button
                      className="btn btn-primary"
                      disabled={busyAction}
                      onClick={() => handleTaskApprove(taskDetail.task.id, true)}
                    >
                      <Play size={13} /> 解除阻塞 / 扩充回路配额续跑
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Drawer Subtabs */}
            <div style={{ padding: '10px 20px', borderBottom: '1px solid var(--border-subtle)' }}>
              <div className="subtabs">
                <button
                  className={`subtab ${drawerTab === 'brief' ? 'active' : ''}`}
                  onClick={() => setDrawerTab('brief')}
                >
                  <Sparkles size={13} /> 当前合成简报 & 产出
                </button>
                <button
                  className={`subtab ${drawerTab === 'checks' ? 'active' : ''}`}
                  onClick={() => setDrawerTab('checks')}
                >
                  <CheckCircle2 size={13} /> 客观校验三态 ({taskDetail.checks.length})
                </button>
                <button
                  className={`subtab ${drawerTab === 'timeline' ? 'active' : ''}`}
                  onClick={() => setDrawerTab('timeline')}
                >
                  <History size={13} /> 审计时间轴 ({taskDetail.events.length})
                </button>
                <button
                  className={`subtab ${drawerTab === 'snapshots' ? 'active' : ''}`}
                  onClick={() => setDrawerTab('snapshots')}
                >
                  <GitBranch size={13} /> Git 影子快照 ({taskDetail.snapshots.length})
                </button>
              </div>
            </div>

            {/* Drawer Body */}
            <div style={{ flex: 1, overflowY: 'auto', padding: 20, display: 'flex', flexDirection: 'column', gap: 16 }}>
              {drawerTab === 'brief' && (
                <>
                  {taskDetail.current_brief ? (
                    <>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          <span className="badge badge-brand">
                            预算约 {taskDetail.current_brief.estimated_tokens} Tokens
                          </span>
                          <span className="badge badge-emerald">
                            召回知识摘要 {taskDetail.current_brief.matched_kb_items.length} 条
                          </span>
                          {taskDetail.current_brief.matched_rejections.length > 0 && (
                            <span className="badge badge-rose">
                              命中拒绝红线 {taskDetail.current_brief.matched_rejections.length} 条
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="markdown-preview">{taskDetail.current_brief.markdown}</div>
                    </>
                  ) : (
                    <div className="empty-box">该任务已结束或为自由探索任务，无当前活跃节点简报</div>
                  )}

                  {Object.keys(taskDetail.task.outputs || {}).length > 0 && (
                    <div>
                      <div className="field-label">各节点结构化产出 (Outputs)</div>
                      <pre className="markdown-preview" style={{ margin: 0 }}>
                        {JSON.stringify(taskDetail.task.outputs, null, 2)}
                      </pre>
                    </div>
                  )}
                </>
              )}

              {drawerTab === 'checks' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
                  {taskDetail.checks.length === 0 ? (
                    <div className="empty-box">尚未执行任何客观校验器（未跑的检查绝不伪装为通过）</div>
                  ) : (
                    taskDetail.checks.map((c) => (
                      <div
                        key={c.id}
                        className="card"
                        style={{ padding: '11px 14px', display: 'flex', alignItems: 'flex-start', gap: 10 }}
                      >
                        {c.status === 'pass' && <CheckCircle2 size={17} color="var(--emerald)" />}
                        {c.status === 'fail' && <XCircle size={17} color="var(--rose)" />}
                        {c.status === 'not_run' && <CircleDashed size={17} color="var(--text-faint)" />}
                        <div style={{ flex: 1 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span className="mono" style={{ fontWeight: 600 }}>
                              [{c.node_id}] {c.check_id}
                            </span>
                            <span
                              className={`badge ${
                                c.status === 'pass'
                                  ? 'badge-emerald'
                                  : c.status === 'fail'
                                    ? 'badge-rose'
                                    : 'badge-neutral'
                              }`}
                            >
                              {c.status.toUpperCase()}
                            </span>
                          </div>
                          <div style={{ fontSize: 12.2, color: 'var(--text-secondary)', marginTop: 4 }}>
                            {c.detail}
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}

              {drawerTab === 'timeline' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {taskDetail.events.map((ev) => (
                    <div
                      key={ev.seq}
                      className="card"
                      style={{ padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 5 }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                          <span className="badge badge-brand mono">#{ev.seq}</span>
                          <span style={{ fontWeight: 600 }}>{ev.event_type}</span>
                          {ev.node_id && <span className="badge badge-neutral mono">{ev.node_id}</span>}
                          <span className="badge badge-violet">{ev.actor}</span>
                        </div>
                        <span style={{ fontSize: 11.5, color: 'var(--text-faint)' }}>
                          <Clock size={11} style={{ verticalAlign: 'middle', marginRight: 3 }} />
                          {formatRelativeTime(ev.created_at)}
                        </span>
                      </div>
                      <pre
                        className="mono"
                        style={{
                          margin: 0,
                          fontSize: 11.5,
                          color: 'var(--text-secondary)',
                          whiteSpace: 'pre-wrap',
                        }}
                      >
                        {JSON.stringify(ev.payload)}
                      </pre>
                    </div>
                  ))}
                </div>
              )}

              {drawerTab === 'snapshots' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {taskDetail.snapshots.length === 0 ? (
                    <div className="empty-box">
                      当前任务尚未进入可写节点（<code className="mono">permission: mutating</code>），暂无影子快照
                    </div>
                  ) : (
                    taskDetail.snapshots.map((snap) => (
                      <div key={snap.id} className="card" style={{ padding: 14 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                          <div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                              <span className="badge badge-brand">{snap.phase.toUpperCase()}</span>
                              <span className="mono" style={{ fontWeight: 600 }}>
                                {snap.node_id}
                              </span>
                              <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                                {snap.commit_sha.slice(0, 10)}
                              </span>
                            </div>
                            <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-faint)', marginTop: 3 }}>
                              {snap.ref_name} · 脏文件数: {snap.dirty_files_count}
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              className="btn btn-sm"
                              onClick={() => handleLoadSnapshotDiff(taskDetail.task.id, snap.id)}
                            >
                              <FileDiff size={13} /> 查看 Diff
                            </button>
                            <button
                              className="btn btn-danger btn-sm"
                              disabled={busyAction}
                              onClick={() => handleRestoreSnapshot(taskDetail.task.id, snap.id)}
                            >
                              <RotateCcw size={13} /> 还原至此快照
                            </button>
                          </div>
                        </div>
                        {snapshotDiffs[snap.id] !== undefined && (
                          <div style={{ marginTop: 10 }}>{renderUnifiedDiff(snapshotDiffs[snap.id])}</div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
