import { MemoryReview } from './MemoryReview'
import { requestJson } from '../api'
import {
  Archive,
  BookOpen,
  FileText,
  FolderSync,
  GitCommit,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  ShieldBan,
  Trash2,
} from 'lucide-react'
import React, { useCallback, useEffect, useState } from 'react'
import type {
  AssetLogRecord,
  AssetSessionRecord,
  GitCommitSummary,
  KbChunkRecord,
  KbDocumentRecord,
  RejectionItem,
  RejectionScope,
  VaultConfig,
} from '../../shared/types'
import { api, formatRelativeTime } from '../api'

interface VaultAssetsViewProps {
  rejections: RejectionItem[]
  onRefreshAll: () => void
  notify: (msg: string, isError?: boolean) => void
}

export const VaultAssetsView: React.FC<VaultAssetsViewProps> = ({
  rejections,
  onRefreshAll,
  notify,
}) => {
  const [subTab, setSubTab] = useState<'vault' | 'rejections' | 'logs' | 'git_sessions' | 'memory'>('vault')

  // Vault Docs & Search state
  const [vaults, setVaults] = useState<VaultConfig[]>([])
  const [docs, setDocs] = useState<KbDocumentRecord[]>([])
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null)
  const [docChunks, setDocChunks] = useState<KbChunkRecord[]>([])
  const [searchQuery, setSearchQuery] = useState('')
  const [searchHits, setSearchHits] = useState<KbChunkRecord[] | null>(null)
  const [activeChunk, setActiveChunk] = useState<KbChunkRecord | null>(null)
  const [reindexing, setReindexing] = useState(false)

  // New Rejection state
  const [newRejOpen, setNewRejOpen] = useState(false)
  const [newRejScope, setNewRejScope] = useState<RejectionScope>('global')
  const [newRejTitle, setNewRejTitle] = useState('')
  const [newRejReason, setNewRejReason] = useState('')

  // Assets state
  const [logQuery, setLogQuery] = useState('')
  const [logs, setLogs] = useState<AssetLogRecord[]>([])
  const [sessions, setSessions] = useState<AssetSessionRecord[]>([])
  const [gitSince, setGitSince] = useState('')
  const [gitUntil, setGitUntil] = useState('')
  const [gitPath, setGitPath] = useState('')
  const [gitKeyword, setGitKeyword] = useState('')
  const [gitCommits, setGitCommits] = useState<GitCommitSummary[]>([])
  const [gitRepoPath, setGitRepoPath] = useState<string | null>(null)
  const [scanningAssets, setScanningAssets] = useState(false)

  const loadVaultDocs = useCallback(async () => {
    try {
      const res = await api.listVaultDocuments()
      setVaults(res.vaults)
      setDocs(res.documents)
      if (!selectedDocId && res.documents.length > 0) {
        setSelectedDocId(res.documents[0].doc_id)
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }, [selectedDocId, notify])

  useEffect(() => {
    void loadVaultDocs()
  }, [loadVaultDocs])

  useEffect(() => {
    if (!selectedDocId) return
    api
      .listDocumentChunks(selectedDocId)
      .then((res) => {
        setDocChunks(res.chunks)
        if (res.chunks.length > 0) setActiveChunk(res.chunks[0])
      })
      .catch(() => {})
  }, [selectedDocId])

  useEffect(() => {
    if (subTab === 'logs') {
      void api.listAssetLogs(logQuery || undefined).then((r) => setLogs(r.items))
    } else if (subTab === 'git_sessions') {
      void api.listAssetSessions().then((r) => setSessions(r.items))
      void api.queryGitAssets({}).then((r) => {
        setGitRepoPath(r.repo_path)
        setGitCommits(r.commits)
      })
    }
  }, [subTab, logQuery])

  const handleSearchVault = async (e?: React.FormEvent) => {
    e?.preventDefault()
    if (!searchQuery.trim()) {
      setSearchHits(null)
      return
    }
    try {
      const res = await api.searchVault(searchQuery.trim())
      setSearchHits(res.hits)
      if (res.hits.length > 0) {
        const full = await api.readChunk(res.hits[0].short_id)
        setActiveChunk(full.chunk)
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleOpenChunk = async (shortOrChunkId: string) => {
    try {
      const res = await api.readChunk(shortOrChunkId)
      setActiveChunk(res.chunk)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleReindexVault = async () => {
    setReindexing(true)
    try {
      const res = await api.reindexVaults()
      const totalDocs = res.summaries.reduce((a, b) => a + b.indexedDocs, 0)
      const totalChunks = res.summaries.reduce((a, b) => a + b.totalChunks, 0)
      notify(`全量重扫完成：共索引 ${totalDocs} 篇文档，切分 ${totalChunks} 个章节切片`)
      await loadVaultDocs()
      onRefreshAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    } finally {
      setReindexing(false)
    }
  }

  const handleToggleRejection = async (item: RejectionItem) => {
    try {
      const updated = rejections.map((r) => (r.id === item.id ? { ...r, active: !r.active } : r))
      await api.saveRejections(updated)
      notify(item.active ? '已暂时停用该拒绝红线' : '已重新启用该拒绝红线')
      onRefreshAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleDeleteRejection = async (item: RejectionItem) => {
    try {
      const updated = rejections.filter((r) => r.id !== item.id)
      await api.saveRejections(updated)
      notify('已移除该拒绝红线')
      onRefreshAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleCreateRejection = async () => {
    if (!newRejTitle.trim() || !newRejReason.trim()) {
      notify('请填写红线标题与具体禁令原因', true)
      return
    }
    try {
      await api.addRejection({
        scope: newRejScope,
        title: newRejTitle.trim(),
        reason: newRejReason.trim(),
      })
      setNewRejTitle('')
      setNewRejReason('')
      setNewRejOpen(false)
      notify('已新增已排除的做法并同步至 rejections.yaml')
      onRefreshAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleRescanAssets = async () => {
    setScanningAssets(true)
    try {
      const res = await api.scanAssets()
      notify(`资产扫描完成：日志包 ${res.logs_indexed} 份，AI 会话归档 ${res.sessions_indexed} 条`)
      const l = await api.listAssetLogs(logQuery || undefined)
      setLogs(l.items)
      const s = await api.listAssetSessions()
      setSessions(s.items)
      onRefreshAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    } finally {
      setScanningAssets(false)
    }
  }

  const handleQueryGit = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      const res = await api.queryGitAssets({
        since: gitSince || undefined,
        until: gitUntil || undefined,
        path: gitPath || undefined,
        q: gitKeyword || undefined,
      })
      setGitRepoPath(res.repo_path)
      setGitCommits(res.commits)
      if (res.error) notify(res.error, true)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  return (
    <div className="view-scroll">
      {/* Sub-navigation Bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: 16,
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div className="subtabs">
          <button
            className={`subtab ${subTab === 'vault' ? 'active' : ''}`}
            onClick={() => setSubTab('vault')}
          >
            <BookOpen size={14} /> 文档与搜索 ({docs.length})
          </button>
          <button className={subTab === 'memory' ? 'subtab active' : 'subtab'} onClick={() => setSubTab('memory')}>
            <FileText size={14} /> 来源与复核
          </button>
          <button
            className={`subtab ${subTab === 'rejections' ? 'active' : ''}`}
            onClick={() => setSubTab('rejections')}
          >
            <ShieldBan size={14} /> 已排除的做法 ({rejections.length})
          </button>
          <button
            className={`subtab ${subTab === 'logs' ? 'active' : ''}`}
            onClick={() => setSubTab('logs')}
          >
            <Archive size={14} /> 日志索引 ({logs.length})
          </button>
          <button
            className={`subtab ${subTab === 'git_sessions' ? 'active' : ''}`}
            onClick={() => setSubTab('git_sessions')}
          >
            <GitCommit size={14} /> Git 与会话
          </button>
        </div>

        <div style={{ display: 'flex', gap: 8 }}>
          {subTab === 'vault' && (
            <button className="btn btn-soft btn-sm" disabled={reindexing} onClick={handleReindexVault}>
              <FolderSync size={13} /> {reindexing ? '重扫中...' : '全量重扫本地 Vault'}
            </button>
          )}
          {subTab === 'rejections' && (
            <button className="btn btn-primary btn-sm" onClick={() => setNewRejOpen(true)}>
              <Plus size={13} /> 新增避坑红线
            </button>
          )}
          {(subTab === 'logs' || subTab === 'git_sessions') && <button className="btn btn-sm" onClick={async () => {
            try {
              await requestJson('/api/assets/cache', { method: 'DELETE' })
              setLogs([]); setSessions([])
              notify('已清除本次日志与会话索引。重扫或重启将按授权目录重建。')
            } catch (e) { notify(String(e), true) }
          }}>清除临时索引</button>}
          {(subTab === 'logs' || subTab === 'git_sessions') && (
            <button className="btn btn-soft btn-sm" disabled={scanningAssets} onClick={handleRescanAssets}>
              <RefreshCw size={13} /> {scanningAssets ? '扫描中...' : '重新扫描本地资产'}
            </button>
          )}
        </div>
      </div>

      {subTab === 'memory' && <MemoryReview notify={notify} />}

      {/* Tab 1: Vault Markdown Index & CJK Bigram FTS5 Two-Tier Search */}
      {subTab === 'vault' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* Vault Path Info + Search Bar */}
          <div
            className="card"
            style={{
              padding: '12px 16px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 16,
              flexWrap: 'wrap',
            }}
          >
            <div>
              <div style={{ fontWeight: 600, fontSize: 13 }}>
                物理唯一事实源 (SSOT)：
                <span className="mono" style={{ color: 'var(--brand)', marginLeft: 6 }}>
                  {vaults[0]?.root_path ?? '~/.aether/vault'}
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                白名单目录：{(vaults[0]?.include_dirs ?? []).join('、')} · 支持中文双字 Bigram FTS5 全文召回
              </div>
            </div>

            <form onSubmit={handleSearchVault} style={{ display: 'flex', gap: 8, minWidth: 360 }}>
              <input
                className="input"
                placeholder="输入中文/英文关键词测试两级按需检索（如：缓存、同步、架构）..."
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value)
                  if (!e.target.value.trim()) setSearchHits(null)
                }}
              />
              <button type="submit" className="btn btn-primary">
                <Search size={14} /> 检索切片
              </button>
            </form>
          </div>

          {/* Three-Column Explorer: Docs -> H2 Chunks / Hits -> Single Section Reader */}
          <div
            className="card"
            style={{
              display: 'grid',
              gridTemplateColumns: '290px 330px minmax(0, 1fr)',
              minHeight: 'calc(100vh - 265px)',
              overflow: 'hidden',
            }}
          >
            {/* Col 1: Local Markdown Documents */}
            <div style={{ borderRight: '1px solid var(--border-subtle)', overflowY: 'auto', padding: 10 }}>
              <div className="field-label" style={{ padding: '4px 6px' }}>
                已索引 Markdown 文档 ({docs.length})
              </div>
              {docs.map((d) => {
                const active = !searchHits && d.doc_id === selectedDocId
                return (
                  <div
                    key={d.doc_id}
                    onClick={() => {
                      setSearchHits(null)
                      setSelectedDocId(d.doc_id)
                    }}
                    style={{
                      padding: '8px 10px',
                      borderRadius: 8,
                      cursor: 'pointer',
                      marginBottom: 4,
                      background: active ? 'var(--brand-soft)' : 'transparent',
                      border: `1px solid ${active ? 'var(--brand-border)' : 'transparent'}`,
                    }}
                  >
                    <div style={{ fontWeight: 600, fontSize: 12.8, display: 'flex', alignItems: 'center', gap: 6 }}>
                      <FileText size={13} color="var(--brand)" />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {d.title}
                      </span>
                    </div>
                    <div
                      className="mono"
                      style={{
                        fontSize: 10.8,
                        color: 'var(--text-muted)',
                        marginTop: 2,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {d.rel_path}
                    </div>
                  </div>
                )
              })}
            </div>

            {/* Col 2: Level-1 Summary Chunks (Either Search Hits or Selected Doc Sections) */}
            <div
              style={{
                borderRight: '1px solid var(--border-subtle)',
                background: 'var(--bg-subtle)',
                overflowY: 'auto',
                padding: 10,
              }}
            >
              <div className="field-label" style={{ padding: '4px 6px', display: 'flex', justifyContent: 'space-between' }}>
                <span>
                  {searchHits
                    ? `FTS5 检索命中摘要 (${searchHits.length})`
                    : `章节级 H2 切片 (${docChunks.length})`}
                </span>
                {searchHits && (
                  <button
                    className="btn btn-sm"
                    style={{ padding: '1px 6px', fontSize: 11 }}
                    onClick={() => setSearchHits(null)}
                  >
                    返回目录
                  </button>
                )}
              </div>

              {(searchHits ?? docChunks).map((ch) => {
                const selected = activeChunk?.chunk_id === ch.chunk_id
                return (
                  <div
                    key={ch.chunk_id}
                    onClick={() => handleOpenChunk(ch.short_id)}
                    style={{
                      padding: '9px 11px',
                      borderRadius: 9,
                      cursor: 'pointer',
                      marginBottom: 7,
                      background: selected ? 'var(--bg-surface)' : 'transparent',
                      border: `1px solid ${selected ? 'var(--brand)' : 'var(--border-subtle)'}`,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 3 }}>
                      <span className="badge badge-brand mono">{ch.short_id}</span>
                      <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-faint)' }}>
                        L{ch.start_line}-L{ch.end_line}
                      </span>
                    </div>
                    <div style={{ fontWeight: 600, fontSize: 12.8 }}>{ch.heading}</div>
                    {ch.trigger_text && (
                      <div
                        style={{
                          fontSize: 11.5,
                          color: 'var(--text-secondary)',
                          marginTop: 4,
                          display: '-webkit-box',
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: 'vertical',
                          overflow: 'hidden',
                        }}
                      >
                        触发特征：{ch.trigger_text}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>

            {/* Col 3: Level-2 On-Demand Single Section Full Content */}
            <div style={{ padding: 18, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 12 }}>
              {activeChunk ? (
                <>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <h3 style={{ margin: 0, fontSize: 15.5 }}>{activeChunk.heading}</h3>
                        <span className="badge badge-brand mono">{activeChunk.short_id}</span>
                      </div>
                      <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 4 }}>
                        {activeChunk.rel_path} · 行号 L{activeChunk.start_line}–L{activeChunk.end_line}
                      </div>
                    </div>
                  </div>
                  <div className="markdown-preview" style={{ flex: 1 }}>
                    {activeChunk.content}
                  </div>
                </>
              ) : (
                <div className="empty-box" style={{ margin: 'auto' }}>
                  点击中间列的任意章节切片，按需读取第 2 级完整 Markdown 原文（对应 MCP <code className="mono">aether_kb_read</code>）
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Tab 2: Rejections Memory Guardrails */}
      {subTab === 'rejections' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {newRejOpen && (
            <div className="card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ fontWeight: 700 }}>手动录入避坑红线（持久化至 ~/.aether/rejections.yaml）</div>
              <div style={{ display: 'grid', gridTemplateColumns: '180px 1fr', gap: 10 }}>
                <select
                  className="select"
                  value={newRejScope}
                  onChange={(e) => setNewRejScope(e.target.value as RejectionScope)}
                >
                  <option value="global">全局红线 (global)</option>
                  <option value="baseline">项目基线级 (baseline)</option>
                  <option value="workflow_node">母图节点级 (workflow_node)</option>
                </select>
                <input
                  className="input"
                  placeholder="简短禁令标题（如：禁止直接修改自动生成的 Protobuf 桩文件）"
                  value={newRejTitle}
                  onChange={(e) => setNewRejTitle(e.target.value)}
                />
              </div>
              <textarea
                className="textarea"
                rows={2}
                placeholder="具体原因与正确做法说明..."
                value={newRejReason}
                onChange={(e) => setNewRejReason(e.target.value)}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button className="btn btn-sm" onClick={() => setNewRejOpen(false)}>
                  取消
                </button>
                <button className="btn btn-primary btn-sm" onClick={handleCreateRejection}>
                  保存护栏
                </button>
              </div>
            </div>
          )}

          {rejections.length === 0 ? (
            <div className="card empty-box">
              当前暂无拒绝红线。当你在 Staging 打回不准确的 AI 经验提案时，系统会自动在此生成负向反馈记忆。
            </div>
          ) : (
            rejections.map((r) => (
              <div
                key={r.id}
                className="card"
                style={{
                  padding: '13px 16px',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  opacity: r.active ? 1 : 0.55,
                }}
              >
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                    <span className={`badge ${r.active ? 'badge-rose' : 'badge-neutral'}`}>
                      {r.scope}
                    </span>
                    <span style={{ fontWeight: 700, fontSize: 13.5 }}>{r.title}</span>
                    {r.workflow_id && (
                      <span className="badge badge-violet mono">
                        {r.workflow_id}/{r.node_id ?? '*'}
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>{r.reason}</div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button className="btn btn-sm" onClick={() => handleToggleRejection(r)}>
                    {r.active ? '暂停' : '启用'}
                  </button>
                  <button className="btn btn-danger btn-sm" onClick={() => handleDeleteRejection(r)}>
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Tab 3: Local Log Archives */}
      {subTab === 'logs' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="card" style={{ padding: 12, display: 'flex', gap: 10 }}>
            <input
              className="input"
              placeholder="按日志目录名、App 版本、SDK 版本或摘要检索..."
              value={logQuery}
              onChange={(e) => setLogQuery(e.target.value)}
            />
          </div>

          {logs.length === 0 ? (
            <div className="card empty-box">未检索到本地日志包记录（可在项目基线 assets.log_archives 配置日志目录）</div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))', gap: 12 }}>
              {logs.map((lg) => (
                <div key={lg.id} className="card" style={{ padding: 14 }}>
                  <div style={{ fontWeight: 700, marginBottom: 6 }}>{lg.dir_name}</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginBottom: 8 }}>
                    {lg.app_version && <span className="badge badge-brand">App {lg.app_version}</span>}
                    {lg.sdk_version && <span className="badge badge-violet">SDK {lg.sdk_version}</span>}
                    {lg.has_summary && <span className="badge badge-emerald">summary.json</span>}
                    {lg.has_clusters && <span className="badge badge-emerald">clusters.json</span>}
                    {lg.has_report && <span className="badge badge-amber">report.md</span>}
                  </div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 6 }}>
                    {lg.abs_path}
                  </div>
                  {lg.summary_excerpt && (
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{lg.summary_excerpt}</div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 4: Git Build Window & AI Host Session Archives */}
      {subTab === 'git_sessions' && (
        <div style={{ display: 'grid', gridTemplateColumns: '1.1fr 0.9fr', gap: 16 }}>
          <div className="card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontWeight: 700, display: 'flex', justifyContent: 'space-between' }}>
              <span>Git 构建时间窗提交检索</span>
              {gitRepoPath && (
                <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {gitRepoPath}
                </span>
              )}
            </div>
            <form onSubmit={handleQueryGit} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr auto', gap: 8 }}>
              <input
                className="input"
                placeholder="since (如 7 days ago)"
                value={gitSince}
                onChange={(e) => setGitSince(e.target.value)}
              />
              <input
                className="input"
                placeholder="until (可选)"
                value={gitUntil}
                onChange={(e) => setGitUntil(e.target.value)}
              />
              <input
                className="input mono"
                placeholder="子目录 path"
                value={gitPath}
                onChange={(e) => setGitPath(e.target.value)}
              />
              <input
                className="input"
                placeholder="Commit 关键词"
                value={gitKeyword}
                onChange={(e) => setGitKeyword(e.target.value)}
              />
              <button type="submit" className="btn btn-primary">
                查询
              </button>
            </form>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 460, overflowY: 'auto' }}>
              {gitCommits.length === 0 ? (
                <div className="empty-box">暂无匹配的 Git 提交记录</div>
              ) : (
                gitCommits.map((c) => (
                  <div
                    key={c.sha}
                    style={{
                      padding: '9px 11px',
                      borderRadius: 8,
                      background: 'var(--bg-subtle)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <span style={{ fontWeight: 600 }}>{c.subject}</span>
                      <span className="badge badge-brand mono">{c.short_sha}</span>
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 3 }}>
                      {c.author} · {formatRelativeTime(c.date)} · 涉及 {c.files.length} 个文件
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 7 }}>
              <MessageSquare size={15} color="var(--brand)" />
              本机跨宿主会话归档 ({sessions.length})
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 515, overflowY: 'auto' }}>
              {sessions.length === 0 ? (
                <div className="empty-box">默认不扫描会话。仅索引本地 config.yaml 中 session_archives 指定的目录。</div>
              ) : (
                sessions.map((s) => (
                  <div
                    key={s.id}
                    style={{
                      padding: '9px 11px',
                      borderRadius: 8,
                      background: 'var(--bg-subtle)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 3 }}>
                      <span className="badge badge-violet">{s.host_type}</span>
                      <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>
                        {formatRelativeTime(s.mtime_ms)}
                      </span>
                    </div>
                    <div style={{ fontWeight: 600, fontSize: 12.5 }}>{s.title}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 3 }}>
                      {s.excerpt}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
