import { CommandError, CommandRequest } from '../db/requests.js'
import { readMarkdown, resolveSafeVaultTarget } from '../vault/publish.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { SessionArchive, SubItemResult, VaultConfig } from '../../shared/types.js'
import { readTaskEvidence } from '../graph/synthesizer.js'
import { queryGitWindow } from '../assets/git-scanner.js'
import { scanLogArchives } from '../assets/log-scanner.js'
import { scanSessionArchives } from '../assets/session-scanner.js'
import type { AetherStore } from '../db/store.js'
import { genId, nowIso } from '../db/store.js'
import type { WorkflowEngine } from '../graph/engine.js'
import { searchKnowledgeChunks } from '../vault/parser.js'

const optBool = () =>
  z.preprocess(
    (v) => (v === 'true' ? true : v === 'false' ? false : typeof v === 'string' ? undefined : v),
    z.boolean().optional(),
  )

export interface McpDeps {
  store: AetherStore
  engine: WorkflowEngine
  vaults: VaultConfig[]
  sessionArchives: SessionArchive[]
  onProposalCreated?: (proposalId: string) => void
}

type ToolResult = {
  isError?: boolean
  structuredContent?: Record<string, unknown>
  content: Array<{ type: 'text'; text: string }>
}

function formatMcpPayload(meta: Record<string, unknown>, markdownBrief?: string): ToolResult {
  const jsonPart = JSON.stringify(meta, null, 2)
  const text = markdownBrief ? `${jsonPart}\n\n---\n\n${markdownBrief}` : jsonPart
  return { structuredContent: { ...meta, ...(markdownBrief ? { markdown: markdownBrief } : {}) }, content: [{ type: 'text', text }] }
}

function formatMcpError(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err)
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: message, code: err instanceof CommandError ? err.code : 'INVALID_REQUEST' }, null, 2) }],
  }
}

interface ToolSpec<TSchema extends z.ZodType> {
  name: string
  description: string
  schema: TSchema
  handler: (args: z.infer<TSchema>) => Promise<ToolResult> | ToolResult
}

function defineTool<TSchema extends z.ZodType>(spec: ToolSpec<TSchema>): {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  invoke: (rawArgs: unknown) => Promise<ToolResult>
} {
  const rawJson = z.toJSONSchema(spec.schema) as Record<string, unknown>
  const { $schema: _ignored, ...cleanInputSchema } = rawJson
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: {
      type: 'object',
      ...cleanInputSchema,
    },
    invoke: async (rawArgs: unknown) => {
      const parsed = spec.schema.parse(rawArgs ?? {})
      return await spec.handler(parsed)
    },
  }
}

/**
 * Registers the minimal, orthogonal Aether MCP primitives.
 * Physical authorization invariant: NO human approval write tool is exposed here.
 */
export function createAetherMcpServer(deps: McpDeps): Server {
  const server = new Server(
    {
      name: 'aether',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
      instructions:
        'Aether 是本地跨宿主流程编排与双向知识记忆大脑。开场调用 aether_ready 查看工作台与母图；推进流程使用 aether_start / aether_next / aether_step_done / aether_note；检索知识先用 aether_kb_search 看 1 行触发特征，命中后再用 aether_kb_read 读单节全文；新经验通过 aether_propose_memory 提交至待审池，严禁未经批准直接修改正式知识库。',
    },
  )

  const tools = [
    // 1. aether_ready
    defineTool({
      name: 'aether_ready',
      description:
        '查看当前工作台任务队列（Needs You / Ready / Running / Blocked）以及可用的母图（Workflows）与项目基线（Baselines）列表。',
      schema: z.object({
        baseline_id: z.string().optional(),
        offset: z.number().int().nonnegative().default(0),
        limit: z.number().int().min(1).max(100).default(30),
        completed_since: z.string().datetime().optional(),
        include_completed: optBool().describe('是否一并返回最近已完成的任务'),
      }),
      handler: (args) => {
        const history = args.completed_since ? deps.store.completedSince(args.completed_since)
          : deps.store.listTasks({ includeCompleted: Boolean(args.include_completed), all: true })
        const matches = history.filter(t => !args.baseline_id || args.baseline_id === t.baseline_id)
        const tasks = matches.slice(args.offset, args.offset + args.limit)
        const workflows = deps.store.listWorkflows().map((w) => ({
          id: w.id,
          name: w.name,
          summary: w.summary,
          inputs: w.parsed.inputs,
          node_count: w.parsed.nodes.length,
        }))
        const baselines = deps.store.listBaselines().map((b) => ({
          id: b.id,
          name: b.name,
          description: b.description,
        }))

        return formatMcpPayload({
          next_offset: args.offset + tasks.length < matches.length ? args.offset + tasks.length : null,
          tasks_by_status: {
            needs_you: tasks.filter((t) => t.status === 'needs_you').map(summarizeTask),
            ready: tasks.filter((t) => t.status === 'ready').map(summarizeTask),
            running: tasks.filter((t) => t.status === 'running').map(summarizeTask),
            blocked: tasks.filter((t) => t.status === 'blocked').map(summarizeTask),
            ...(args.include_completed || args.completed_since
              ? { completed: tasks.filter((t) => t.status === 'completed').map(summarizeTask) }
              : {}),
          },
          pending_memory_proposals: deps.store.listProposals('pending').length,
          workflows,
          baselines,
        })
      },
    }),

    // 2. aether_start
    defineTool({
      name: 'aether_start',
      description:
        '指定 workflow_id + baseline_id（或省略 workflow_id 进入自由探索模式）启动新任务，立即合成并返回首节点执行简报。',
      schema: z.object({
        request_id: z.string().min(1).max(128).optional().describe('建议提供唯一启动编号，网络重试复用'),
        title: z.string().min(1).describe('任务简明标题'),
        workflow_id: z.string().optional().describe('母图 ID，如 wf_review；省略则创建自由探索任务'),
        baseline_id: z.string().optional().describe('项目基线 ID，如 demo'),
        inputs: z.record(z.string(), z.string()).optional().describe('母图输入参数键值对，如 { log_ref: "..." }'),
        depends_on: z.array(z.string()).optional().describe('前置依赖任务 ID 列表'),
        host: z.enum(['cursor', 'dsh', 'headless']).optional().describe('当前调用宿主标识'),
      }),
      handler: (args) => {
        const start = () => deps.engine.startTask({
          title: args.title,
          workflowId: args.workflow_id,
          baselineId: args.baseline_id,
          inputs: args.inputs,
          dependsOn: args.depends_on,
          policy: args.host === 'headless' ? 'non_destructive' : 'interactive',
          source: args.host ?? 'cursor',
        })
        const request = args.request_id ? new CommandRequest(deps.store, 'start:' + args.request_id, args.request_id, args) : null
        const res = !request ? start() : deps.store.tx(() => {
          const replay = request.replay<ReturnType<typeof start>>()
          if (replay) return replay
          request.reserve()
          return request.finish(start())
        })
        return formatMcpPayload(
          {
            task_id: res.task.id,
            expected_revision: res.task.revision,
            ...(res.brief ? { estimated_brief_tokens: res.brief.estimated_tokens, omitted: res.brief.omitted,
              evidence_refs: res.brief.evidence_refs, execution_blocked: res.brief.blocked } : {}),
            node_id: res.task.current_node_id,
            attempt: res.task.attempt,
            status: res.task.status,
            current_node_id: res.task.current_node_id,
            gated: Boolean(res.gated),
            approval_url: res.approvalUrl,
          },
          res.brief?.markdown,
        )
      },
    }),

    // 3. aether_next
    defineTool({
      name: 'aether_next',
      description:
        '断线重连、会话上下文压缩后无损恢复现场，或在人类于 Web/CLI 放行门禁后领取下一节点合成简报与已完成历史轨迹。',
      schema: z.object({
        task_id: z.string().optional().describe('任务 ID；仅有一个活跃任务时可省略'),
        evidence_ref: z.string().optional().describe('按需读取 index、out:节点、note:序号 或 input:字段'),
        offset: z.number().int().nonnegative().default(0),
      }),
      handler: (args) => {
        if (args.evidence_ref) {
          if (!args.task_id) throw new CommandError('TASK_ID_REQUIRED', '读取证据需要 task_id。', 400)
          return formatMcpPayload(readTaskEvidence(deps.store, args.task_id, args.evidence_ref, args.offset))
        }
        const res = deps.engine.getNextBrief(args.task_id)
        return formatMcpPayload(
          {
            task_id: res.task.id,
            expected_revision: res.task.revision,
            ...(res.brief ? { estimated_brief_tokens: res.brief.estimated_tokens, omitted: res.brief.omitted,
              evidence_refs: res.brief.evidence_refs, execution_blocked: res.brief.blocked } : {}),
            node_id: res.task.current_node_id,
            attempt: res.task.attempt,
            title: res.task.title,
            status: res.task.status,
            wait_reason: res.task.wait_reason,
            current_node_id: res.task.current_node_id,
            approval_url: res.approval_url,
            cli_hint: res.cli_hint,
          },
          res.brief?.markdown,
        )
      },
    }),

    // 4. aether_step_done
    defineTool({
      name: 'aether_step_done',
      description:
        '按最近一次 start、next 或 step_done 返回的 node_id、attempt 和 expected_revision 提交结果。每次提交使用唯一 request_id，网络重试时保持内容和编号不变。检查失败时修正内容，使用新编号重交。待人工确认时停止执行。',
      schema: z.object({
        task_id: z.string().min(1).describe('任务 ID'),
        request_id: z.string().trim().min(1).max(128).describe('为本次提交生成唯一 ID。网络重试必须复用相同 ID 和完全相同的参数'),
        expected_revision: z.number().int().nonnegative().describe('上次 start、next 或 step_done 返回的 expected_revision'),
        node_id: z.string().min(1).nullable().describe('本次处理的节点 ID，自由任务传 null'),
        attempt: z.number().int().positive().describe('本次处理的轮次，取自简报元数据'),
        summary: z.string().min(1).describe('本节点完成结论与核心证据摘要'),
        outputs: z.record(z.string(), z.unknown()).optional().describe('本节点产出的结构化键值，供下游节点引用'),
        outcome: z.string().optional().describe('当存在多条命名条件出边时，指定所走分支的 when 名称'),
        sub_items: z
          .array(
            z.object({
              item_id: z.string().min(1),
              status: z.enum(['done', 'skipped', 'failed']),
              finding: z.string().default(''),
              reason: z.string().optional(),
            }),
          )
          .optional()
          .describe('当节点开启 fanout 并发扇出时，逐项汇报每个子项的完成状态与结论'),
      }),
      handler: (args) => {
        const res = deps.engine.completeStep({
          taskId: args.task_id,
          request_id: args.request_id,
          expected_revision: args.expected_revision,
          node_id: args.node_id,
          attempt: args.attempt,
          summary: args.summary,
          outputs: args.outputs,
          outcome: args.outcome,
          subItems: args.sub_items as SubItemResult[] | undefined,
        })
        return formatMcpPayload(
          {
            result: res.status,
            task_id: res.task.id,
            expected_revision: res.task.revision,
            ...(res.brief ? { estimated_brief_tokens: res.brief.estimated_tokens, omitted: res.brief.omitted,
              evidence_refs: res.brief.evidence_refs, execution_blocked: res.brief.blocked } : {}),
            node_id: res.task.current_node_id,
            attempt: res.task.attempt,
            task_status: res.task.status,
            current_node_id: res.task.current_node_id,
            checks: res.checks,
            wait_reason: res.wait_reason,
            approval_url: res.approval_url,
            cli_hint: res.cli_hint,
            error_detail: res.error_detail,
          },
          res.brief?.markdown,
        )
      },
    }),

    // 5. aether_note
    defineTool({
      name: 'aether_note',
      description:
        '记录节点执行中的关键发现、标记已证伪排除的假设（abandoned: true，防压缩后重查），或将任务标记为等待外部条件（mark_blocked: true）。',
      schema: z.object({
        task_id: z.string().min(1).describe('任务 ID'),
        text: z.string().min(1).describe('发现内容或排除依据'),
        abandoned: optBool().describe('若为 true，标记该方向已被证伪放弃'),
        mark_blocked: optBool().describe('若为 true，将任务挂入 Blocked 等待外部条件队列'),
        blocked_reason: z.string().optional().describe('外部阻塞原因说明'),
      }),
      handler: (args) => {
        const updated = deps.engine.addNote({
          taskId: args.task_id,
          text: args.text,
          abandoned: args.abandoned,
          markBlocked: args.mark_blocked,
          blockedReason: args.blocked_reason,
        })
        return formatMcpPayload({
          ok: true,
          task_id: updated.id,
          status: updated.status,
          current_node_id: updated.current_node_id,
        })
      },
    }),

    // 6a. aether_kb_search
    defineTool({
      name: 'aether_kb_search',
      description:
        '两级知识检索第 1 级：通过 SQLite FTS5 + 中文二元分词检索本地 Markdown 知识库，仅返回章节标题、short_id 与 1 行触发特征摘要，极省上下文 Token。',
      schema: z.object({
        task_id: z.string().optional().describe('项目限定的记忆必须提供同项目任务编号'),
        query: z.string().min(1).describe('检索关键词、故障现象短语或日志特征码'),
        tags: z.array(z.string()).optional().describe('可选标签过滤，如 ["文档评审"]'),
        vault_id: z.string().optional().describe('可选知识库 ID'),
        limit: z.number().int().min(1).max(30).optional().describe('返回条数上限，默认 10'),
      }),
      handler: (args) => {
        const hits = searchKnowledgeChunks(deps.store, {
          query: args.query,
          tags: args.tags,
          baselineId: args.task_id ? deps.store.getTask(args.task_id)?.baseline_id ?? null : null,
          vaultId: args.vault_id,
          limit: args.limit ?? 10,
        })
        return formatMcpPayload({
          query: args.query,
          total_hits: hits.length,
          items: hits.map((h) => ({
            id: h.short_id,
            chunk_id: h.chunk_id,
            level: h.level === 0 ? 'doc_overview' : 'h2_section',
            heading: h.heading,
            trigger_text: h.trigger_text,
            rel_path: h.rel_path,
            lines: `${h.start_line}-${h.end_line}`,
            score: h.score,
          })),
          hint: '命中相关条目后，调用 aether_kb_read(id) 读取该章节完整 Markdown 正文。',
        })
      },
    }),

    // 6b. aether_kb_read
    defineTool({
      name: 'aether_kb_read',
      description: '两级知识检索第 2 级：按 short_id（如 kb_a1b2c3d4）或 chunk_id 精确读取单个 Markdown 二级章节或文档导言的完整原文。',
      schema: z.object({
        task_id: z.string().optional(),
        offset: z.number().int().nonnegative().default(0),
        id: z.string().min(1).describe('aether_kb_search 或节点简报中给出的 short_id 或路径锚点 ID'),
      }),
      handler: (args) => {
        const chunk = deps.store.getKbChunkByIdOrShort(args.id)
        const project = args.task_id ? deps.store.getTask(args.task_id)?.baseline_id ?? null : null
        if (!chunk || !deps.store.memory.canUse(chunk.doc_id, project)) {
          return formatMcpError(new Error(`未找到对应的知识库章节: ${args.id}`))
        }
        const content = Array.from(deps.store.redactor.redact(chunk.content))
        return formatMcpPayload(
          {
            next_offset: args.offset + 2400 < content.length ? args.offset + 2400 : null,
            id: chunk.short_id,
            chunk_id: chunk.chunk_id,
            rel_path: chunk.rel_path,
            heading: chunk.heading,
            lines: `${chunk.start_line}-${chunk.end_line}`,
          },
          content.slice(args.offset, args.offset + 2400).join(''),
        )
      },
    }),

    // 7. aether_asset_query
    defineTool({
      name: 'aether_asset_query',
      description:
        '毫秒级检索本地结构化研发资产：历史日志包归档（log_archive）、Git 构建时间窗与嫌疑提交（git_window）、近期 AI 会话记录归档（session_archive）。',
      schema: z.object({
        asset_type: z.enum(['log_archive', 'git_window', 'session_archive']).describe('资产类型'),
        query: z.string().optional().describe('关键词过滤（目录名/提交说明/版本号/会话内容）'),
        repo_or_archive_id: z.string().optional().describe('基线中声明的仓库 ID、仓库路径或日志仓 ID'),
        since: z.string().optional().describe('git_window 起始时间（ISO 或如 "2026-08-01"）'),
        until: z.string().optional().describe('git_window 截止时间'),
        good_ref: z.string().optional().describe('git_window 已知正常版本 commit/tag'),
        bad_ref: z.string().optional().describe('git_window 故障版本 commit/tag'),
        path_prefix: z.string().optional().describe('git_window 限定子目录路径，如 src/shared'),
        refresh: optBool().describe('查询前是否先触发一次增量扫描'),
      }),
      handler: (args) => {
        if (args.asset_type === 'log_archive') {
          if (args.refresh) scanLogArchives(deps.store)
          const items = deps.store.queryAssetLogs(args.query, args.repo_or_archive_id).map(({ abs_path, ...item }) => item)
          return formatMcpPayload({ asset_type: 'log_archive', count: items.length, items })
        }
        if (args.asset_type === 'git_window') {
          const res = queryGitWindow(deps.store, {
            repoIdOrPath: args.repo_or_archive_id,
            query: args.query,
            since: args.since,
            until: args.until,
            goodRef: args.good_ref,
            badRef: args.bad_ref,
            pathPrefix: args.path_prefix,
          })
          const commits = res.commits.map(({ author, ...item }) => item)
          return formatMcpPayload({ asset_type: 'git_window', commits, available: res.repo_path !== null })
        }
        if (args.refresh) scanSessionArchives(deps.store, deps.sessionArchives)
        const sessions = deps.store.queryAssetSessions(args.query).map(({ session_path, ...item }) => item)
        return formatMcpPayload({ asset_type: 'session_archive', count: sessions.length, items: sessions })
      },
    }),

    // 8. aether_propose_memory
    defineTool({
      name: 'aether_propose_memory',
      description:
        '将新发现的故障指纹、有效排查命令或模块新认知提交至 Web「待审经验池（Staging）」。经人类在网页审核批准后自动格式化回写本地 Markdown 并刷新索引。',
      schema: z.object({
        task_id: z.string().optional().describe('来源任务 ID'),
        title: z.string().min(1).describe('经验条目标题，如 "㊿已解：..."'),
        action_type: z
          .enum(['append_section', 'replace_section', 'new_doc'])
          .describe('回写方式：追加到指定章节/末尾、替换指定章节、或新建独立 Markdown 文档'),
        target_rel_path: z
          .string()
          .min(1)
          .describe('目标相对于知识库根目录的路径，如 "docs/评审记录.md"'),
        target_heading: z.string().optional().describe('可选：目标二级标题名称（不带 ##）'),
        proposed_markdown: z.string().min(1).describe('拟写入的 Markdown 正文内容'),
        trigger_text: z.string().optional().describe('可选：1 行触发特征摘要'),
        evidence_summary: z.string().min(1).describe('支撑该经验的日志包、代码位置或提交号证据说明'),
        vault_id: z.string().optional().describe('目标知识库 ID，默认取主知识库'),
      }),
      handler: (args) => {
        const vault =
          args.vault_id ? deps.vaults.find(v => v.id === args.vault_id) : deps.vaults[0]
        if (!vault) throw new Error('当前未配置可用的知识库 Vault')

        const task = args.task_id ? deps.store.getTask(args.task_id) : null
        if (args.task_id && !task) throw new CommandError('TASK_NOT_FOUND', '来源任务不存在。', 404)
        const absTarget = resolveSafeVaultTarget(vault, args.target_rel_path)
        const baseHash = readMarkdown(absTarget).hash

        const prop = deps.store.createProposal({
          id: genId('prop'),
          task_id: task?.id ?? null,
          workflow_id: task?.workflow_id ?? null,
          node_id: task?.current_node_id ?? null,
          baseline_id: task?.baseline_id ?? null,
          title: args.title,
          action_type: args.action_type,
          vault_id: vault.id,
          target_rel_path: args.target_rel_path,
          target_heading: args.target_heading ?? null,
          proposed_markdown: args.proposed_markdown,
          trigger_text: args.trigger_text ?? null,
          evidence_summary: args.evidence_summary,
          base_file_hash: baseHash,
          status: 'pending',
          created_at: nowIso(),
          reviewed_at: null,
        })

        deps.onProposalCreated?.(prop.id)
        return formatMcpPayload({
          ok: true,
          proposal_id: prop.id,
          status: 'pending',
          target: `${vault.id}:${prop.target_rel_path}`,
          message: '已推入 Web 待审经验池（Staging），待人类审阅 Diff 批准后自动写入本地 Markdown。',
        })
      },
    }),
  ]

  const toolMap = new Map(tools.map((t) => [t.name, t]))

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      outputSchema: {
        type: 'object' as const,
        properties: {
          task_id: { type: 'string' }, expected_revision: { type: 'integer', minimum: 0 },
          node_id: { type: ['string', 'null'] }, attempt: { type: 'integer', minimum: 1 },
          markdown: { type: 'string' }, next_offset: { type: ['integer', 'null'] },
        },
        ...(['aether_start', 'aether_step_done'].includes(t.name)
          ? { required: ['task_id', 'expected_revision', 'node_id', 'attempt'] } : {}),
        additionalProperties: true,
      },
      inputSchema: t.inputSchema as { type: 'object'; properties?: Record<string, object> },
    })),
  }))

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = toolMap.get(request.params.name)
    if (!tool) {
      return formatMcpError(new Error(`未知的 MCP 工具: ${request.params.name}`))
    }
    try {
      return deps.store.redactor.redactValue(await tool.invoke(request.params.arguments))
    } catch (err) {
      return deps.store.redactor.redactValue(formatMcpError(err))
    }
  })

  return server
}

function summarizeTask(t: {
  id: string
  title: string
  status: string
  workflow_id: string | null
  baseline_id: string | null
  current_node_id: string | null
  wait_reason: string | null
  updated_at: string
}) {
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    workflow_id: t.workflow_id,
    baseline_id: t.baseline_id,
    current_node_id: t.current_node_id,
    wait_reason: t.wait_reason,
    updated_at: t.updated_at,
  }
}
