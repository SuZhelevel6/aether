import React, { useCallback, useEffect, useState } from 'react'
import { FileCheck2, Pause, RefreshCw } from 'lucide-react'
import { requestJson, formatRelativeTime } from '../api'

type Memory = {
  doc_id: string
  title: string
  path: string
  vault_id: string
  state: 'paused' | 'stale' | 'current'
  verified_at: string | null
  expires_at: number | null
  baseline_id: string | null
  sources: { id: string; title: string; evidence_summary: string; task_id?: string }[]
}

export function MemoryReview({ notify }: { notify: (message: string, error?: boolean) => void }) {
  const [items, setItems] = useState<Memory[]>([])
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([])
  const [review, setReview] = useState<Memory & { request_id: string; content: string }>()
  const [days, setDays] = useState(90)
  const [project, setProject] = useState('')
  const load = useCallback(async () => {
    try {
      const data = await requestJson<{ items: Memory[]; projects: typeof projects }>('/api/memory')
      setItems(data.items)
      setProjects(data.projects)
    } catch (e) { notify(String(e), true) }
  }, [notify])
  useEffect(() => { void load() }, [load])
  async function inspect(item: Memory) {
    try {
      const data = await requestJson<NonNullable<typeof review>>('/api/memory/review',
        { method: 'POST', body: JSON.stringify({ doc_id: item.doc_id }) })
      setReview(data)
      setProject(data.baseline_id || '')
    } catch (e) { notify(String(e), true) }
  }
  async function confirm(paused: boolean) {
    if (!review) return
    try {
      await requestJson('/api/memory', { method: 'PUT', body: JSON.stringify({
        doc_id: review.doc_id, request_id: review.request_id, paused, days, baseline_id: project || null,
      }) })
      setReview(undefined)
      notify(paused ? '已暂停整篇文档的 AI 引用，原文未修改。' : '已确认当前版本和生效范围。')
      await load()
    } catch (e) { notify(String(e), true) }
  }
  return <div className="source-review">
    <div className="handoff-row">
      <h2>经验来源与有效期</h2>
      <button className="btn" onClick={load}><RefreshCw size={14}/>刷新状态</button>
    </div>
    <p>以整篇文档为单位授权。审批后的原文变化或到期时，暂停交给 AI，等你复核。暂停引用不会删除原文或历史记录。</p>
    {!items.length && <div className="card empty-box">知识库暂无文档。可以先在已授权的目录中添加 Markdown 笔记。</div>}
    {items.map(item => <section className="card source-item" key={item.doc_id}>
      <div>
        <b>{item.title || item.path}</b>
        <div className="quiet">{item.vault_id} / {item.path} · {item.baseline_id || '全部项目'} · {item.sources.length} 条来源</div>
        <div className="quiet">{item.verified_at ? '最近确认 ' + formatRelativeTime(item.verified_at) : '手动笔记'}
          {item.expires_at && ' · 有效至 ' + new Date(item.expires_at).toLocaleDateString()}</div>
      </div>
      <span className={'badge ' + (item.state === 'current' ? 'badge-emerald' : 'badge-amber')}>
        {{ current: '可用', stale: '需复核', paused: '已暂停' }[item.state]}
      </span>
      <button className="btn btn-sm" onClick={() => inspect(item)}>审阅原文</button>
    </section>)}
    {review && <div className="modal-backdrop"><section className="modal-card guide-card" role="dialog" aria-label="复核原文">
      <h2>{review.title || review.path}</h2>
      {review.sources.map(s => <p key={s.id}>{s.title} · {s.evidence_summary} {s.task_id || ''}</p>)}
      <pre className="markdown-preview">{review.content}</pre>
      <div className="handoff-row">
        <label>适用项目 <select className="select" value={project} onChange={e => setProject(e.target.value)}>
          <option value="">全部项目</option>
          {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select></label>
        <label>有效天数（0 表示不设期限）<input type="number" min={0} max={3650} className="input"
          value={days} onChange={e => setDays(Number(e.target.value))}/></label>
      </div>
      <div className="handoff-row">
        <button className="btn" onClick={() => setReview(undefined)}>取消</button>
        <button className="btn btn-danger" onClick={() => confirm(true)}><Pause size={14}/>暂停引用</button>
        <button className="btn btn-primary" onClick={() => confirm(false)}><FileCheck2 size={14}/>确认此版本</button>
      </div>
    </section></div>}
  </div>
}
