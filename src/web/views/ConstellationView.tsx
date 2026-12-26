import {
  Background,
  BackgroundVariant,
  type Connection,
  Controls,
  type Edge,
  Handle,
  MarkerType,
  type Node,
  type NodeChange,
  type NodeProps,
  Position,
  ReactFlow,
  applyNodeChanges,
} from '@xyflow/react'
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Database,
  Eye,
  FolderOpen,
  GitFork,
  LayoutGrid,
  Link2,
  Lock,
  Pencil,
  Plus,
  Save,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Unlink,
  X,
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type BaselineCategory,
  type BaselineEntryItem,
  CATEGORY_META,
  generateBaselineShortKey,
  listAllBaselineEntries,
  parseSmartEntryInput,
  resolveBaselineCategory,
  resolveBaselineKeyLabel,
  resolveBaselineValue,
} from '../../shared/baseline-labels'
import type {
  ArtifactCheckDef,
  ArtifactCheckKind,
  BaselineDef,
  BaselineRecord,
  KbDocumentRecord,
  RejectionItem,
  SynthesizedBrief,
  WorkflowEdgeDef,
  WorkflowNodeDef,
  WorkflowRecord,
} from '../../shared/types'
import { api } from '../api'

interface ConstellationViewProps {
  workflows: WorkflowRecord[]
  baselines: BaselineRecord[]
  rejections: RejectionItem[]
  onRefreshAll: () => void
  notify: (msg: string, isError?: boolean) => void
}

/* ---------------- Custom Interactive Chinese Canvas Cards ---------------- */

interface HubNodeData {
  baselineName: string
  entries: BaselineEntryItem[]
  expandedKeys: Set<string>
  onToggleExpand: (key: string) => void
  onQuickAdd: () => void
  onEditEntry: (entry: BaselineEntryItem) => void
  [key: string]: unknown
}

const BaselineHubFlowNode: React.FC<NodeProps> = ({ data, selected }) => {
  const d = data as HubNodeData
  const previewEntries = d.entries.slice(0, 8)

  return (
    <div className={`rf-baseline-hub ${selected ? 'selected' : ''}`}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Database size={14} color="var(--brand)" />
          <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text-primary)' }}>
            项目基线总览库
          </span>
        </div>
        <span className="badge badge-brand">{d.entries.length} 项</span>
      </div>

      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 8 }}>
        {d.baselineName} · 拖右侧圆点连向工序即可挂载
      </div>

      <div className="nodrag" style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        {previewEntries.map((entry) => {
          const isExp = d.expandedKeys.has(`hub:${entry.keyPath}`)
          return (
            <div
              key={entry.keyPath}
              className={`rf-chip-item ${isExp ? 'expanded' : ''}`}
              onClick={(e) => {
                e.stopPropagation()
                d.onToggleExpand(`hub:${entry.keyPath}`)
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, paddingRight: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                  {isExp ? <ChevronDown size={12} color="var(--brand)" /> : <ChevronRight size={12} color="var(--text-muted)" />}
                  <span
                    className={`badge ${
                      entry.category === 'conventions'
                        ? 'badge-amber'
                        : entry.category === 'paths'
                          ? 'badge-brand'
                          : 'badge-violet'
                    }`}
                    style={{ fontSize: 10, padding: '0 5px' }}
                  >
                    {CATEGORY_META[entry.category].badge}
                  </span>
                  <span
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      color: 'var(--text-primary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {entry.label}
                  </span>
                </div>
                {!isExp && (
                  <span style={{ fontSize: 11, color: 'var(--text-faint)', flexShrink: 0 }}>...</span>
                )}
              </div>

              {isExp && (
                <div className="rf-chip-detail">
                  <div>{entry.value}</div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 5 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ padding: '2px 7px', fontSize: 11 }}
                      onClick={(e) => {
                        e.stopPropagation()
                        d.onEditEntry(entry)
                      }}
                    >
                      <Pencil size={10} /> 修改此项
                    </button>
                  </div>
                </div>
              )}

              <Handle
                id={entry.keyPath}
                type="source"
                position={Position.Right}
                title={`拖拽连向任意工序以挂载「${entry.label}」`}
                style={{
                  background: 'var(--brand)',
                  width: 8,
                  height: 8,
                  right: -5,
                  top: 15,
                }}
              />
            </div>
          )
        })}

        {d.entries.length > 8 && (
          <div style={{ fontSize: 11, color: 'var(--text-muted)', textAlign: 'center', paddingTop: 2 }}>
            另有 {d.entries.length - 8} 项，点击卡片在右侧查看全部
          </div>
        )}

        <button
          type="button"
          className="rf-inline-add-btn"
          onClick={(e) => {
            e.stopPropagation()
            d.onQuickAdd()
          }}
        >
          <Plus size={12} /> 新增基线约束 / 路径
        </button>
      </div>
    </div>
  )
}

interface BaselineNodeData {
  stepNodeId: string
  stepNodeName: string
  baselineName: string
  items: Array<{
    keyPath: string
    category: BaselineCategory
    label: string
    value: string
  }>
  expandedKeys: Set<string>
  onToggleExpand: (key: string) => void
  onUnbindKey: (stepNodeId: string, keyPath: string) => void
  onEditKey: (keyPath: string) => void
  onOpenAddForStep: (stepNodeId: string) => void
  [key: string]: unknown
}

const BaselineFlowNode: React.FC<NodeProps> = ({ data, selected }) => {
  const d = data as BaselineNodeData
  return (
    <div className={`rf-baseline-node ${selected ? 'selected' : ''}`}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
          <FolderOpen size={13} color="var(--brand)" />
          <span style={{ fontSize: 11.8, fontWeight: 700, color: 'var(--brand)' }}>
            本步所需基线 ({d.items.length})
          </span>
        </div>
        <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>点条目展开</span>
      </div>

      <div className="nodrag" style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        {d.items.map((it) => {
          const expId = `${d.stepNodeId}:${it.keyPath}`
          const isExp = d.expandedKeys.has(expId)
          return (
            <div
              key={it.keyPath}
              className={`rf-chip-item ${isExp ? 'expanded' : ''}`}
              onClick={(e) => {
                e.stopPropagation()
                d.onToggleExpand(expId)
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                  {isExp ? <ChevronDown size={12} color="var(--brand)" /> : <ChevronRight size={12} color="var(--text-muted)" />}
                  <span
                    className={`badge ${
                      it.category === 'conventions'
                        ? 'badge-amber'
                        : it.category === 'paths'
                          ? 'badge-brand'
                          : 'badge-violet'
                    }`}
                    style={{ fontSize: 10, padding: '0 5px' }}
                  >
                    {CATEGORY_META[it.category].badge}
                  </span>
                  <span
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      color: 'var(--text-primary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {it.label}
                  </span>
                </div>
                {!isExp && <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>...</span>}
              </div>

              {isExp && (
                <div className="rf-chip-detail">
                  <div>{it.value || <span style={{ color: 'var(--rose-text)' }}>(当前基线未配置此值)</span>}</div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 6 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ padding: '2px 6px', fontSize: 10.5 }}
                      onClick={(e) => {
                        e.stopPropagation()
                        d.onEditKey(it.keyPath)
                      }}
                    >
                      <Pencil size={10} /> 编辑内容
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      style={{ padding: '2px 6px', fontSize: 10.5 }}
                      onClick={(e) => {
                        e.stopPropagation()
                        d.onUnbindKey(d.stepNodeId, it.keyPath)
                      }}
                    >
                      <Unlink size={10} /> 取消挂载
                    </button>
                  </div>
                </div>
              )}
            </div>
          )
        })}

        <button
          type="button"
          className="rf-inline-add-btn"
          onClick={(e) => {
            e.stopPropagation()
            d.onOpenAddForStep(d.stepNodeId)
          }}
        >
          <Plus size={11} /> 挂载 / 新增约束与路径
        </button>
      </div>

      <Handle type="source" position={Position.Right} style={{ background: 'var(--brand)', width: 7, height: 7 }} />
    </div>
  )
}

interface StepNodeData {
  node: WorkflowNodeDef
  stepIndex: number
  isEntry: boolean
  expandedConstraints: boolean
  onToggleConstraints: (nodeId: string) => void
  [key: string]: unknown
}

const StepFlowNode: React.FC<NodeProps> = ({ data, selected }) => {
  const d = data as StepNodeData
  const n = d.node
  const isHuman = n.guard.checkpoint === 'human'
  const isMutating = n.permission === 'mutating'
  const constraints = n.guard.constraints ?? []

  return (
    <div className={`rf-step-node ${selected ? 'selected' : ''}`}>
      <Handle
        type="target"
        position={Position.Top}
        title="拖入连线作为上一步流转入口"
        style={{ background: 'var(--brand)', width: 9, height: 9 }}
      />
      <Handle
        id="bl-in"
        type="target"
        position={Position.Left}
        title="从左侧项目基线拖入条目自动挂载"
        style={{ background: 'var(--brand)', width: 7, height: 7 }}
      />

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 5 }}>
        <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)' }}>
          工序 {d.stepIndex}
        </span>
        <div style={{ display: 'flex', gap: 4 }}>
          {d.isEntry && <span className="badge badge-brand">起点工序</span>}
          {n.fanout?.enabled && <span className="badge badge-violet">并发扇出</span>}
        </div>
      </div>

      <div style={{ fontWeight: 700, fontSize: 14, color: 'var(--text-primary)', marginBottom: 8 }}>
        {n.name}
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
        <span className={`badge ${isMutating ? 'badge-violet' : 'badge-neutral'}`}>
          {isMutating ? <Pencil size={10} /> : <Lock size={10} />}
          {isMutating ? '允许改写代码' : '只读安全分析'}
        </span>
        <span className={`badge ${isHuman ? 'badge-amber' : 'badge-emerald'}`}>
          <ShieldCheck size={10} />
          {isHuman ? '需我人工拍板' : '自动校验过关'}
        </span>
        {n.guard.checks.length > 0 && (
          <span className="badge badge-neutral">{n.guard.checks.length} 项客观检查</span>
        )}
      </div>

      {constraints.length > 0 && (
        <div
          className="nodrag rf-chip-item"
          style={{ marginTop: 8, background: 'var(--amber-soft)', borderColor: 'var(--amber-border)' }}
          onClick={(e) => {
            e.stopPropagation()
            d.onToggleConstraints(n.id)
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11.5, fontWeight: 600, color: 'var(--amber-text)' }}>
            <span>🛡️ 本步专属约束 ({constraints.length} 条)</span>
            <span>{d.expandedConstraints ? '收起' : '展开...'}</span>
          </div>
          {d.expandedConstraints && (
            <div className="rf-chip-detail" style={{ color: 'var(--text-primary)' }}>
              {constraints.map((c, idx) => (
                <div key={idx} style={{ marginBottom: 3 }}>
                  • {c}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <Handle id="sat-out" type="source" position={Position.Right} style={{ background: '#06b6d4', width: 6, height: 6 }} />
      <Handle
        type="source"
        position={Position.Bottom}
        title="向下拖出连线至下一步工序（向上拖回可创建回退边）"
        style={{ background: 'var(--brand)', width: 9, height: 9 }}
      />
    </div>
  )
}

interface SatelliteNodeData {
  stepNodeId: string
  links: Array<{ raw: string; displayTitle: string; kind: 'doc' | 'tag' }>
  rejections: RejectionItem[]
  expandedKeys: Set<string>
  onToggleExpand: (key: string) => void
  onRemoveKnowledge: (stepNodeId: string, index: number) => void
  onOpenMountKnowledge: (stepNodeId: string) => void
  [key: string]: unknown
}

const SatelliteFlowNode: React.FC<NodeProps> = ({ data, selected }) => {
  const d = data as SatelliteNodeData
  return (
    <div className={`rf-satellite-node ${selected ? 'selected' : ''}`}>
      <Handle type="target" position={Position.Left} style={{ background: '#06b6d4', width: 7, height: 7 }} />
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <BookOpen size={13} color="#0891b2" />
          <span style={{ fontSize: 11.8, fontWeight: 700, color: 'var(--text-primary)' }}>
            关联知识与红线
          </span>
        </div>
        <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>点条目展开</span>
      </div>

      <div className="nodrag" style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        {d.links.map((lk, idx) => {
          const expId = `sat:${d.stepNodeId}:${idx}`
          const isExp = d.expandedKeys.has(expId)
          return (
            <div
              key={idx}
              className={`rf-chip-item ${isExp ? 'expanded' : ''}`}
              onClick={(e) => {
                e.stopPropagation()
                d.onToggleExpand(expId)
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 5 }}>
                <span
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {lk.kind === 'doc' ? '📄 ' : '🏷️ '}
                  {lk.displayTitle}
                </span>
                {!isExp && <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>...</span>}
              </div>
              {isExp && (
                <div className="rf-chip-detail">
                  <div>{lk.kind === 'doc' ? `本地文档路径：${lk.raw}` : `按标签召回：#${lk.raw}`}</div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 5 }}>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      style={{ padding: '2px 6px', fontSize: 10.5 }}
                      onClick={(e) => {
                        e.stopPropagation()
                        d.onRemoveKnowledge(d.stepNodeId, idx)
                      }}
                    >
                      <Unlink size={10} /> 移除关联
                    </button>
                  </div>
                </div>
              )}
            </div>
          )
        })}

        {d.rejections.map((r) => {
          const expId = `rej:${d.stepNodeId}:${r.id}`
          const isExp = d.expandedKeys.has(expId)
          return (
            <div
              key={r.id}
              className={`rf-chip-item ${isExp ? 'expanded' : ''}`}
              style={{ background: 'var(--rose-soft)', borderColor: 'var(--rose-border)' }}
              onClick={(e) => {
                e.stopPropagation()
                d.onToggleExpand(expId)
              }}
            >
              <div style={{ fontSize: 11.8, fontWeight: 600, color: 'var(--rose-text)' }}>
                ⛔ 避坑：{r.title}
              </div>
              {isExp && <div className="rf-chip-detail">{r.reason}</div>}
            </div>
          )
        })}

        <button
          type="button"
          className="rf-inline-add-btn"
          onClick={(e) => {
            e.stopPropagation()
            d.onOpenMountKnowledge(d.stepNodeId)
          }}
        >
          <Plus size={11} /> 关联知识文档 / 护栏
        </button>
      </div>
    </div>
  )
}

const NODE_TYPES = {
  baselineHub: BaselineHubFlowNode,
  baselineCard: BaselineFlowNode,
  stepCard: StepFlowNode,
  satelliteCard: SatelliteFlowNode,
}

/* ---------------- Main Constellation View ---------------- */

export const ConstellationView: React.FC<ConstellationViewProps> = ({
  workflows,
  baselines,
  rejections,
  onRefreshAll,
  notify,
}) => {
  const [selectedWfId, setSelectedWfId] = useState<string>(workflows[0]?.id ?? '')
  const [simBaselineId, setSimBaselineId] = useState<string>(baselines[0]?.id ?? '')
  const [selectedNodeId, setSelectedNodeId] = useState<string>('')
  const [selectedEdgeIndex, setSelectedEdgeIndex] = useState<number | null>(null)

  // Right Panel Mode: 'step' (工序配置) | 'baseline' (项目基线库) | 'edge' (连线设置) | 'brief' (简报预览)
  const [panelMode, setPanelMode] = useState<'step' | 'baseline' | 'edge' | 'brief'>('step')

  // Expanded chips directly inside React Flow cards
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
  const [expandedNodeConstraints, setExpandedNodeConstraints] = useState<Set<string>>(() => new Set())

  const [rfNodes, setRfNodes] = useState<Node[]>([])
  const [rfEdges, setRfEdges] = useState<Edge[]>([])
  const [vaultDocs, setVaultDocs] = useState<KbDocumentRecord[]>([])
  const [briefPreview, setBriefPreview] = useState<SynthesizedBrief | null>(null)
  const [saving, setSaving] = useState(false)

  // Quick Add / Edit Baseline Entry State
  const [newEntryCat, setNewEntryCat] = useState<BaselineCategory>('conventions')
  const [newEntryTitle, setNewEntryTitle] = useState('')
  const [newEntryValue, setNewEntryValue] = useState('')
  const [bindNewToCurrentStep, setBindNewToCurrentStep] = useState(true)
  const [bindNewToGlobalWf, setBindNewToGlobalWf] = useState(false)
  const quickAddInputRef = useRef<HTMLInputElement | null>(null)

  // Inline Editing Existing Baseline Entry
  const [editingEntryKey, setEditingEntryKey] = useState<string | null>(null)
  const [editingEntryLabel, setEditingEntryLabel] = useState('')
  const [editingEntryVal, setEditingEntryVal] = useState('')

  // Step Node Visual Form Drafts
  const [draftName, setDraftName] = useState('')
  const [draftPerm, setDraftPerm] = useState<'readonly' | 'mutating'>('readonly')
  const [draftCheckpoint, setDraftCheckpoint] = useState<'auto' | 'human'>('auto')
  const [draftMaxVisits, setDraftMaxVisits] = useState('')
  const [draftAction, setDraftAction] = useState('')
  const [draftOutputs, setDraftOutputs] = useState('')
  const [newStepConstraint, setNewStepConstraint] = useState('')
  const [newGlobalConstraint, setNewGlobalConstraint] = useState('')
  const [selectedDocToMount, setSelectedDocToMount] = useState('')
  const [newTagToMount, setNewTagToMount] = useState('')

  // Visual Check Builder
  const [newCheckKind, setNewCheckKind] = useState<ArtifactCheckKind>('file_exists')
  const [newCheckTarget, setNewCheckTarget] = useState('')

  // New Baseline / New Workflow Modals + Optional Advanced YAML Drawer
  const [newBaselineModal, setNewBaselineModal] = useState(false)
  const [nbName, setNbName] = useState('')
  const [nbDesc, setNbDesc] = useState('')
  const [yamlDrawerOpen, setYamlDrawerOpen] = useState(false)

  useEffect(() => {
    api
      .listVaultDocuments()
      .then((res) => setVaultDocs(res.documents))
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (!selectedWfId && workflows.length > 0) setSelectedWfId(workflows[0].id)
  }, [workflows, selectedWfId])

  useEffect(() => {
    if (!simBaselineId && baselines.length > 0) setSimBaselineId(baselines[0].id)
  }, [baselines, simBaselineId])

  const activeWf = useMemo(
    () => workflows.find((w) => w.id === selectedWfId) ?? workflows[0] ?? null,
    [workflows, selectedWfId],
  )
  const activeBl = useMemo(
    () => baselines.find((b) => b.id === simBaselineId) ?? null,
    [baselines, simBaselineId],
  )

  const allBaselineEntries = useMemo(
    () => listAllBaselineEntries(activeBl?.merged),
    [activeBl],
  )

  useEffect(() => {
    if (!activeWf) return
    if (!selectedNodeId || !activeWf.parsed.nodes.some((n) => n.id === selectedNodeId)) {
      setSelectedNodeId(activeWf.parsed.entry_node)
    }
  }, [activeWf, selectedNodeId])

  const activeStepNode = useMemo(
    () =>
      activeWf?.parsed.nodes.find((n) => n.id === selectedNodeId) ??
      activeWf?.parsed.nodes[0] ??
      null,
    [activeWf, selectedNodeId],
  )

  // Sync Step Form Draft when selection changes
  useEffect(() => {
    if (!activeStepNode) return
    setDraftName(activeStepNode.name)
    setDraftPerm(activeStepNode.permission)
    setDraftCheckpoint(activeStepNode.guard.checkpoint)
    setDraftMaxVisits(
      activeStepNode.guard.max_visits ? String(activeStepNode.guard.max_visits) : '',
    )
    setDraftAction(activeStepNode.action)
    setDraftOutputs(activeStepNode.outputs.join(', '))
  }, [activeStepNode])

  const toggleExpandChip = useCallback((key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const toggleNodeConstraints = useCallback((nodeId: string) => {
    setExpandedNodeConstraints((prev) => {
      const next = new Set(prev)
      if (next.has(nodeId)) next.delete(nodeId)
      else next.add(nodeId)
      return next
    })
  }, [])

  /* ---------------- Automatic Background YAML Savers ---------------- */

  const persistWorkflow = useCallback(
    async (nextParsed: WorkflowRecord['parsed'], toastMsg?: string) => {
      setSaving(true)
      try {
        await api.saveWorkflow(nextParsed.id, { parsed: nextParsed })
        if (toastMsg) notify(toastMsg)
        onRefreshAll()
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), true)
      } finally {
        setSaving(false)
      }
    },
    [notify, onRefreshAll],
  )

  const persistBaseline = useCallback(
    async (nextMerged: BaselineDef, toastMsg?: string) => {
      setSaving(true)
      try {
        await api.saveBaseline(nextMerged.id, { parsed: nextMerged })
        if (toastMsg) notify(toastMsg)
        onRefreshAll()
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), true)
      } finally {
        setSaving(false)
      }
    },
    [notify, onRefreshAll],
  )

  const handleToggleBindBaselineKey = useCallback(
    async (stepNodeId: string, keyPath: string, forceBind?: boolean) => {
      if (!activeWf) return
      const label = resolveBaselineKeyLabel(activeBl?.merged, keyPath)
      let boundNow = false
      const nextNodes = activeWf.parsed.nodes.map((n) => {
        if (n.id !== stepNodeId) return n
        const exists = n.baseline_keys.includes(keyPath)
        const shouldBind = forceBind !== undefined ? forceBind : !exists
        boundNow = shouldBind
        const nextKeys = shouldBind
          ? exists
            ? n.baseline_keys
            : [...n.baseline_keys, keyPath]
          : n.baseline_keys.filter((k) => k !== keyPath)
        return { ...n, baseline_keys: nextKeys }
      })
      await persistWorkflow(
        { ...activeWf.parsed, nodes: nextNodes },
        boundNow ? `已挂载「${label}」并自动更新流程` : `已取消挂载「${label}」`,
      )
    },
    [activeWf, activeBl, persistWorkflow],
  )

  const handleRemoveKnowledgeLink = useCallback(
    async (stepNodeId: string, idxToRemove: number) => {
      if (!activeWf) return
      const nextNodes = activeWf.parsed.nodes.map((n) => {
        if (n.id !== stepNodeId) return n
        return {
          ...n,
          knowledge: n.knowledge.filter((_, i) => i !== idxToRemove),
        }
      })
      await persistWorkflow({ ...activeWf.parsed, nodes: nextNodes }, '已移除关联知识文档')
    },
    [activeWf, persistWorkflow],
  )

  /* ---------------- Build Interactive Constellation Graph ---------------- */

  const rebuildGraph = useCallback(
    (ignoreSavedLayout = false) => {
      if (!activeWf) return
      const wf = activeWf.parsed
      const savedLayout = ignoreSavedLayout ? {} : activeWf.layout ?? {}

      const nodes: Node[] = []
      const edges: Edge[] = []

      // 1. Top-Left Project Baseline Overview Hub Card
      if (activeBl) {
        nodes.push({
          id: 'hub_baseline',
          type: 'baselineHub',
          position: savedLayout['hub_baseline'] ?? { x: -30, y: 40 },
          selected: panelMode === 'baseline',
          data: {
            baselineName: activeBl.name,
            entries: allBaselineEntries,
            expandedKeys,
            onToggleExpand: toggleExpandChip,
            onQuickAdd: () => {
              setPanelMode('baseline')
              setTimeout(() => quickAddInputRef.current?.focus(), 60)
            },
            onEditEntry: (entry: BaselineEntryItem) => {
              setPanelMode('baseline')
              setEditingEntryKey(entry.keyPath)
              setEditingEntryLabel(entry.label)
              setEditingEntryVal(entry.value)
            },
          } satisfies HubNodeData,
        })
      }

      // 2. Center Workflow Step Nodes + Per-Step Chinese Baseline & Knowledge Cards
      wf.nodes.forEach((n, idx) => {
        const defaultPos = { x: 610, y: 50 + idx * 215 }
        const pos = savedLayout[n.id] ?? defaultPos

        nodes.push({
          id: n.id,
          type: 'stepCard',
          position: pos,
          selected: panelMode === 'step' && n.id === selectedNodeId,
          data: {
            node: n,
            stepIndex: idx + 1,
            isEntry: n.id === wf.entry_node,
            expandedConstraints: expandedNodeConstraints.has(n.id),
            onToggleConstraints: toggleNodeConstraints,
          } satisfies StepNodeData,
        })

        // Left Per-Step Baseline Card (All in Chinese, expandable!)
        if (n.baseline_keys.length > 0) {
          const blNodeId = `bl_${n.id}`
          const mappedItems = n.baseline_keys.map((keyPath) => ({
            keyPath,
            category: resolveBaselineCategory(keyPath),
            label: resolveBaselineKeyLabel(activeBl?.merged, keyPath),
            value: resolveBaselineValue(activeBl?.merged, keyPath) ?? '',
          }))

          nodes.push({
            id: blNodeId,
            type: 'baselineCard',
            position: savedLayout[blNodeId] ?? { x: pos.x - 305, y: pos.y + 4 },
            draggable: true,
            data: {
              stepNodeId: n.id,
              stepNodeName: n.name,
              baselineName: activeBl?.name ?? '未选基线',
              items: mappedItems,
              expandedKeys,
              onToggleExpand: toggleExpandChip,
              onUnbindKey: (stepId, kp) => void handleToggleBindBaselineKey(stepId, kp, false),
              onEditKey: (kp) => {
                const target = allBaselineEntries.find((e) => e.keyPath === kp)
                setPanelMode('baseline')
                if (target) {
                  setEditingEntryKey(target.keyPath)
                  setEditingEntryLabel(target.label)
                  setEditingEntryVal(target.value)
                }
              },
              onOpenAddForStep: (stepId) => {
                setSelectedNodeId(stepId)
                setPanelMode('baseline')
                setBindNewToCurrentStep(true)
                setTimeout(() => quickAddInputRef.current?.focus(), 60)
              },
            } satisfies BaselineNodeData,
          })

          edges.push({
            id: `e_${blNodeId}_${n.id}`,
            source: blNodeId,
            target: n.id,
            targetHandle: 'bl-in',
            animated: true,
            style: { stroke: '#4096FF', strokeDasharray: '4 4', strokeWidth: 1.5 },
          })
        }

        // Right Knowledge & Guardrail Satellite Card
        const nodeRejections = rejections.filter(
          (r) =>
            r.active &&
            (r.scope === 'global' ||
              (r.scope === 'baseline' && r.baseline_id === activeBl?.id) ||
              (r.scope === 'workflow_node' && r.workflow_id === wf.id && r.node_id === n.id)),
        )

        const friendlyLinks = n.knowledge.map((k) => {
          if (k.ref) {
            const matchedDoc = vaultDocs.find((d) => d.rel_path === k.ref)
            const fileName = k.ref.split('/').pop()?.replace(/\.md$/i, '') || k.ref
            return {
              raw: k.ref,
              displayTitle: matchedDoc?.title || fileName,
              kind: 'doc' as const,
            }
          }
          return {
            raw: k.tag || '',
            displayTitle: k.tag || '',
            kind: 'tag' as const,
          }
        })

        if (friendlyLinks.length > 0 || nodeRejections.length > 0) {
          const satId = `sat_${n.id}`
          nodes.push({
            id: satId,
            type: 'satelliteCard',
            position: savedLayout[satId] ?? { x: pos.x + 318, y: pos.y + 4 },
            draggable: true,
            data: {
              stepNodeId: n.id,
              links: friendlyLinks,
              rejections: nodeRejections,
              expandedKeys,
              onToggleExpand: toggleExpandChip,
              onRemoveKnowledge: (stepId, linkIdx) =>
                void handleRemoveKnowledgeLink(stepId, linkIdx),
              onOpenMountKnowledge: (stepId) => {
                setSelectedNodeId(stepId)
                setPanelMode('step')
              },
            } satisfies SatelliteNodeData,
          })

          edges.push({
            id: `e_${n.id}_${satId}`,
            source: n.id,
            sourceHandle: 'sat-out',
            target: satId,
            style: { stroke: '#06b6d4', strokeDasharray: '3 3', strokeWidth: 1.4 },
          })
        }
      })

      // 3. Workflow Flow & Backtrack Edges
      wf.edges.forEach((e, idx) => {
        const isBack = Boolean(e.backtrack)
        const isSelected = panelMode === 'edge' && selectedEdgeIndex === idx
        edges.push({
          id: `wf_edge_${idx}`,
          source: e.from,
          target: e.to,
          type: 'smoothstep',
          selected: isSelected,
          label:
            e.label ||
            (isBack
              ? `回退重试 (最多 ${e.max_triggers ?? wf.limits.max_backtracks_per_edge} 次)`
              : e.when || '下一步'),
          labelStyle: {
            fontSize: 11.5,
            fontWeight: 600,
            fill: isBack ? '#d97706' : '#1677ff',
          },
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color: isBack ? '#f59e0b' : '#4096FF',
          },
          style: {
            stroke: isSelected ? '#0958d9' : isBack ? '#f59e0b' : '#4096FF',
            strokeWidth: isSelected ? 3 : 2.1,
            strokeDasharray: isBack ? '6 4' : undefined,
          },
        })
      })

      setRfNodes(nodes)
      setRfEdges(edges)
    },
    [
      activeWf,
      activeBl,
      allBaselineEntries,
      expandedKeys,
      expandedNodeConstraints,
      panelMode,
      selectedNodeId,
      selectedEdgeIndex,
      rejections,
      vaultDocs,
      toggleExpandChip,
      toggleNodeConstraints,
      handleToggleBindBaselineKey,
      handleRemoveKnowledgeLink,
    ],
  )

  useEffect(() => {
    rebuildGraph(false)
  }, [rebuildGraph])

  // Live Brief Preview
  useEffect(() => {
    if (!activeWf || !activeStepNode) return
    api
      .previewWorkflowNode(activeWf.id, {
        node_id: activeStepNode.id,
        baseline_id: simBaselineId || undefined,
      })
      .then((res) => setBriefPreview(res.brief))
      .catch(() => {})
  }, [activeWf, activeStepNode, simBaselineId, workflows, baselines])

  const onNodesChange = useCallback((changes: NodeChange[]) => {
    setRfNodes((nds) => applyNodeChanges(changes, nds))
  }, [])

  // Auto-save node drag coordinates on drag stop!
  const handleNodeDragStop = useCallback(async () => {
    if (!activeWf) return
    const positions: Record<string, { x: number; y: number }> = {}
    for (const n of rfNodes) {
      positions[n.id] = { x: Math.round(n.position.x), y: Math.round(n.position.y) }
    }
    try {
      await api.saveWorkflowLayout(activeWf.id, positions)
    } catch {
      // ignore transient layout save error
    }
  }, [activeWf, rfNodes])

  // Drag-and-connect directly on Canvas!
  const handleConnect = useCallback(
    async (conn: Connection) => {
      if (!activeWf || !conn.source || !conn.target) return

      // Case 1: Dragging from Baseline Hub entry handle -> Step Node (Binds baseline item!)
      if (conn.source === 'hub_baseline' && conn.sourceHandle) {
        const stepTarget = activeWf.parsed.nodes.find((n) => n.id === conn.target)
        if (stepTarget) {
          await handleToggleBindBaselineKey(stepTarget.id, conn.sourceHandle, true)
        }
        return
      }

      // Case 2: Dragging from Step Node -> Step Node (Creates flow or backtrack edge!)
      const srcIdx = activeWf.parsed.nodes.findIndex((n) => n.id === conn.source)
      const dstIdx = activeWf.parsed.nodes.findIndex((n) => n.id === conn.target)
      if (srcIdx === -1 || dstIdx === -1 || conn.source === conn.target) return

      const isBacktrack = dstIdx < srcIdx
      const hasDefault = activeWf.parsed.edges.some(e => e.from === conn.source && (e.default || !e.when))
      const newEdge: WorkflowEdgeDef = {
        from: conn.source,
        to: conn.target,
        ...(isBacktrack
          ? { backtrack: true, when: 'revisit_' + conn.target, max_triggers: 2, label: '未达标回退重查' }
          : hasDefault ? { when: 'to_' + conn.target, label: '条件分支' }
            : { default: true, label: '下一步' }),
      }
      await persistWorkflow(
        {
          ...activeWf.parsed,
          edges: [...activeWf.parsed.edges, newEdge],
        },
        isBacktrack ? '已创建回退连线并自动保存' : '已创建工序流转连线并自动保存',
      )
    },
    [activeWf, handleToggleBindBaselineKey, persistWorkflow],
  )

  /* ---------------- Visual Baseline CRUD Actions ---------------- */

  const handleAddBaselineEntry = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!activeBl) return

    const { label, value } = parseSmartEntryInput(newEntryTitle, newEntryValue)
    if (!label || !value) {
      notify('请填写名称与具体内容（也支持直接输入“提交检查：具体要求...”）', true)
      return
    }

    const existingKeys = allBaselineEntries.map((it) => it.keyPath)
    const shortKey = generateBaselineShortKey(newEntryCat, label, existingKeys)
    const fullKeyPath = `${newEntryCat}.${shortKey}`

    const merged = activeBl.merged
    const nextMerged: BaselineDef = {
      ...merged,
      labels: {
        ...(merged.labels ?? {}),
        [fullKeyPath]: label,
      },
      [newEntryCat]: {
        ...((merged[newEntryCat] as Record<string, unknown> | undefined) ?? {}),
        [shortKey]: value,
      },
    }

    setSaving(true)
    try {
      await api.saveBaseline(nextMerged.id, { parsed: nextMerged })

      if (activeWf && (bindNewToCurrentStep || bindNewToGlobalWf)) {
        const nextNodes = bindNewToCurrentStep && activeStepNode
          ? activeWf.parsed.nodes.map((n) =>
              n.id === activeStepNode.id && !n.baseline_keys.includes(fullKeyPath)
                ? { ...n, baseline_keys: [...n.baseline_keys, fullKeyPath] }
                : n,
            )
          : activeWf.parsed.nodes

        const nextGlobalConstraints = bindNewToGlobalWf
          ? [...activeWf.parsed.global_constraints, `${label}：${value}`]
          : activeWf.parsed.global_constraints

        await api.saveWorkflow(activeWf.id, {
          parsed: {
            ...activeWf.parsed,
            nodes: nextNodes,
            global_constraints: nextGlobalConstraints,
          },
        })
      }

      setNewEntryTitle('')
      setNewEntryValue('')
      notify(`已将「${label}」加入项目基线并自动更新底层配置`)
      onRefreshAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    } finally {
      setSaving(false)
    }
  }

  const handleSaveEditedBaselineEntry = async (entry: BaselineEntryItem) => {
    if (!activeBl) return
    const merged = activeBl.merged
    const nextMerged: BaselineDef = {
      ...merged,
      labels: {
        ...(merged.labels ?? {}),
        [entry.keyPath]: editingEntryLabel.trim() || entry.label,
      },
      [entry.category]: {
        ...((merged[entry.category] as Record<string, unknown> | undefined) ?? {}),
        [entry.shortKey]: editingEntryVal,
      },
    }
    setEditingEntryKey(null)
    await persistBaseline(nextMerged, `已更新「${editingEntryLabel || entry.label}」`)
  }

  const handleDeleteBaselineEntry = async (entry: BaselineEntryItem) => {
    if (!activeBl) return
    if (!window.confirm(`确定从项目基线中删除「${entry.label}」吗？`)) return

    const merged = activeBl.merged
    const nextCategoryBucket = {
      ...((merged[entry.category] as Record<string, unknown> | undefined) ?? {}),
    }
    delete nextCategoryBucket[entry.shortKey]

    const nextLabels = { ...(merged.labels ?? {}) }
    delete nextLabels[entry.keyPath]

    await persistBaseline(
      {
        ...merged,
        labels: nextLabels,
        [entry.category]: nextCategoryBucket,
      },
      `已删除基线项「${entry.label}」`,
    )
  }

  const handleCreateNewBaseline = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!nbName.trim()) return
    const slug =
      nbName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || `project-${Date.now().toString(36).slice(-4)}`

    setSaving(true)
    try {
      const created = await api.createBaseline({
        id: slug,
        name: nbName.trim(),
        description: nbDesc.trim(),
        labels: {
          'paths.code_root': '代码根目录',
        },
        paths: {
          code_root: '',
        },
        conventions: {},
        modules: {},
        vars: {},
      })
      setSimBaselineId(created.baseline.id)
      setNewBaselineModal(false)
      setNbName('')
      setNbDesc('')
      setPanelMode('baseline')
      notify(`已创建新项目基线「${created.baseline.name}」`)
      onRefreshAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    } finally {
      setSaving(false)
    }
  }

  /* ---------------- Visual Step & Edge CRUD Actions ---------------- */

  const handleSaveStepBasic = async () => {
    if (!activeWf || !activeStepNode) return
    const nextNodes = activeWf.parsed.nodes.map((n) => {
      if (n.id !== activeStepNode.id) return n
      return {
        ...n,
        name: draftName.trim() || n.name,
        permission: draftPerm,
        action: draftAction,
        outputs: draftOutputs
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean),
        guard: {
          ...n.guard,
          checkpoint: draftCheckpoint,
          max_visits: draftMaxVisits.trim() ? Number(draftMaxVisits) : undefined,
        },
      }
    })
    await persistWorkflow({ ...activeWf.parsed, nodes: nextNodes }, `工序「${draftName}」已保存并同步`)
  }

  const handleSetAsEntryNode = async () => {
    if (!activeWf || !activeStepNode) return
    await persistWorkflow(
      { ...activeWf.parsed, entry_node: activeStepNode.id },
      `已将「${activeStepNode.name}」设为起点工序`,
    )
  }

  const handleAddStepNode = async () => {
    if (!activeWf) return
    const newId = `n_step_${Date.now().toString(36).slice(-4)}`
    const lastNode = activeWf.parsed.nodes[activeWf.parsed.nodes.length - 1]
    const nextParsed = {
      ...activeWf.parsed,
      nodes: [
        ...activeWf.parsed.nodes,
        {
          id: newId,
          name: `新工序 ${activeWf.parsed.nodes.length + 1}`,
          permission: 'readonly' as const,
          action: '请描述本步需要 AI 完成的分析或实现目标。',
          baseline_keys: [],
          knowledge: [],
          outputs: ['step_summary'],
          guard: {
            checkpoint: 'auto' as const,
            constraints: [],
            checks: [],
          },
        },
      ],
      edges: lastNode
        ? [...activeWf.parsed.edges, { from: lastNode.id, to: newId, default: true, label: '下一步' }]
        : activeWf.parsed.edges,
    }
    await persistWorkflow(nextParsed, '已在画布末尾新增工序节点')
    setSelectedNodeId(newId)
    setPanelMode('step')
  }

  const handleDeleteStepNode = async () => {
    if (!activeWf || !activeStepNode) return
    if (activeWf.parsed.nodes.length <= 1) {
      notify('流程母图至少需要保留 1 个工序节点', true)
      return
    }
    if (!window.confirm(`确定删除工序「${activeStepNode.name}」及其关联连线吗？`)) return
    const remainingNodes = activeWf.parsed.nodes.filter((n) => n.id !== activeStepNode.id)
    const remainingEdges = activeWf.parsed.edges.filter(
      (e) => e.from !== activeStepNode.id && e.to !== activeStepNode.id,
    )
    const nextEntry =
      activeWf.parsed.entry_node === activeStepNode.id
        ? remainingNodes[0].id
        : activeWf.parsed.entry_node

    await persistWorkflow(
      {
        ...activeWf.parsed,
        entry_node: nextEntry,
        nodes: remainingNodes,
        edges: remainingEdges,
      },
      `已删除工序「${activeStepNode.name}」`,
    )
    setSelectedNodeId(nextEntry)
  }

  const handleAddStepConstraint = async () => {
    if (!activeWf || !activeStepNode || !newStepConstraint.trim()) return
    const text = newStepConstraint.trim()
    const nextNodes = activeWf.parsed.nodes.map((n) =>
      n.id === activeStepNode.id
        ? {
            ...n,
            guard: {
              ...n.guard,
              constraints: [...(n.guard.constraints ?? []), text],
            },
          }
        : n,
    )
    setNewStepConstraint('')
    await persistWorkflow({ ...activeWf.parsed, nodes: nextNodes }, '已添加本步专属约束')
  }

  const handleRemoveStepConstraint = async (idx: number) => {
    if (!activeWf || !activeStepNode) return
    const nextNodes = activeWf.parsed.nodes.map((n) =>
      n.id === activeStepNode.id
        ? {
            ...n,
            guard: {
              ...n.guard,
              constraints: (n.guard.constraints ?? []).filter((_, i) => i !== idx),
            },
          }
        : n,
    )
    await persistWorkflow({ ...activeWf.parsed, nodes: nextNodes }, '已移除本步约束')
  }

  const handleAddGlobalConstraint = async () => {
    if (!activeWf || !newGlobalConstraint.trim()) return
    const next = [...activeWf.parsed.global_constraints, newGlobalConstraint.trim()]
    setNewGlobalConstraint('')
    await persistWorkflow({ ...activeWf.parsed, global_constraints: next }, '已添加母图全局约束')
  }

  const handleRemoveGlobalConstraint = async (idx: number) => {
    if (!activeWf) return
    const next = activeWf.parsed.global_constraints.filter((_, i) => i !== idx)
    await persistWorkflow({ ...activeWf.parsed, global_constraints: next }, '已移除全局约束')
  }

  const handleMountDocToStep = async () => {
    if (!activeWf || !activeStepNode || !selectedDocToMount) return
    const nextNodes = activeWf.parsed.nodes.map((n) => {
      if (n.id !== activeStepNode.id) return n
      if (n.knowledge.some((k) => k.ref === selectedDocToMount)) return n
      return {
        ...n,
        knowledge: [...n.knowledge, { ref: selectedDocToMount }],
      }
    })
    setSelectedDocToMount('')
    await persistWorkflow({ ...activeWf.parsed, nodes: nextNodes }, '已关联本地知识库文档')
  }

  const handleMountTagToStep = async () => {
    if (!activeWf || !activeStepNode || !newTagToMount.trim()) return
    const tag = newTagToMount.trim().replace(/^#+/, '')
    const nextNodes = activeWf.parsed.nodes.map((n) => {
      if (n.id !== activeStepNode.id) return n
      if (n.knowledge.some((k) => k.tag === tag)) return n
      return {
        ...n,
        knowledge: [...n.knowledge, { tag }],
      }
    })
    setNewTagToMount('')
    await persistWorkflow({ ...activeWf.parsed, nodes: nextNodes }, `已关联标签 #${tag}`)
  }

  const handleAddCheckToStep = async () => {
    if (!activeWf || !activeStepNode || !newCheckTarget.trim()) return
    const chkId = `chk_${Date.now().toString(36).slice(-4)}`
    const target = newCheckTarget.trim()
    const newChk: ArtifactCheckDef =
      newCheckKind === 'command_exit_zero'
        ? { id: chkId, kind: 'command_exit_zero', command: target }
        : newCheckKind === 'json_fields'
          ? { id: chkId, kind: 'json_fields', path: target, non_empty_paths: ['status'] }
          : newCheckKind === 'markdown_headings'
            ? { id: chkId, kind: 'markdown_headings', path: target, required_headings: ['结论'] }
            : { id: chkId, kind: 'file_exists', path: target }

    const nextNodes = activeWf.parsed.nodes.map((n) =>
      n.id === activeStepNode.id
        ? { ...n, guard: { ...n.guard, checks: [...n.guard.checks, newChk] } }
        : n,
    )
    setNewCheckTarget('')
    await persistWorkflow({ ...activeWf.parsed, nodes: nextNodes }, '已添加客观过关检查项')
  }

  const handleRemoveCheckFromStep = async (chkId: string) => {
    if (!activeWf || !activeStepNode) return
    const nextNodes = activeWf.parsed.nodes.map((n) =>
      n.id === activeStepNode.id
        ? { ...n, guard: { ...n.guard, checks: n.guard.checks.filter((c) => c.id !== chkId) } }
        : n,
    )
    await persistWorkflow({ ...activeWf.parsed, nodes: nextNodes }, '已移除检查项')
  }

  const selectedEdge: WorkflowEdgeDef | null =
    activeWf && selectedEdgeIndex !== null ? activeWf.parsed.edges[selectedEdgeIndex] ?? null : null

  const handleUpdateEdge = async (patch: Partial<WorkflowEdgeDef>) => {
    if (!activeWf || selectedEdgeIndex === null) return
    const nextEdges = activeWf.parsed.edges.map((e, i) =>
      i === selectedEdgeIndex ? { ...e, ...patch } : e,
    )
    await persistWorkflow({ ...activeWf.parsed, edges: nextEdges }, '连线设置已自动更新')
  }

  const handleDeleteEdge = async () => {
    if (!activeWf || selectedEdgeIndex === null) return
    const nextEdges = activeWf.parsed.edges.filter((_, i) => i !== selectedEdgeIndex)
    setSelectedEdgeIndex(null)
    setPanelMode('step')
    await persistWorkflow({ ...activeWf.parsed, edges: nextEdges }, '已删除该连线')
  }

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {/* Top Visual Constellation Toolbar */}
      <div
        style={{
          padding: '10px 20px',
          background: 'var(--bg-surface)',
          borderBottom: '1px solid var(--border-subtle)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <GitFork size={15} color="var(--brand)" />
            <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-secondary)' }}>当前流程母图：</span>
            <select
              className="select"
              style={{ width: 225 }}
              value={selectedWfId}
              onChange={(e) => setSelectedWfId(e.target.value)}
            >
              {workflows.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <Database size={15} color="var(--brand)" />
            <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-secondary)' }}>当前项目基线：</span>
            <select
              className="select"
              style={{ width: 215 }}
              value={simBaselineId}
              onChange={(e) => setSimBaselineId(e.target.value)}
            >
              <option value="">(不挂载项目基线)</option>
              {baselines.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
            <button
              className="btn btn-sm"
              onClick={() => setNewBaselineModal(true)}
              title="为其他项目新建一套基线"
            >
              <Plus size={12} /> 新建基线
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button
            className="btn btn-soft btn-sm"
            onClick={() => {
              setPanelMode('baseline')
              setTimeout(() => quickAddInputRef.current?.focus(), 60)
            }}
          >
            <Plus size={13} /> 新增基线约束 / 路径
          </button>
          <button className="btn btn-primary btn-sm" disabled={saving} onClick={handleAddStepNode}>
            <Plus size={13} /> 新增工序节点
          </button>
          <button className="btn btn-sm" onClick={() => rebuildGraph(true)} title="重置为整齐三列布局">
            <LayoutGrid size={13} /> 自动排版
          </button>
          <button
            className="btn btn-sm"
            style={{ color: 'var(--text-muted)' }}
            onClick={() => setYamlDrawerOpen(true)}
            title="底层 YAML 已由系统自动同步，仅供查看"
          >
            <Code2 size={13} /> AI 托管 YAML
          </button>
        </div>
      </div>

      {/* Main Split: Interactive Chinese Graph Canvas + Visual Inspector */}
      <div className="split-workspace">
        <div style={{ flex: 1, height: '100%', position: 'relative' }}>
          <ReactFlow
            nodes={rfNodes}
            edges={rfEdges}
            nodeTypes={NODE_TYPES}
            onNodesChange={onNodesChange}
            onNodeDragStop={handleNodeDragStop}
            onConnect={handleConnect}
            onNodeClick={(_, node) => {
              if (node.type === 'stepCard') {
                setSelectedNodeId(node.id)
                setSelectedEdgeIndex(null)
                if (panelMode !== 'brief') setPanelMode('step')
              } else if (node.type === 'baselineHub' || node.type === 'baselineCard') {
                if (node.type === 'baselineCard' && node.data?.stepNodeId) {
                  setSelectedNodeId(String(node.data.stepNodeId))
                }
                setPanelMode('baseline')
              } else if (node.type === 'satelliteCard' && node.data?.stepNodeId) {
                setSelectedNodeId(String(node.data.stepNodeId))
                setPanelMode('step')
              }
            }}
            onEdgeClick={(_, edge) => {
              if (edge.id.startsWith('wf_edge_')) {
                const idx = Number(edge.id.replace('wf_edge_', ''))
                if (!Number.isNaN(idx)) {
                  setSelectedEdgeIndex(idx)
                  setPanelMode('edge')
                }
              }
            }}
            fitView
            fitViewOptions={{ padding: 0.18 }}
          >
            <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="var(--border-strong)" />
            <Controls />
          </ReactFlow>
        </div>

        {/* Right Zero-YAML Visual Manipulation Panel */}
        <div
          style={{
            width: 465,
            borderLeft: '1px solid var(--border-subtle)',
            background: 'var(--bg-surface)',
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
          }}
        >
          {/* Mode Switcher */}
          <div style={{ padding: '11px 14px', borderBottom: '1px solid var(--border-subtle)' }}>
            <div className="subtabs" style={{ width: '100%', justifyContent: 'space-between' }}>
              <button
                className={`subtab ${panelMode === 'step' || panelMode === 'edge' ? 'active' : ''}`}
                onClick={() => setPanelMode('step')}
              >
                <Settings2 size={13} /> 工序与护栏配置
              </button>
              <button
                className={`subtab ${panelMode === 'baseline' ? 'active' : ''}`}
                onClick={() => setPanelMode('baseline')}
              >
                <Database size={13} /> 项目基线库 ({allBaselineEntries.length})
              </button>
              <button
                className={`subtab ${panelMode === 'brief' ? 'active' : ''}`}
                onClick={() => setPanelMode('brief')}
              >
                <Eye size={13} /> 简报预览
              </button>
            </div>
          </div>

          <div style={{ flex: 1, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 14 }}>
            {/* ==================== MODE 1: VISUAL BASELINE STUDIO ==================== */}
            {panelMode === 'baseline' && (
              <>
                {!activeBl ? (
                  <div className="empty-box">请先在顶部选择一个项目基线，或点击「新建基线」</div>
                ) : (
                  <>
                    {/* Quick Natural Chinese Add Box */}
                    <form
                      onSubmit={handleAddBaselineEntry}
                      style={{
                        padding: 13,
                        borderRadius: 11,
                        background: 'var(--brand-soft)',
                        border: '1px solid var(--brand-border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 9,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span style={{ fontWeight: 700, fontSize: 13, color: 'var(--brand)' }}>
                          + 向「{activeBl.name}」新增条目
                        </span>
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>保存后自动更新 YAML</span>
                      </div>

                      <div className="subtabs" style={{ background: 'var(--bg-surface)' }}>
                        {(['conventions', 'paths', 'modules', 'vars'] as BaselineCategory[]).map((cat) => (
                          <button
                            key={cat}
                            type="button"
                            className={`subtab ${newEntryCat === cat ? 'active' : ''}`}
                            style={{ padding: '4px 9px', fontSize: 12 }}
                            onClick={() => setNewEntryCat(cat)}
                          >
                            {CATEGORY_META[cat].label}
                          </button>
                        ))}
                      </div>

                      <div>
                        <input
                          ref={quickAddInputRef}
                          className="input"
                          placeholder={CATEGORY_META[newEntryCat].placeholderTitle}
                          value={newEntryTitle}
                          onChange={(e) => setNewEntryTitle(e.target.value)}
                        />
                      </div>

                      <div>
                        <textarea
                          className="textarea"
                          rows={2}
                          placeholder={`${CATEGORY_META[newEntryCat].placeholderValue}（若上方已用“名称：内容”一行写完，此处可留空）`}
                          value={newEntryValue}
                          onChange={(e) => setNewEntryValue(e.target.value)}
                        />
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--text-secondary)' }}>
                        {activeStepNode && (
                          <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={bindNewToCurrentStep}
                              onChange={(e) => setBindNewToCurrentStep(e.target.checked)}
                            />
                            同时挂载到当前工序「{activeStepNode.name}」
                          </label>
                        )}
                        {newEntryCat === 'conventions' && activeWf && (
                          <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={bindNewToGlobalWf}
                              onChange={(e) => setBindNewToGlobalWf(e.target.checked)}
                            />
                            同时写入当前母图全局红线（该流程所有工序均强制遵守）
                          </label>
                        )}
                      </div>

                      <button type="submit" className="btn btn-primary" disabled={saving}>
                        <Plus size={14} /> 添加到知识星图
                      </button>
                    </form>

                    {/* Grouped Chinese Baseline Entries */}
                    {(['conventions', 'paths', 'modules', 'vars'] as BaselineCategory[]).map((cat) => {
                      const items = allBaselineEntries.filter((e) => e.category === cat)
                      if (items.length === 0) return null
                      return (
                        <div key={cat} style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                          <div className="field-label" style={{ marginBottom: 0 }}>
                            {CATEGORY_META[cat].label} ({items.length})
                          </div>

                          {items.map((entry) => {
                            const isEditing = editingEntryKey === entry.keyPath
                            const boundInStep = activeStepNode?.baseline_keys.includes(entry.keyPath) ?? false
                            const usedByCount =
                              activeWf?.parsed.nodes.filter((n) => n.baseline_keys.includes(entry.keyPath))
                                .length ?? 0

                            return (
                              <div
                                key={entry.keyPath}
                                className="card"
                                style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}
                              >
                                {isEditing ? (
                                  <>
                                    <input
                                      className="input"
                                      value={editingEntryLabel}
                                      onChange={(e) => setEditingEntryLabel(e.target.value)}
                                      placeholder="中文名称"
                                    />
                                    <textarea
                                      className="textarea"
                                      rows={2}
                                      value={editingEntryVal}
                                      onChange={(e) => setEditingEntryVal(e.target.value)}
                                    />
                                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                                      <button
                                        className="btn btn-sm"
                                        onClick={() => setEditingEntryKey(null)}
                                      >
                                        取消
                                      </button>
                                      <button
                                        className="btn btn-primary btn-sm"
                                        onClick={() => handleSaveEditedBaselineEntry(entry)}
                                      >
                                        <Check size={12} /> 保存
                                      </button>
                                    </div>
                                  </>
                                ) : (
                                  <>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                                      <div style={{ fontWeight: 700, fontSize: 13 }}>
                                        {entry.label}
                                        {usedByCount > 0 && (
                                          <span
                                            className="badge badge-brand"
                                            style={{ marginLeft: 6, fontSize: 10 }}
                                          >
                                            已用于 {usedByCount} 个工序
                                          </span>
                                        )}
                                      </div>

                                      <div style={{ display: 'flex', gap: 5 }}>
                                        {activeStepNode && (
                                          <button
                                            className={`btn btn-sm ${boundInStep ? 'btn-soft' : ''}`}
                                            style={{ padding: '2px 7px', fontSize: 11 }}
                                            onClick={() =>
                                              handleToggleBindBaselineKey(activeStepNode.id, entry.keyPath)
                                            }
                                            title={`挂载或解绑到工序：${activeStepNode.name}`}
                                          >
                                            <Link2 size={11} />
                                            {boundInStep ? '本步已挂载' : '挂载到本步'}
                                          </button>
                                        )}
                                        <button
                                          className="btn btn-sm"
                                          style={{ padding: '2px 6px' }}
                                          onClick={() => {
                                            setEditingEntryKey(entry.keyPath)
                                            setEditingEntryLabel(entry.label)
                                            setEditingEntryVal(entry.value)
                                          }}
                                          title="修改名称与内容"
                                        >
                                          <Pencil size={11} />
                                        </button>
                                        <button
                                          className="btn btn-danger btn-sm"
                                          style={{ padding: '2px 6px' }}
                                          onClick={() => handleDeleteBaselineEntry(entry)}
                                          title="删除此项"
                                        >
                                          <Trash2 size={11} />
                                        </button>
                                      </div>
                                    </div>

                                    <div
                                      style={{
                                        fontSize: 12,
                                        color: 'var(--text-secondary)',
                                        background: 'var(--bg-subtle)',
                                        padding: '5px 8px',
                                        borderRadius: 6,
                                        wordBreak: 'break-all',
                                      }}
                                    >
                                      {entry.value}
                                    </div>
                                  </>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )
                    })}
                  </>
                )}
              </>
            )}

            {/* ==================== MODE 2: VISUAL EDGE EDITOR ==================== */}
            {panelMode === 'edge' && selectedEdge && activeWf && (
              <div className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ fontWeight: 700, fontSize: 14 }}>
                  连线属性配置：
                  {activeWf.parsed.nodes.find((n) => n.id === selectedEdge.from)?.name} →{' '}
                  {activeWf.parsed.nodes.find((n) => n.id === selectedEdge.to)?.name}
                </div>

                <div>
                  <label className="field-label">连线显示说明 (中文标签)</label>
                  <input
                    className="input"
                    value={selectedEdge.label ?? ''}
                    placeholder="例如：排查通过进入下一步 / 证据不足回退重查"
                    onChange={(e) => handleUpdateEdge({ label: e.target.value || undefined })}
                  />
                </div>

                <div>
                  <label className="field-label">分支触发条件标识 (可选，多分支时使用)</label>
                  <input
                    className="input"
                    value={selectedEdge.when ?? ''}
                    placeholder="留空则为默认流转边"
                    onChange={(e) => handleUpdateEdge({ when: e.target.value || undefined, default: !e.target.value })}
                  />
                </div>

                <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={Boolean(selectedEdge.backtrack)}
                    onChange={(e) => handleUpdateEdge(e.target.checked
                      ? { backtrack: true, default: false, when: selectedEdge.when || 'revisit_' + selectedEdge.to }
                      : { backtrack: false })}
                  />
                  设为「回退重试连线」（受防死循环回路次数上限保护）
                </label>

                <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6 }}>
                  <button className="btn btn-sm" onClick={() => setPanelMode('step')}>
                    返回工序编辑
                  </button>
                  <button className="btn btn-danger btn-sm" onClick={handleDeleteEdge}>
                    <Trash2 size={13} /> 删除此连线
                  </button>
                </div>
              </div>
            )}

            {/* ==================== MODE 3: VISUAL STEP & GUARDRAIL STUDIO ==================== */}
            {panelMode === 'step' && activeWf && activeStepNode && (
              <>
                {/* 1. Basic Step Properties */}
                <div className="card" style={{ padding: 13, display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontWeight: 700, fontSize: 13.5 }}>
                      当前选中工序：{activeStepNode.name}
                    </span>
                    <div style={{ display: 'flex', gap: 6 }}>
                      {activeWf.parsed.entry_node !== activeStepNode.id && (
                        <button className="btn btn-sm" onClick={handleSetAsEntryNode}>
                          设为起点
                        </button>
                      )}
                      <button className="btn btn-danger btn-sm" onClick={handleDeleteStepNode}>
                        <Trash2 size={12} /> 删除工序
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="field-label">工序中文名称</label>
                    <input
                      className="input"
                      value={draftName}
                      onChange={(e) => setDraftName(e.target.value)}
                    />
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 95px', gap: 8 }}>
                    <div>
                      <label className="field-label">AI 读写权限</label>
                      <select
                        className="select"
                        value={draftPerm}
                        onChange={(e) => setDraftPerm(e.target.value as 'readonly' | 'mutating')}
                      >
                        <option value="readonly">只读安全分析</option>
                        <option value="mutating">允许改写代码</option>
                      </select>
                    </div>

                    <div>
                      <label className="field-label">过关放行方式</label>
                      <select
                        className="select"
                        value={draftCheckpoint}
                        onChange={(e) => setDraftCheckpoint(e.target.value as 'auto' | 'human')}
                      >
                        <option value="auto">自动校验过关</option>
                        <option value="human">需我人工拍板</option>
                      </select>
                    </div>

                    <div>
                      <label className="field-label">循环上限</label>
                      <input
                        className="input"
                        type="number"
                        placeholder={String(activeWf.parsed.limits.max_node_visits)}
                        value={draftMaxVisits}
                        onChange={(e) => setDraftMaxVisits(e.target.value)}
                      />
                    </div>
                  </div>

                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                      <label className="field-label" style={{ marginBottom: 0 }}>
                        本步行动说明 (告诉 AI 这一步做什么)
                      </label>
                    </div>

                    {allBaselineEntries.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 6 }}>
                        <span style={{ fontSize: 11, color: 'var(--text-muted)', alignSelf: 'center' }}>
                          点按插入基线值：
                        </span>
                        {allBaselineEntries.slice(0, 6).map((ent) => (
                          <button
                            key={ent.keyPath}
                            type="button"
                            className="btn btn-sm"
                            style={{ padding: '1px 6px', fontSize: 11 }}
                            onClick={() => {
                              setDraftAction((prev) => `${prev}{{baseline.${ent.keyPath}}}`)
                              if (!activeStepNode.baseline_keys.includes(ent.keyPath)) {
                                void handleToggleBindBaselineKey(activeStepNode.id, ent.keyPath, true)
                              }
                            }}
                          >
                            + {ent.label}
                          </button>
                        ))}
                      </div>
                    )}

                    <textarea
                      className="textarea"
                      rows={4}
                      value={draftAction}
                      onChange={(e) => setDraftAction(e.target.value)}
                    />
                  </div>

                  <div>
                    <label className="field-label">本步需汇报的产出字段 (逗号分隔)</label>
                    <input
                      className="input"
                      value={draftOutputs}
                      onChange={(e) => setDraftOutputs(e.target.value)}
                    />
                  </div>

                  <button className="btn btn-primary" disabled={saving} onClick={handleSaveStepBasic}>
                    <Save size={14} /> 保存工序修改 (自动同步 YAML)
                  </button>
                </div>

                {/* 2. One-Click Toggle Baseline Mounts for This Step */}
                <div className="card" style={{ padding: 13, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontWeight: 700, fontSize: 13 }}>
                      本步挂载的项目基线项 ({activeStepNode.baseline_keys.length})
                    </span>
                    <button
                      className="btn btn-soft btn-sm"
                      style={{ padding: '2px 8px', fontSize: 11.5 }}
                      onClick={() => {
                        setPanelMode('baseline')
                        setTimeout(() => quickAddInputRef.current?.focus(), 60)
                      }}
                    >
                      <Plus size={11} /> 新增基线项
                    </button>
                  </div>

                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    点选下方中文胶囊即可挂载或取消挂载到本工序：
                  </div>

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {allBaselineEntries.map((ent) => {
                      const active = activeStepNode.baseline_keys.includes(ent.keyPath)
                      return (
                        <button
                          key={ent.keyPath}
                          type="button"
                          className={`btn btn-sm ${active ? 'btn-primary' : ''}`}
                          style={{ borderRadius: 999 }}
                          title={ent.value}
                          onClick={() => handleToggleBindBaselineKey(activeStepNode.id, ent.keyPath)}
                        >
                          {active && <Check size={11} />}
                          {ent.label}
                        </button>
                      )
                    })}
                  </div>
                </div>

                {/* 3. Step & Global Redline Constraints */}
                <div className="card" style={{ padding: 13, display: 'flex', flexDirection: 'column', gap: 9 }}>
                  <div style={{ fontWeight: 700, fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}>
                    <ShieldAlert size={14} color="var(--amber)" /> 约束条件与红线护栏
                  </div>

                  <div className="field-label" style={{ marginBottom: 0 }}>
                    本工序专属约束 ({(activeStepNode.guard.constraints ?? []).length})
                  </div>
                  {(activeStepNode.guard.constraints ?? []).map((c, idx) => (
                    <div
                      key={idx}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                        fontSize: 12,
                        background: 'var(--bg-subtle)',
                        padding: '6px 9px',
                        borderRadius: 7,
                      }}
                    >
                      <span>• {c}</span>
                      <button
                        className="btn btn-danger btn-sm"
                        style={{ padding: '2px 5px' }}
                        onClick={() => handleRemoveStepConstraint(idx)}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ))}
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      className="input"
                      placeholder="例如：提交时需要检查代码设计是否满足高内聚/低耦合/易扩展"
                      value={newStepConstraint}
                      onChange={(e) => setNewStepConstraint(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void handleAddStepConstraint()
                        }
                      }}
                    />
                    <button className="btn btn-soft btn-sm" onClick={handleAddStepConstraint}>
                      添加
                    </button>
                  </div>

                  <div className="field-label" style={{ marginTop: 4, marginBottom: 0 }}>
                    整张母图全局红线 ({activeWf.parsed.global_constraints.length})
                  </div>
                  {activeWf.parsed.global_constraints.map((gc, idx) => (
                    <div
                      key={idx}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                        fontSize: 12,
                        background: 'var(--bg-subtle)',
                        padding: '6px 9px',
                        borderRadius: 7,
                      }}
                    >
                      <span>• {gc}</span>
                      <button
                        className="btn btn-danger btn-sm"
                        style={{ padding: '2px 5px' }}
                        onClick={() => handleRemoveGlobalConstraint(idx)}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ))}
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      className="input"
                      placeholder="新增本流程所有工序通用的全局约束..."
                      value={newGlobalConstraint}
                      onChange={(e) => setNewGlobalConstraint(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void handleAddGlobalConstraint()
                        }
                      }}
                    />
                    <button className="btn btn-sm" onClick={handleAddGlobalConstraint}>
                      添加全局
                    </button>
                  </div>
                </div>

                {/* 4. Visual Vault Document & Tag Picker */}
                <div className="card" style={{ padding: 13, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ fontWeight: 700, fontSize: 13 }}>
                    关联本地知识库文档 ({activeStepNode.knowledge.length})
                  </div>

                  <div style={{ display: 'flex', gap: 6 }}>
                    <select
                      className="select"
                      value={selectedDocToMount}
                      onChange={(e) => setSelectedDocToMount(e.target.value)}
                    >
                      <option value="">从本地知识库点选文档挂载...</option>
                      {vaultDocs.map((doc) => (
                        <option key={doc.doc_id} value={doc.rel_path}>
                          {doc.title} ({doc.rel_path})
                        </option>
                      ))}
                    </select>
                    <button className="btn btn-soft btn-sm" onClick={handleMountDocToStep}>
                      关联文档
                    </button>
                  </div>

                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      className="input"
                      placeholder="或按标签关联，例如：文档评审"
                      value={newTagToMount}
                      onChange={(e) => setNewTagToMount(e.target.value)}
                    />
                    <button className="btn btn-sm" onClick={handleMountTagToStep}>
                      关联标签
                    </button>
                  </div>
                </div>

                {/* 5. Visual Objective Gate Checks */}
                <div className="card" style={{ padding: 13, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ fontWeight: 700, fontSize: 13 }}>
                    客观过关检查项 ({activeStepNode.guard.checks.length})
                  </div>
                  {activeStepNode.guard.checks.map((chk) => (
                    <div
                      key={chk.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        background: 'var(--bg-subtle)',
                        padding: '6px 9px',
                        borderRadius: 7,
                        fontSize: 12,
                      }}
                    >
                      <span>
                        <strong>
                          {chk.kind === 'file_exists'
                            ? '文件必存在'
                            : chk.kind === 'command_exit_zero'
                              ? '命令执行成功'
                              : chk.kind === 'markdown_headings'
                                ? 'Markdown 含标题'
                                : 'JSON 含非空字段'}
                        </strong>
                        ：{chk.path || chk.command}
                      </span>
                      <button
                        className="btn btn-danger btn-sm"
                        style={{ padding: '2px 5px' }}
                        onClick={() => handleRemoveCheckFromStep(chk.id)}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ))}
                  <div style={{ display: 'grid', gridTemplateColumns: '135px 1fr auto', gap: 6 }}>
                    <select
                      className="select"
                      value={newCheckKind}
                      onChange={(e) => setNewCheckKind(e.target.value as ArtifactCheckKind)}
                    >
                      <option value="file_exists">文件必存在</option>
                      <option value="command_exit_zero">命令执行成功</option>
                      <option value="markdown_headings">MD 必含标题</option>
                      <option value="json_fields">JSON 非空字段</option>
                    </select>
                    <input
                      className="input"
                      placeholder={
                        newCheckKind === 'command_exit_zero' ? '例如：npm test' : '目标文件路径...'
                      }
                      value={newCheckTarget}
                      onChange={(e) => setNewCheckTarget(e.target.value)}
                    />
                    <button className="btn btn-sm" onClick={handleAddCheckToStep}>
                      添加
                    </button>
                  </div>
                </div>
              </>
            )}

            {/* ==================== MODE 4: LIVE SYNTHESIZED BRIEF PREVIEW ==================== */}
            {panelMode === 'brief' && (
              <>
                <div
                  style={{
                    padding: '10px 12px',
                    borderRadius: 9,
                    background: 'var(--brand-soft)',
                    border: '1px solid var(--brand-border)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                  }}
                >
                  <div>
                    <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--brand)' }}>
                      AI 宿主实际收到的单步中文简报
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                      当前工序：{activeStepNode?.name}
                    </div>
                  </div>
                  <span className="badge badge-brand mono">
                    约 {briefPreview?.estimated_tokens ?? 0} Tokens
                  </span>
                </div>

                {briefPreview && briefPreview.matched_kb_items.length > 0 && (
                  <div>
                    <div className="field-label">
                      按需挂载的知识库章节摘要 ({briefPreview.matched_kb_items.length})
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                      {briefPreview.matched_kb_items.map((item) => (
                        <span
                          key={item.chunk_id}
                          className="badge badge-neutral"
                          title={item.trigger_text}
                        >
                          <Sparkles size={10} color="var(--brand)" /> {item.heading}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                <div className="markdown-preview" style={{ flex: 1 }}>
                  {briefPreview?.markdown ?? '正在生成简报预览...'}
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Create New Baseline Modal */}
      {newBaselineModal && (
        <div className="modal-backdrop" onClick={() => setNewBaselineModal(false)}>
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
              <div style={{ fontWeight: 700, fontSize: 15 }}>新建项目基线</div>
              <button className="btn btn-icon btn-sm" onClick={() => setNewBaselineModal(false)}>
                <X size={15} />
              </button>
            </div>
            <form
              onSubmit={handleCreateNewBaseline}
              style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 12 }}
            >
              <div>
                <label className="field-label">项目中文名称</label>
                <input
                  className="input"
                  placeholder="例如：文档站点 / 示例服务"
                  value={nbName}
                  onChange={(e) => setNbName(e.target.value)}
                  required
                />
              </div>
              <div>
                <label className="field-label">项目简介 (可选)</label>
                <input
                  className="input"
                  placeholder="简要说明该项目包含的仓库或业务范围"
                  value={nbDesc}
                  onChange={(e) => setNbDesc(e.target.value)}
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="btn" onClick={() => setNewBaselineModal(false)}>
                  取消
                </button>
                <button type="submit" className="btn btn-primary" disabled={saving}>
                  创建并进入编辑
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Optional Read-only / Managed YAML Inspection Drawer */}
      {yamlDrawerOpen && (
        <div className="modal-backdrop" onClick={() => setYamlDrawerOpen(false)}>
          <div
            className="modal-card"
            style={{ width: 'min(780px, 94vw)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{
                padding: '14px 18px',
                borderBottom: '1px solid var(--border-subtle)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <div>
                <div style={{ fontWeight: 700, fontSize: 15 }}>
                  底层 YAML 预览（由星图自动维护，无需手写）
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  你在知识星图上的每一次点击、连线和新增约束，均已实时自动转换为下方标准 YAML 供 AI 读取。
                </div>
              </div>
              <button className="btn btn-icon btn-sm" onClick={() => setYamlDrawerOpen(false)}>
                <X size={15} />
              </button>
            </div>
            <div
              style={{
                padding: 16,
                display: 'grid',
                gridTemplateColumns: '1fr 1fr',
                gap: 12,
                overflowY: 'auto',
                maxHeight: '72vh',
              }}
            >
              <div>
                <div className="field-label">流程母图 ({activeWf?.id}.yaml)</div>
                <pre className="markdown-preview" style={{ maxHeight: 460, overflow: 'auto', margin: 0 }}>
                  {activeWf?.raw_yaml}
                </pre>
              </div>
              <div>
                <div className="field-label">项目基线 ({activeBl?.id ?? '未选择'}.yaml)</div>
                <pre className="markdown-preview" style={{ maxHeight: 460, overflow: 'auto', margin: 0 }}>
                  {activeBl?.raw_yaml ?? '(未选择基线)'}
                </pre>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
