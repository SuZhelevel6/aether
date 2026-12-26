import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { extname, join, normalize } from 'node:path'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { AetherConfig, AutomationRecord, OverviewResponse, ProposalActionType } from '../../shared/types.js'
import { queryGitWindow } from '../assets/git-scanner.js'
import { scanLogArchives } from '../assets/log-scanner.js'
import { scanSessionArchives } from '../assets/session-scanner.js'
import { computeNextCronIso, parseCronExpression } from '../automation/cron.js'
import type { AutomationScheduler } from '../automation/spawner.js'
import type { AetherPaths } from '../config.js'
import type { AetherStore } from '../db/store.js'
import { genId, nowIso } from '../db/store.js'
import type { WorkflowEngine } from '../graph/engine.js'
import { CommandError, issueReview } from '../db/requests.js'
import { diffShadowSnapshots } from '../graph/git-snapshot.js'
import type { GraphConfigLoader } from '../graph/loader.js'
import { synthesizeNodeBrief, synthesizeFreeformBrief } from '../graph/synthesizer.js'
import { createAetherMcpServer } from '../mcp/tools.js'
import type { SerialWriteQueue } from '../sync/write-queue.js'
import { searchKnowledgeChunks } from '../vault/parser.js'
import type { VaultSyncEngine } from '../vault/watcher.js'
import {
  applyProposalWriteback,
  previewProposalWriteback,
  type RejectionsManager,
  WritebackConflictError,
} from '../vault/writeback.js'
import type { DemoSessions } from '../demo.js'
import type { LocalAccess } from '../security/access.js'
import type { SseBus } from './sse.js'

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

const MAX_BODY_BYTES = 8 * 1024 * 1024

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const ch of req) {
    const buf = Buffer.isBuffer(ch) ? ch : Buffer.from(ch)
    total += buf.length
    if (total > MAX_BODY_BYTES) throw new Error('Request body exceeds 8MB limit')
    chunks.push(buf)
  }
  if (chunks.length === 0) return {}
  const str = Buffer.concat(chunks).toString('utf8').trim()
  return str ? (JSON.parse(str) as Record<string, unknown>) : {}
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(data))
}

export interface HttpRouterDeps {
  shutdown: () => void
  demos: DemoSessions
  access: LocalAccess
  config: AetherConfig
  paths: AetherPaths
  webDistDir: string
  startedAtMs: number
  store: AetherStore
  writeQueue: SerialWriteQueue
  sse: SseBus
  loader: GraphConfigLoader
  vaultSync: VaultSyncEngine
  rejections: RejectionsManager
  engine: WorkflowEngine
  scheduler: AutomationScheduler
}

function assertHumanCaller(req: IncomingMessage): 'human_web' | 'human_cli' {
  if (req.headers['x-aether-web'] === '1') return 'human_web'
  if (req.headers['x-aether-cli'] === '1') return 'human_cli'
  throw new Error('HUMAN_ONLY: 此接口仅允许 Web 工作台或本机 aether CLI 物理调用，禁止 AI 直接请求')
}

export function createAetherHttpServer(deps: HttpRouterDeps): Server {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const method = req.method ?? 'GET'
      const pathname = url.pathname
      deps.access.checkOrigin(req)
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('X-Frame-Options', 'DENY')
      // 1. Lightweight health probe
      if (pathname === '/api/health' && method === 'GET') {
        sendJson(res, 200, {
          status: 'ok',
          pid: process.pid,
          seq: deps.sse.currentSeq(),
        })
        return
      }

      if (pathname === '/api/session' && method === 'POST') {
        const body = await readJsonBody(req)
        deps.access.pair(req, res, String(body.code ?? ''))
        return sendJson(res, 200, { ok: true })
      }
      if (pathname === '/mcp' || pathname.startsWith('/api/')) deps.access.authorize(req, pathname)
      if (pathname === '/api/shutdown' && method === 'POST') {
        if (assertHumanCaller(req) !== 'human_cli') throw new CommandError('CLI_ONLY', '请使用本机 CLI。', 403)
        res.once('finish', () => setImmediate(deps.shutdown))
        return sendJson(res, 200, { ok: true })
      }
      if (pathname === '/api/pair' && method === 'POST') {
        if (assertHumanCaller(req) !== 'human_cli') throw new CommandError('CLI_ONLY', '仅 CLI 可请求配对码。', 403)
        return sendJson(res, 200, { code: deps.access.issuePairing() })
      }
      if (pathname === '/api/session') {
        if (method === 'DELETE') deps.access.logout(req, res)
        return sendJson(res, 200, { ok: true })
      }
      if (pathname.startsWith('/api/anchor/')) {
        const task = deps.store.getTask(pathname.slice('/api/anchor/'.length))
        if (!task || !['running', 'ready'].includes(task.status)) return sendJson(res, 404, { error: 'No active task' })
        return sendJson(res, 200, { id: task.id, status: task.status })
      }

      // 2. MCP Streamable HTTP endpoint (/mcp)
      if (pathname === '/mcp') {
        if (method !== 'POST') {
          res.writeHead(405).end()
          return
        }
        const parsedBody = await readJsonBody(req)
        const mcpServer = createAetherMcpServer({
          store: deps.store,
          engine: deps.engine,
          vaults: deps.config.vaults,
          sessionArchives: deps.config.session_archives,
          onProposalCreated: (proposalId) => {
            deps.sse.emit('proposal:updated', { proposal_id: proposalId, action: 'created' })
          },
        })
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        })
        res.on('close', () => {
          void transport.close()
          void mcpServer.close()
        })
        await mcpServer.connect(transport)
        await transport.handleRequest(req, res, parsedBody)
        return
      }

      // 3. SSE Real-time Event Bus (/api/events)
      if (pathname === '/api/events' && method === 'GET') {
        const lastSeqParam = url.searchParams.get('last_seq')
        deps.sse.handleSubscribe(
          req,
          res,
          lastSeqParam !== null ? Number(lastSeqParam) : undefined,
          url.searchParams.get('stream'),
          () => deps.access.authorize(req, pathname),
        )
        return
      }

      // 4. REST API routes (/api/*)
      if (pathname.startsWith('/api/')) {
        await handleRestApi(req, res, method, pathname, url.searchParams, deps)
        return
      }

      // 5. Static SPA Hosting (dist/web)
      const pagePath = decodeURIComponent(pathname)
      if (!/^\/(?:index\.html|assets\/[\w.-]+\.(?:js|css|svg|png|woff2?))?$/.test(pagePath)) {
        res.writeHead(404).end('Not found')
        return
      }
      res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'")
      let filePath = normalize(join(deps.webDistDir, pagePath))
      if (!filePath.startsWith(normalize(deps.webDistDir))) {
        res.writeHead(403).end('Forbidden')
        return
      }
      const st = await stat(filePath).catch(() => null)
      if (!st || st.isDirectory()) {
        filePath = join(deps.webDistDir, 'index.html')
      }
      const data = await readFile(filePath).catch(() => null)
      if (!data) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><meta charset="utf-8"><title>Aether</title><p>Web 界面未构建，请先运行 npm run build:web</p>')
        return
      }
      res.writeHead(200, {
        'content-type': MIME_TYPES[extname(filePath)] ?? 'application/octet-stream',
      })
      res.end(data)
    } catch (err) {
      if (res.headersSent) {
        res.end()
        return
      }
      if (err instanceof CommandError) {
        sendJson(res, err.status, { error: { code: err.code, message: err.message } })
        return
      }
      if (err instanceof WritebackConflictError) {
        sendJson(res, 409, {
          error: {
            code: 'CONFLICT',
            message: err.message,
            expected_hash: err.expectedHash,
            actual_hash: err.actualHash,
          },
        })
        return
      }
      const msg = deps.store.redactor.redact(err instanceof Error ? err.message : String(err))
      const status = msg.startsWith('HUMAN_ONLY:') ? 403 : 400
      sendJson(res, status, { error: { message: msg } })
    }
  })
}

async function handleRestApi(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  query: URLSearchParams,
  deps: HttpRouterDeps,
): Promise<void> {
  if (pathname === '/api/demo' && method === 'POST') {
    assertHumanCaller(req)
    return sendJson(res, 200, deps.demos.start())
  }
  const demo = pathname.match(/^\/api\/demo\/(demo_\w+)$/)
  if (demo) {
    assertHumanCaller(req)
    if (method === 'DELETE') {
      deps.demos.remove(demo[1])
      return sendJson(res, 200, { ok: true })
    }
    const session = deps.demos.get(demo[1])
    if (method === 'GET') return sendJson(res, 200, session.state())
    if (method === 'POST') {
      const body = await readJsonBody(req)
      return sendJson(res, 200, await session.advance(Number(body.step), body.request_id as string | undefined))
    }
  }

  // GET /api/overview
  if (pathname === '/api/overview' && method === 'GET') {
    const allTasks = deps.store.listTasks({ includeCompleted: true, all: true })
    const allDocs = deps.store.listKbDocuments()
    const totalChunksRow = deps.store.db.prepare('SELECT COUNT(*) AS c FROM kb_chunks').get() as { c: number }
    const logsCountRow = deps.store.db.prepare('SELECT COUNT(*) AS c FROM temp.asset_logs').get() as { c: number }
    const sesCountRow = deps.store.db.prepare('SELECT COUNT(*) AS c FROM temp.asset_sessions').get() as { c: number }

    const overview: OverviewResponse = {
      status: 'ok',
      version: '1.0.0',
      uptime_sec: Math.floor((Date.now() - deps.startedAtMs) / 1000),
      event_seq: deps.sse.currentSeq(),
      aether_home: deps.paths.homeDir,
      counts: {
        needs_you_tasks: allTasks.filter((t) => t.status === 'needs_you').length,
        ready_tasks: allTasks.filter((t) => t.status === 'ready').length,
        running_tasks: allTasks.filter((t) => t.status === 'running').length,
        blocked_tasks: allTasks.filter((t) => t.status === 'blocked').length,
        completed_tasks: allTasks.filter((t) => t.status === 'completed').length,
        pending_proposals: deps.store.listProposals('pending').length,
        workflows: deps.store.listWorkflows().length,
        baselines: deps.store.listBaselines().length,
        kb_documents: allDocs.length,
        kb_chunks: Number(totalChunksRow?.c ?? 0),
        active_rejections: deps.store.listRejections(true).length,
        asset_logs: Number(logsCountRow?.c ?? 0),
        asset_sessions: Number(sesCountRow?.c ?? 0),
        automations: deps.store.listAutomations().length,
      },
      vaults: deps.config.vaults.map((v) => {
        const vDocs = allDocs.filter((d) => d.vault_id === v.id)
        const vChunksRow = deps.store.db
          .prepare('SELECT COUNT(*) AS c FROM kb_chunks c JOIN kb_documents d ON d.doc_id = c.doc_id WHERE d.vault_id = ?')
          .get(v.id) as { c: number }
        const lastSync = vDocs.reduce<string | null>(
          (acc, d) => (!acc || d.synced_at > acc ? d.synced_at : acc),
          null,
        )
        return {
          id: v.id,
          name: v.name,
          root_path: v.root_path,
          exists: existsSync(v.root_path),
          doc_count: vDocs.length,
          chunk_count: Number(vChunksRow?.c ?? 0),
          last_synced_at: lastSync,
        }
      }),
    }
    sendJson(res, 200, overview)
    return
  }

  // -------------------- Tasks --------------------
  if (pathname === '/api/tasks' && method === 'GET') {
    const includeCompleted = query.get('include_completed') !== 'false'
    sendJson(res, 200, { tasks: deps.store.listTasks({ includeCompleted, all: true }) })
    return
  }

  if (pathname === '/api/tasks' && method === 'POST') {
    assertHumanCaller(req)
    const body = await readJsonBody(req)
    const started = deps.engine.startTask({
      title: String(body.title || '新建任务'),
      workflowId: body.workflow_id ? String(body.workflow_id) : undefined,
      baselineId: body.baseline_id ? String(body.baseline_id) : undefined,
      inputs: (body.inputs as Record<string, string>) ?? {},
      dependsOn: (body.depends_on as string[]) ?? [],
      source: 'web',
    })
    sendJson(res, 200, started)
    return
  }

  const taskDetailMatch = pathname.match(/^\/api\/tasks\/([\w-]+)$/)
  if (taskDetailMatch && method === 'GET') {
    const taskId = taskDetailMatch[1]
    const task = deps.store.getTask(taskId)
    if (!task) {
      sendJson(res, 404, { error: { message: `Task not found: ${taskId}` } })
      return
    }
    const wf = deps.store.taskWorkflow(task)?.parsed
    const bl = task.baseline_id ? deps.store.getBaseline(task.baseline_id)?.merged : null
    const currentNode = wf && task.current_node_id ? wf.nodes.find((n) => n.id === task.current_node_id) : null
    const events = deps.store.listTaskEvents(taskId)
    const currentBrief =
      task.status !== 'blocked' && task.status !== 'cancelled' && wf && currentNode
        ? synthesizeNodeBrief({
            store: deps.store,
            workflow: wf,
            node: currentNode,
            baseline: bl,
            task,
            includeResumeContext: true,
            events,
          })
        : task.mode === 'freeform' && (task.status === 'running' || task.status === 'ready')
          ? synthesizeFreeformBrief(deps.store, task) : null

    sendJson(res, 200, {
      task,
      version: deps.store.versionStatus(task),
      decision: task.pending && (req.headers['x-aether-web'] === '1' || req.headers['x-aether-cli'] === '1')
        ? deps.engine.reviewTask(task) : null,
      events,
      checks: deps.store.listTaskCheckResults(taskId),
      snapshots: deps.store.listGitSnapshots(taskId),
      current_brief: currentBrief,
    })
    return
  }

  const quick = pathname.match(/^\/api\/tasks\/([\w-]+)\/(note|finish|migration)$/)
  if (quick && method === 'POST') {
    const actor = assertHumanCaller(req)
    const body = await readJsonBody(req)
    const task = deps.store.getTask(quick[1])
    if (!task) throw new CommandError('TASK_NOT_FOUND', '任务不存在。', 404)
    if (quick[2] === 'migration') {
      return sendJson(res, 200, deps.engine.migrate(task, actor, body.request_id as string | undefined))
    }
    const text = String(body.text ?? '').trim()
    if (!text) throw new Error('请填写进展或结果。')
    if (quick[2] === 'note') {
      if (body.expected_revision !== task.revision) throw new CommandError('STALE_STEP', '任务已更新。')
      return sendJson(res, 200, { task: deps.engine.addNote({ taskId: task.id, text, abandoned: body.abandoned === true }, actor) })
    }
    if (task.mode !== 'freeform') throw new Error('请按流程提交证据。')
    const result = deps.engine.completeStep({
      taskId: task.id, request_id: String(body.request_id ?? ''), expected_revision: Number(body.expected_revision),
      attempt: Number(body.attempt), node_id: null, summary: text,
    }, actor)
    return sendJson(res, 200, { task: result.task })
  }

  const taskDecision = pathname.match(/^\/api\/tasks\/([\w-]+)\/(approve|reject|unblock)$/)
  if (taskDecision && method === 'POST') {
    const actor = assertHumanCaller(req)
    const body = await readJsonBody(req)
    const [, id, action] = taskDecision
    if (typeof body.request_id !== 'string' || !Number.isSafeInteger(body.expected_revision)) {
      throw new CommandError('REVIEW_REQUIRED', '请先查看任务详情，提交该次审阅的编号和版本。', 400)
    }
    const ticket = { request_id: body.request_id, expected_revision: body.expected_revision as number }
    const note = String(body.note ?? '')
    const result = action === 'reject'
      ? { task: deps.engine.humanRejectTask(id, actor, String(body.reason || '需补充客观证据后重新提交'), ticket) }
      : action === 'unblock'
        ? deps.engine.humanUnblockTask(id, actor, note, ticket)
        : deps.engine.humanApproveTask(id, actor, note, ticket)
    sendJson(res, 200, result)
    return
  }

  const snapDiffMatch = pathname.match(/^\/api\/tasks\/([\w-]+)\/snapshots\/([\w-]+)\/diff$/)
  if (snapDiffMatch && method === 'GET') {
    const snap = deps.store.getGitSnapshot(snapDiffMatch[2])
    if (!snap || snap.task_id !== snapDiffMatch[1]) {
      sendJson(res, 404, { error: { message: 'Snapshot not found' } })
      return
    }
    const compareTo = query.get('to') || undefined
    if (compareTo && !deps.store.listGitSnapshots(snap.task_id).some(s => s.repo_path === snap.repo_path && s.commit_sha === compareTo)) {
      throw new CommandError('INVALID_SNAPSHOT', '对照快照不属于当前任务和仓库。', 400)
    }
    const diff = diffShadowSnapshots(snap.repo_path, snap.commit_sha, compareTo)
    sendJson(res, 200, { snapshot: snap, diff })
    return
  }

  const snapRestoreMatch = pathname.match(/^\/api\/tasks\/([\w-]+)\/snapshots\/([\w-]+)\/restore$/)
  if (snapRestoreMatch && method === 'POST') {
    const actor = assertHumanCaller(req)
    throw new CommandError('SNAPSHOT_READ_ONLY', '快照仅可预览，不能覆盖工作区和暂存区。', 405)
  }

  // -------------------- Workflows & Baselines (Constellation) --------------------
  if (pathname === '/api/workflows' && method === 'GET') {
    sendJson(res, 200, { workflows: deps.store.listWorkflows() })
    return
  }

  if (pathname === '/api/workflows' && method === 'POST') {
    assertHumanCaller(req)
    const body = await readJsonBody(req)
    const saved = await deps.loader.saveWorkflowYaml(body.parsed as never)
    sendJson(res, 200, { workflow: saved })
    return
  }

  const wfPutMatch = pathname.match(/^\/api\/workflows\/([\w-]+)$/)
  if (wfPutMatch && method === 'PUT') {
    assertHumanCaller(req)
    const body = await readJsonBody(req)
    const saved = body.parsed
      ? await deps.loader.saveWorkflowYaml(body.parsed as never)
      : await deps.loader.saveWorkflowYaml(wfPutMatch[1], String(body.raw_yaml ?? ''))
    sendJson(res, 200, { workflow: saved })
    return
  }

  const wfLayoutMatch = pathname.match(/^\/api\/workflows\/([\w-]+)\/layout$/)
  if (wfLayoutMatch && method === 'PUT') {
    assertHumanCaller(req)
    const body = await readJsonBody(req)
    const positions = (body.positions as Record<string, { x: number; y: number }>) ?? {}
    deps.store.saveWorkflowLayout(wfLayoutMatch[1], positions)
    sendJson(res, 200, { ok: true })
    return
  }

  const wfPreviewMatch = pathname.match(/^\/api\/workflows\/([\w-]+)\/preview-node$/)
  if (wfPreviewMatch && method === 'POST') {
    const body = await readJsonBody(req)
    const wfRec = deps.store.getWorkflow(wfPreviewMatch[1])
    if (!wfRec) {
      sendJson(res, 404, { error: { message: 'Workflow not found' } })
      return
    }
    const nodeId = String(body.node_id || wfRec.parsed.entry_node)
    const node = wfRec.parsed.nodes.find((n) => n.id === nodeId) ?? wfRec.parsed.nodes[0]
    const blId = body.baseline_id ? String(body.baseline_id) : undefined
    const bl = blId ? deps.store.getBaseline(blId)?.merged ?? null : null
    const brief = synthesizeNodeBrief({
      store: deps.store,
      workflow: wfRec.parsed,
      node,
      baseline: bl,
      inputs: (body.inputs as Record<string, string>) ?? {},
    })
    sendJson(res, 200, { brief })
    return
  }

  if (pathname === '/api/baselines' && method === 'GET') {
    sendJson(res, 200, { baselines: deps.store.listBaselines() })
    return
  }

  if (pathname === '/api/baselines' && method === 'POST') {
    assertHumanCaller(req)
    const body = await readJsonBody(req)
    const saved = await deps.loader.saveBaselineYaml(body.parsed as never)
    sendJson(res, 200, { baseline: saved })
    return
  }

  const blPutMatch = pathname.match(/^\/api\/baselines\/([\w-]+)$/)
  if (blPutMatch && method === 'PUT') {
    assertHumanCaller(req)
    const body = await readJsonBody(req)
    const saved = body.parsed
      ? await deps.loader.saveBaselineYaml(body.parsed as never)
      : await deps.loader.saveBaselineYaml(blPutMatch[1], String(body.raw_yaml ?? ''))
    sendJson(res, 200, { baseline: saved })
    return
  }

  // -------------------- Staging Proposals & Rejections --------------------
  if (pathname === '/api/proposals' && method === 'GET') {
    const statusParam = query.get('status') as 'pending' | 'approved' | 'rejected' | null
    sendJson(res, 200, { proposals: deps.store.listProposals(statusParam ?? undefined) })
    return
  }

  const propReviewMatch = pathname.match(/^\/api\/proposals\/([\w-]+)$/)
  if (propReviewMatch && method === 'GET') {
    assertHumanCaller(req)
    const proposal = deps.store.getProposal(propReviewMatch[1])
    if (!proposal || proposal.status !== 'pending') throw new CommandError('STALE_PROPOSAL', '提案已处理或不存在。')
    const request_id = issueReview(deps.store, proposal.id, { operation: 'reject', proposal })
    sendJson(res, 200, { proposal, request_id })
    return
  }

  const propPreviewMatch = pathname.match(/^\/api\/proposals\/([\w-]+)\/preview$/)
  if (propPreviewMatch && method === 'POST') {
    assertHumanCaller(req)
    const prop = deps.store.getProposal(propPreviewMatch[1])
    if (!prop) {
      sendJson(res, 404, { error: { message: 'Proposal not found' } })
      return
    }
    const vault = deps.config.vaults.find((v) => v.id === prop.vault_id)
    if (!vault) throw new Error('No vault configured')
    const body = await readJsonBody(req)
    const preview = previewProposalWriteback(vault, prop, {
      proposed_markdown: body.proposed_markdown !== undefined ? String(body.proposed_markdown) : undefined,
      target_heading:
        body.target_heading !== undefined ? (body.target_heading ? String(body.target_heading) : null) : undefined,
      action_type: body.action_type ? (String(body.action_type) as ProposalActionType) : undefined,
      target_rel_path: body.target_rel_path ? String(body.target_rel_path) : undefined,
    }, deps.store)
    const related = deps.store.listProposals('approved').filter(p => p.vault_id === prop.vault_id &&
      (p.target_rel_path === (body.target_rel_path || prop.target_rel_path) || p.title === prop.title))
      .slice(0, 5).map(p => ({ id: p.id, title: p.title, path: p.target_rel_path }))
    sendJson(res, 200, { proposal: prop, preview: { ...preview, related, writeback_mode: deps.config.writeback_mode } })
    return
  }

  const propApproveMatch = pathname.match(/^\/api\/proposals\/([\w-]+)\/approve$/)
  if (propApproveMatch && method === 'POST') {
    assertHumanCaller(req)
    const prop = deps.store.getProposal(propApproveMatch[1])
    if (!prop) {
      sendJson(res, 404, { error: { message: 'Proposal not found' } })
      return
    }
    const vault = deps.config.vaults.find((v) => v.id === prop.vault_id)
    if (!vault) throw new Error('No vault configured')
    const body = await readJsonBody(req)
    if (deps.config.writeback_mode !== 'reviewed') throw new CommandError('PREVIEW_ONLY', '当前配置只允许预览。', 403)
    if (typeof body.request_id !== 'string' || !(typeof body.base_file_hash === 'string' || body.base_file_hash === null)) {
      throw new CommandError('REVIEW_REQUIRED', '需要提交预览返回的请求编号及文件版本。', 400)
    }
    const applied = await applyProposalWriteback({
      vault,
      store: deps.store,
      writeQueue: deps.writeQueue,
      proposalId: prop.id,
      expectedBaseHash: body.base_file_hash,
      requestId: body.request_id,
      overrides: {
        proposed_markdown: body.proposed_markdown !== undefined ? String(body.proposed_markdown) : undefined,
        target_heading:
          body.target_heading !== undefined ? (body.target_heading ? String(body.target_heading) : null) : undefined,
        action_type: body.action_type ? (String(body.action_type) as ProposalActionType) : undefined,
        target_rel_path: body.target_rel_path ? String(body.target_rel_path) : undefined,
      },
    })
    if (prop.status === 'pending') {
      deps.sse.emit('proposal:updated', { proposal_id: prop.id, status: 'approved' })
      deps.sse.emit('vault:synced', { vault_id: vault.id, rel_path: applied.proposal.target_rel_path, action: 'writeback' })
    }
    sendJson(res, 200, applied)
    return
  }

  const propRejectMatch = pathname.match(/^\/api\/proposals\/([\w-]+)\/reject$/)
  if (propRejectMatch && method === 'POST') {
    assertHumanCaller(req)
    const prop = deps.store.getProposal(propRejectMatch[1])
    if (!prop) {
      sendJson(res, 404, { error: { message: 'Proposal not found' } })
      return
    }
    const body = await readJsonBody(req)
    const reason = String(body.reason || '经验方向不准确，予以打回')
    const scope = (body.scope as 'global' | 'baseline' | 'workflow_node' | undefined) ?? 'workflow_node'

    const result = await deps.rejections.rejectProposal(prop.id, String(body.request_id ?? ''), reason, scope, body.record_rule !== false)
    if (prop.status === 'pending') {
      deps.sse.emit('proposal:updated', { proposal_id: prop.id, status: 'rejected', rejection_id: result.rejection?.id })
    }
    sendJson(res, 200, result)
    return
  }

  if (pathname === '/api/memory' && method === 'GET') {
    return sendJson(res, 200, { items: deps.store.memory.list(),
      projects: deps.store.listBaselines().map(b => ({ id: b.id, name: b.name })) })
  }
  if (pathname === '/api/memory/review' && method === 'POST') {
    assertHumanCaller(req)
    const body = await readJsonBody(req)
    return sendJson(res, 200, deps.store.memory.review(String(body.doc_id)))
  }
  if (pathname === '/api/memory' && method === 'PUT') {
    assertHumanCaller(req)
    const body = await readJsonBody(req)
    const item = deps.store.memory.update(String(body.doc_id), String(body.request_id), body.paused === true,
      body.baseline_id ? String(body.baseline_id) : null, Number(body.days ?? 0))
    deps.sse.emit('vault:synced', { action: 'reviewed' })
    return sendJson(res, 200, item)
  }
  if (pathname === '/api/assets/cache' && method === 'DELETE') {
    assertHumanCaller(req)
    deps.store.replaceAssetLogs([])
    deps.store.replaceAssetSessions([])
    return sendJson(res, 200, { ok: true })
  }

  // -------------------- Vault, Search, Rejections & Assets --------------------
  if (pathname === '/api/vault/documents' && method === 'GET') {
    const vaultId = query.get('vault_id') || undefined
    sendJson(res, 200, {
      vaults: deps.config.vaults,
      documents: deps.store.listKbDocuments(vaultId).filter(d => deps.store.memory.allowed(d.doc_id)),
    })
    return
  }

  const docChunksMatch = pathname.match(/^\/api\/vault\/documents\/(.+)\/chunks$/)
  if (docChunksMatch && method === 'GET') {
    const docId = decodeURIComponent(docChunksMatch[1])
    if (!deps.store.memory.allowed(docId)) throw new CommandError('SOURCE_UNAVAILABLE', '文档不可用。', 404)
    sendJson(res, 200, {
      document: deps.store.getKbDocument(docId),
      chunks: deps.store.listKbChunksByDoc(docId),
    })
    return
  }

  if (pathname === '/api/vault/reindex' && method === 'POST') {
    assertHumanCaller(req)
    const summaries = deps.vaultSync.syncAllVaults(true)
    deps.sse.emit('vault:synced', { manual_reindex: true, summaries })
    sendJson(res, 200, { summaries })
    return
  }

  if (pathname === '/api/vault/search' && method === 'GET') {
    const q = query.get('q') ?? ''
    const tag = query.get('tag')
    const hits = searchKnowledgeChunks(deps.store, {
      query: q,
      tags: tag ? [tag] : undefined,
      limit: Number(query.get('limit') || 15),
    })
    sendJson(res, 200, { query: q, hits })
    return
  }

  const chunkReadMatch = pathname.match(/^\/api\/vault\/chunks\/(.+)$/)
  if (chunkReadMatch && method === 'GET') {
    const id = decodeURIComponent(chunkReadMatch[1])
    const chunk = deps.store.getKbChunkByIdOrShort(id)
    if (!chunk) {
      sendJson(res, 404, { error: { message: 'Chunk not found' } })
      return
    }
    sendJson(res, 200, { chunk })
    return
  }

  if (pathname === '/api/rejections' && method === 'GET') {
    sendJson(res, 200, { rejections: deps.store.listRejections() })
    return
  }

  if (pathname === '/api/rejections' && method === 'POST') {
    assertHumanCaller(req)
    const body = await readJsonBody(req)
    const created = await deps.rejections.addRejection({
      scope: (body.scope as 'global' | 'baseline' | 'workflow_node') ?? 'global',
      workflow_id: body.workflow_id ? String(body.workflow_id) : undefined,
      node_id: body.node_id ? String(body.node_id) : undefined,
      baseline_id: body.baseline_id ? String(body.baseline_id) : undefined,
      title: String(body.title || '新避坑红线'),
      reason: String(body.reason || ''),
    })
    sendJson(res, 200, { rejection: created })
    return
  }

  if (pathname === '/api/rejections' && method === 'PUT') {
    assertHumanCaller(req)
    const body = await readJsonBody(req)
    const list = Array.isArray(body.rejections) ? body.rejections : []
    const saved = await deps.rejections.saveRejections(list as never)
    sendJson(res, 200, { rejections: saved })
    return
  }

  if (pathname === '/api/assets/logs' && method === 'GET') {
    sendJson(res, 200, { items: deps.store.queryAssetLogs(query.get('q') ?? undefined, undefined, 50) })
    return
  }

  if (pathname === '/api/assets/sessions' && method === 'GET') {
    sendJson(res, 200, { items: deps.store.queryAssetSessions(query.get('q') ?? undefined, 50) })
    return
  }

  if (pathname === '/api/assets/git' && method === 'GET') {
    const gitRes = queryGitWindow(deps.store, {
      repoIdOrPath: query.get('repo') ?? undefined,
      query: query.get('q') ?? undefined,
      since: query.get('since') ?? undefined,
      until: query.get('until') ?? undefined,
      pathPrefix: query.get('path') ?? undefined,
      limit: Number(query.get('limit') || 30),
    })
    sendJson(res, 200, gitRes)
    return
  }

  if (pathname === '/api/assets/scan' && method === 'POST') {
    assertHumanCaller(req)
    const logsCount = scanLogArchives(deps.store)
    const sessionsCount = scanSessionArchives(deps.store, deps.config.session_archives)
    sendJson(res, 200, { logs_indexed: logsCount, sessions_indexed: sessionsCount })
    return
  }

  // -------------------- Automations --------------------
  if (pathname === '/api/automations' && method === 'GET') {
    sendJson(res, 200, {
      automations: deps.store.listAutomations(),
      runs: deps.store.listAutomationRuns(undefined, 40).map(run => deps.scheduler.describeRun(run)),
      runners: Object.keys(deps.config.headless_runners.runners),
    })
    return
  }

  if (pathname === '/api/automations' && method === 'POST') {
    assertHumanCaller(req)
    const body = await readJsonBody(req)
    const cronExpr = body.cron_expr ? String(body.cron_expr).trim() : null
    if (cronExpr) parseCronExpression(cronExpr)
    if (body.id && !/^[\w-]+$/.test(String(body.id))) throw new Error('规则编号无效。')
    if (body.id && deps.store.getAutomation(String(body.id))) throw new CommandError('RULE_EXISTS', '规则编号重复。')
    const auto: AutomationRecord = {
      id: body.id ? String(body.id) : genId('auto'),
      name: String(body.name || '新建自动化任务'),
      cron_expr: cronExpr || null,
      enabled: false,
      allow_overlap: Boolean(body.allow_overlap ?? false),
      timeout_sec: Number(body.timeout_sec ?? 900),
      workflow_id: String(body.workflow_id),
      baseline_id: body.baseline_id ? String(body.baseline_id) : null,
      runner_id: String(body.runner_id || deps.config.headless_runners.default),
      inputs: (body.inputs as Record<string, string>) ?? {},
      prompt_override: String(body.prompt_override ?? ''),
      policy: 'non_destructive',
      last_run_at: null,
      next_run_at: computeNextCronIso(cronExpr),
      created_at: nowIso(),
    }
    const saved = deps.store.upsertAutomation(auto)
    deps.sse.emit('automation:updated', { automation_id: saved.id })
    sendJson(res, 200, { automation: saved })
    return
  }

  const autoPutMatch = pathname.match(/^\/api\/automations\/([\w-]+)$/)
  if (autoPutMatch && method === 'PUT') {
    assertHumanCaller(req)
    const existing = deps.store.getAutomation(autoPutMatch[1])
    if (!existing) {
      sendJson(res, 404, { error: { message: 'Automation not found' } })
      return
    }
    const body = await readJsonBody(req)
    const cronExpr =
      body.cron_expr !== undefined ? (body.cron_expr ? String(body.cron_expr).trim() : null) : existing.cron_expr
    if (cronExpr) parseCronExpression(cronExpr)
    if (body.enabled === true) {
      if (Object.keys(body).some(k => !['enabled', 'request_id'].includes(k))) {
        throw new Error('请先保存修改，再预览并启用。')
      }
      deps.scheduler.confirm(existing.id, String(body.request_id ?? ''), true)
    }
    const updated = deps.store.upsertAutomation({
      ...existing,
      name: body.name !== undefined ? String(body.name) : existing.name,
      cron_expr: cronExpr,
      enabled: body.enabled === true,
      allow_overlap: body.allow_overlap !== undefined ? Boolean(body.allow_overlap) : existing.allow_overlap,
      timeout_sec: body.timeout_sec !== undefined ? Number(body.timeout_sec) : existing.timeout_sec,
      workflow_id: body.workflow_id !== undefined ? String(body.workflow_id) : existing.workflow_id,
      baseline_id:
        body.baseline_id !== undefined ? (body.baseline_id ? String(body.baseline_id) : null) : existing.baseline_id,
      runner_id: body.runner_id !== undefined ? String(body.runner_id) : existing.runner_id,
      inputs: body.inputs !== undefined ? (body.inputs as Record<string, string>) : existing.inputs,
      prompt_override: body.prompt_override !== undefined ? String(body.prompt_override) : existing.prompt_override,
      next_run_at: computeNextCronIso(cronExpr),
    })
    deps.sse.emit('automation:updated', { automation_id: updated.id })
    sendJson(res, 200, { automation: updated })
    return
  }

  if (autoPutMatch && method === 'DELETE') {
    assertHumanCaller(req)
    if (deps.store.db.prepare("SELECT 1 FROM automation_runs WHERE automation_id=? AND status='running'").get(autoPutMatch[1])) {
      throw new CommandError('IN_PROGRESS', '请先停止运行中的任务。')
    }
    deps.store.deleteAutomation(autoPutMatch[1])
    deps.sse.emit('automation:updated', { automation_id: autoPutMatch[1], deleted: true })
    sendJson(res, 200, { ok: true })
    return
  }

  const dryRun = pathname.match(/^\/api\/automations\/([\w-]+)\/preview$/)
  if (dryRun && method === 'POST') {
    assertHumanCaller(req)
    const body = await readJsonBody(req)
    return sendJson(res, 200, deps.scheduler.preview(dryRun[1], body.enable === true))
  }
  const stop = pathname.match(/^\/api\/automations\/runs\/([\w-]+)\/stop$/)
  if (stop && method === 'POST') {
    assertHumanCaller(req)
    await deps.scheduler.stopRun(stop[1])
    return sendJson(res, 200, { ok: true })
  }

  const autoRunMatch = pathname.match(/^\/api\/automations\/([\w-]+)\/run$/)
  if (autoRunMatch && method === 'POST') {
    assertHumanCaller(req)
    const body = await readJsonBody(req)
    deps.scheduler.confirm(autoRunMatch[1], String(body.request_id ?? ''))
    const run = await deps.scheduler.triggerAutomation(autoRunMatch[1], 'manual')
    sendJson(res, 200, { run })
    return
  }

  const runLogMatch = pathname.match(/^\/api\/automations\/runs\/([\w-]+)\/logs$/)
  if (runLogMatch && method === 'GET') {
    const run = deps.store.getAutomationRun(runLogMatch[1])
    if (!run) {
      sendJson(res, 404, { error: { message: 'Run not found' } })
      return
    }
    sendJson(res, 200, { run, logs: deps.scheduler.readRunLogs(run.id) })
    return
  }

  sendJson(res, 404, { error: { message: `Unknown API route: ${method} ${pathname}` } })
}
