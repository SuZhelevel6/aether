import React, { useEffect, useState } from 'react'
import { ArrowRight, Check, Clipboard, FileCheck2, GitBranch, Layers, Play, Trash2, X } from 'lucide-react'
import { formatRelativeTime, requestJson, type TaskDetailDto } from '../api'
import type { TaskRecord } from '../../shared/types'

interface Demo {
  id: string
  step: number
  status: string
  request_id?: string
  instruction?: string
  preview?: string
}

const steps = [
  ['清单没有列出文件', '发现 manifest.json 的 files 为空，检查未通过。这里没有产生已验收的结果。', '修复示例并重试'],
  ['已经核对 A 章', '清单检查通过。会话 A 记录了待办，接下来关闭演示数据库，再用新连接恢复同一任务。', '切换会话并接手'],
  ['从 B 章继续', '新连接已取回上一步的笔记。模拟核对 B 章后，报告交由你审阅。', '复核 B 章并生成报告'],
  ['需要你确认报告', '两章均已核对。清单由系统验证，章节由模拟会话报告。确认后只结束任务，不会写笔记。', '接受这份报告'],
  ['报告已接受，要保存经验吗？', '以下内容只会写入临时示例库。也可以直接清除演示，不保留任何内容。', '写入示例库'],
  ['你已完成一次交接', '临时笔记已经写入。下一次，可以记录自己的任务，再把交接摘要复制给新会话。', '结束并清理'],
]

interface Props {
  notify: (text: string, error?: boolean) => void
}

export function ReviewDemo({ notify, close }: Props & { close: () => void }) {
  const [state, setState] = useState<Demo>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    const key = 'aether-demo'
    const saved = sessionStorage.getItem(key)
    let active = true
    // Delay until after the StrictMode trial mount.
    const timer = setTimeout(async () => {
      try {
        const next = await requestJson<Demo>('/api/demo' + (saved ? '/' + saved : ''), saved ? {} : { method: 'POST' })
        sessionStorage.setItem(key, next.id)
        if (active) setState(next)
      } catch (e) { sessionStorage.removeItem(key); setError(String(e)) }
      finally { if (active) setBusy(false) }
    }, 0)
    return () => { active = false; clearTimeout(timer) }
  }, [])

  async function proceed(clear = false) {
    if (!state) return close()
    setBusy(true)
    try {
      if (clear || state.step === 5) {
        await requestJson('/api/demo/' + state.id, { method: 'DELETE' })
        sessionStorage.removeItem('aether-demo')
        close()
        notify('示例已清理，个人任务未改变。')
      } else {
        setState(await requestJson<Demo>('/api/demo/' + state.id, { method: 'POST',
          body: JSON.stringify({ step: state.step, request_id: state.request_id }) }))
      }
    } catch (e) { setError(String(e)) }
    finally { setBusy(false) }
  }

  const step = state?.step ?? 0
  return <div className="modal-backdrop">
    <section className="modal-card guide-card" role="dialog" aria-modal="true" aria-label="文档评审演示">
      <div className="handoff-row"><span className="handoff-label">模拟交接　{step + 1} / 6</span>
        <button className="btn btn-icon" disabled={busy} aria-label="稍后继续演示" onClick={close}><X size={16}/></button></div>
      <div className="guide-progress">{steps.map(([label], i) => <i key={label} className={step >= i ? 'filled' : ''}/>)}</div>
      <h2>{steps[step][0]}</h2>
      <p>{steps[step][1]}</p>
      {state?.instruction && <pre className="markdown-preview">{state.instruction}</pre>}
      {state?.preview && <pre className="markdown-preview">{state.preview}</pre>}
      {error && <p role="alert">{error}</p>}
      <p className="quiet">此演示不调用模型，使用独立的临时文件。退出后可继续，30 分钟后或服务关闭时清理。</p>
      <div className="handoff-row">
        <button className="btn" disabled={busy} onClick={() => proceed(true)}><Trash2 size={14}/>清除演示</button>
        <button className="btn btn-primary" disabled={busy || !state || Boolean(error)} onClick={() => proceed()}>{steps[step][2]}<ArrowRight size={14}/></button>
      </div>
    </section>
  </div>
}

export function NextUp({ tasks, open, create, demo }: {
  tasks: TaskRecord[]; open: (id: string) => void; create: () => void; demo: () => void
}) {
  const active = tasks.filter(t => t.status !== 'completed' && t.status !== 'cancelled')
  const first = active.find(t => t.status === 'needs_you') ?? active.find(t => t.status !== 'blocked') ?? active[0]
  const title = first ? first.title : tasks.length ? '这一轮任务已结束' : '从一次交接开始'
  const waiting = first?.status === 'needs_you'
  const demoActive = Boolean(sessionStorage.getItem('aether-demo'))
  return <section className={'handoff-panel' + (waiting ? ' attention' : '')}>
    <div className="handoff-copy">
      <div className="handoff-label"><GitBranch size={16}/>{first ? waiting ? '等你确认' : '上次的工作' : '本机工作台'}</div>
      <h1>{title}</h1>
      <p>{first ? [first.baseline_id, first.current_node_id || '快速任务', formatRelativeTime(first.updated_at)].filter(Boolean).join('　·　')
        : '记录目标和进展，换个会话也能从上次停下的地方继续。'}</p>
      <div className="handoff-actions">
        <button className="btn btn-primary" onClick={() => first ? open(first.id) : create()}>
          {first ? waiting ? '查看证据' : first.status === 'blocked' ? '查看阻塞原因' : '继续任务' : '新建快速任务'}<ArrowRight size={15}/>
        </button>
        <button className="btn" onClick={demo}><Play size={14}/>{demoActive ? '继续演示' : '试用文档评审'}</button>
      </div>
    </div>
    <div className="handoff-preview">
      <span className="handoff-label"><FileCheck2 size={16}/>{first ? '任务现场' : '示例 · 安装指南评审'}</span>
      {first ? <>
        <div><Layers size={15}/> 第 {first.attempt} 轮 · 已验收 {Object.keys(first.outputs).length} 步</div>
        <div>{first.status === 'blocked' ? '等待前置条件' : waiting ? '请先审阅结果与影响' : first.inputs.next_action || '查看简报后复制给新会话'}</div>
      </> : <>
        <div><Check size={15}/> A 章已核对，清单检查通过</div>
        <div><ArrowRight size={15}/> 下一步，复核 B 章的示例</div>
      </>}
    </div>
  </section>
}

export function TaskHandoff({ detail, notify, refresh }: Props & { detail: TaskDetailDto; refresh: () => void }) {
  const { task, version, current_brief: brief } = detail
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [abandoned, setAbandoned] = useState(false)
  const [template, setTemplate] = useState('')
  const [showTemplate, setShowTemplate] = useState(false)
  const [fallback, setFallback] = useState('')
  const active = ['running', 'ready'].includes(task.status)
  const url = '/api/tasks/' + task.id + '/'
  async function saveTemplate() {
    setBusy(true)
    try {
      await requestJson('/api/workflows', { method: 'POST', body: JSON.stringify({ parsed: {
        id: 'wf_' + crypto.randomUUID().slice(0, 8), name: template.trim(), entry_node: 'work',
        inputs: [{ key: 'goal', required: true, description: '任务目标' }, { key: 'acceptance', required: true, description: '完成条件' }],
        nodes: [
          { id: 'work', name: '执行与留证', action: '完成 {{inputs.goal}}，按 {{inputs.acceptance}} 逐项核验。', outputs: ['evidence'] },
          { id: 'review', name: '确认结果', action: '根据 {{out.work.evidence}} 给出结论与未核实项。', guard: { checkpoint: 'human' } },
        ], edges: [{ from: 'work', to: 'review' }],
      } }) })
      notify('模板已保存，可在「流程模板」中调整。')
      setShowTemplate(false)
      refresh()
    } catch (e) { notify(String(e), true) }
    finally { setBusy(false) }
  }
  async function copy() {
    const content = ['请先核对 Aether 任务状态，再继续。', 'aether_next(task_id: "' + task.id + '")',
      brief?.markdown || task.wait_reason || task.title].join('\n')
    try { await navigator.clipboard.writeText(content); notify('已复制交接摘要') }
    catch { setFallback(content) }
  }
  async function act(action: 'note' | 'finish' | 'migration') {
    setBusy(true)
    try {
      let request_id: string = crypto.randomUUID()
      if (action === 'migration') {
        const preview = await requestJson<{ request_id: string; entry: string; steps: string[]; invalidate: string[]; checks: number }>(
          url + action, { method: 'POST', body: '{}' })
        if (!confirm(['采用最新模板，将从「' + preview.entry + '」重新开始。', preview.steps.join(' → '),
          '撤下旧产出 ' + preview.invalidate.length + ' 项，旧检查 ' + preview.checks + ' 项保留在历史中。确认切换？'].join('\n'))) return
        request_id = preview.request_id
      }
      await requestJson(url + action, { method: 'POST', body: JSON.stringify({
        request_id, expected_revision: task.revision, attempt: task.attempt, text: text.trim(), abandoned,
      }) })
      notify(action === 'note' ? '进展已记入交接简报' : action === 'migration' ? '已按新版本重新开始' : '任务已结束')
      refresh()
    } catch (e) { notify(e instanceof Error ? e.message : String(e), true) }
    finally { setBusy(false) }
  }
  return <section className="handoff-detail">
    {(version.missing || version.changed || version.baseline_changed) && <div className="migration">
      {version.missing ? '原流程版本无法确认。' : '模板或项目设置有变动。保留启动时的流程，权限按当前配置核对。'}
      {version.current && (active || task.status === 'needs_you') && <button className="btn btn-sm" disabled={busy} onClick={() => act('migration')}>预览切换版本</button>}
    </div>}
    {task.mode === 'freeform' && <div>
      <button className="btn btn-sm" onClick={() => setShowTemplate(!showTemplate)}>保存为可复用流程</button>
      {showTemplate && <div className="template-review">
        <strong>模板预览 · 执行与留证 → 人工确认</strong>
        <p>每次启动时填写目标和完成条件。只保存这两个输入字段与核验步骤，不复制本次标题、笔记、路径、结果或密钥。</p>
        <input className="input" aria-label="新模板名称" placeholder="输入可分享的模板名称" value={template} onChange={e => setTemplate(e.target.value)} />
        <button className="btn btn-primary" disabled={!template.trim() || busy} onClick={saveTemplate}>确认保存模板</button>
      </div>}
    </div>}
    {active && <>
      <div className="handoff-row"><button type="button" className="btn" onClick={copy}><Clipboard size={14}/>复制交接摘要</button>
        <span className="quiet">{version.pinned ? '流程版本 ' + version.pinned.slice(0, 8) : '快速任务'} · 复制前请核对要分享的内容</span></div>
      {fallback && <textarea className="textarea" readOnly value={fallback} onFocus={e => e.target.select()} />}
      <textarea className="textarea" rows={2} aria-label="记录进展" value={text} onChange={e => setText(e.target.value)}
        placeholder="记录已核验的事实、排除项或下一步…" />
      <div className="handoff-row">
        <label className="quiet"><input type="checkbox" checked={abandoned} onChange={e => setAbandoned(e.target.checked)} /> 标记为已排除</label>
        <div className="handoff-actions">
          <button className="btn btn-sm" disabled={busy || !text.trim()} onClick={() => act('note')}>记录进展</button>
          {task.mode === 'freeform' && <button className="btn btn-sm btn-primary" disabled={busy || abandoned || !text.trim()} onClick={() => act('finish')}>作为结果完成</button>}
        </div>
      </div>
      {brief?.omitted ? <span className="quiet">已折叠 {brief.omitted} 项。可在时间轴核对原文，或通过 aether_next 读取证据目录。</span> : null}
    </>}
  </section>
}
