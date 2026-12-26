import { StringDecoder } from 'node:string_decoder'
import { localKey } from '../security/access.js'
import { CommandError, fingerprint, issueReview, requireReview } from '../db/requests.js'
import { type ChildProcess, spawn } from 'node:child_process'
import { appendFileSync, rmSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AetherConfig, AutomationRecord, AutomationRunRecord, TaskRecord } from '../../shared/types.js'
import type { AetherPaths } from '../config.js'
import type { AetherStore } from '../db/store.js'
import { genId, nowIso } from '../db/store.js'
import type { WorkflowEngine } from '../graph/engine.js'
import { computeNextCronIso, matchesCron, parseCronExpression } from './cron.js'

export function isProcessAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM means process exists under another uid; ESRCH means dead
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Terminates an entire detached process group cleanly: SIGTERM -> grace -> SIGKILL.
 */
export async function killProcessGroup(pid: number, graceMs = 5000): Promise<void> {
  if (!pid || pid <= 0) return
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      return
    }
  }

  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return
    await new Promise((r) => setTimeout(r, 120))
  }

  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already exited
    }
  }
}

export class AutomationScheduler {
  private cronTimer: NodeJS.Timeout | null = null
  private stopping = false
  private activeProcesses = new Map<string, { proc: ChildProcess; pid: number; timedOut: boolean; stopped: boolean }>()

  constructor(
    private readonly config: AetherConfig,
    private readonly paths: AetherPaths,
    private readonly store: AetherStore,
    private readonly engine: WorkflowEngine,
    public mcpHttpUrl: string,
    private readonly onEvent?: (type: 'automation:updated' | 'automation:log', payload: Record<string, unknown>) => void,
  ) {
    for (const runner of Object.values(config.headless_runners.runners)) store.redactor.registerSecrets(runner.env, 'runner')
  }

  private releaseTask(id: string, result: AutomationRunRecord['status']) {
    const task = this.store.getTask(id)
    if (!task || !['running', 'ready'].includes(task.status)) return
    const uncertain = result !== 'incomplete'
    this.store.transitionTaskAtomically({
      taskId: id, expectedRevision: task.revision,
      status: uncertain ? 'needs_you' : 'ready',
      pending: uncertain ? { kind: 'interrupted' } : null,
      waitReason: uncertain ? 'runner_' + result : null,
      eventType: 'note_added', actor: 'system',
      eventPayload: {
        text: uncertain ? '外部执行中断，请核对现场后决定是否重试。' : '进程已退出，未收到完成证据，请接手核对。',
        result, abandoned: false,
      },
    })
  }

  /**
   * Startup Reconciliation: marks any stale 'running' runs whose PID vanished as 'interrupted'.
   */
  reconcileOrphanRunsOnStartup(): number {
    mkdirSync(this.paths.runsLogDir, { recursive: true })
    const runs = this.store.db.prepare("SELECT id FROM automation_runs WHERE status = 'running'").all()
      .map(row => this.store.getAutomationRun(String(row.id))!)
    let reconciled = 0

    for (const run of runs) {
      if (run.status !== 'running') continue
      if (!run.pid || !isProcessAlive(run.pid)) {
        if (/^run_[\w-]+$/.test(run.id)) rmSync(join(this.paths.runsLogDir, run.id + '.mcp.json'), { force: true })
        this.store.updateAutomationRun(run.id, {
          status: 'interrupted',
          finished_at: nowIso(),
        })
        if (existsSync(run.log_path)) {
          appendFileSync(
            run.log_path,
            `\n[aetherd] Startup reconciliation: PID ${run.pid ?? 'unknown'} no longer alive -> marked interrupted.\n`,
            'utf8',
          )
        }
        if (run.task_id) this.releaseTask(run.task_id, 'interrupted')
        reconciled++
      }
    }

    // Refresh next_run_at on all enabled automations
    for (const auto of this.store.listAutomations()) {
      if (auto.enabled && auto.cron_expr) {
        const nextIso = computeNextCronIso(auto.cron_expr)
        if (nextIso !== auto.next_run_at) {
          this.store.upsertAutomation({ ...auto, next_run_at: nextIso })
        }
      }
    }

    return reconciled
  }

  ensureDefaultAutomationsSeeded(): void {
    const existing = this.store.listAutomations()
    if (existing.length > 0) return

    if (!this.store.getWorkflow('wf_summary')) return
    const now = nowIso()
    const cronExpr = '0 18 * * *'
    this.store.upsertAutomation({
      id: 'auto_summary',
      name: '每日任务摘要示例',
      cron_expr: cronExpr,
      enabled: false,
      allow_overlap: false,
      timeout_sec: 600,
      workflow_id: 'wf_summary',
      baseline_id: null,
      runner_id: this.config.headless_runners.default,
      inputs: { lookback_hours: '24' },
      prompt_override: '将工作台中最近一天完成的任务整理为摘要，交由用户确认。',
      policy: 'non_destructive',
      last_run_at: null,
      next_run_at: computeNextCronIso(cronExpr),
      created_at: now,
    })
  }

  private rule(id: string) {
    const auto = this.store.getAutomation(id)
    if (!auto) throw new CommandError('NO_RULE', '规则不存在。', 404)
    const workflow = this.store.getWorkflow(auto.workflow_id)
    if (!workflow) throw new CommandError('NO_TEMPLATE', '流程模板不可用。')
    const runner = Object.hasOwn(this.config.headless_runners.runners, auto.runner_id)
      ? this.config.headless_runners.runners[auto.runner_id] : undefined
    const baselineHash = auto.baseline_id ? this.store.getBaseline(auto.baseline_id)?.file_hash : null
    const { last_run_at, next_run_at, enabled, ...rule } = auto
    return { auto, workflow, runner, binding: {
      rule, workflow: workflow.file_hash, baselineHash, runner, permissions: this.config.permissions,
    } }
  }

  preview(id: string, enable = false) {
    const { auto, workflow, runner, binding } = this.rule(id)
    const limits = this.config.permissions
    const hours = Math.max(1, Math.min(24 * 365, Number(auto.inputs.lookback_hours) || 24))
    const recent = auto.workflow_id === 'wf_summary'
      ? this.store.completedSince(new Date(Date.now() - hours * 3600000).toISOString())
        .filter(t => !auto.baseline_id || t.baseline_id === auto.baseline_id)
      : []
    const waiting = this.store.listTasks({ includeCompleted: false })
      .filter(t => !auto.baseline_id || t.baseline_id === auto.baseline_id)
    return {
      pending_decisions: waiting.filter(t => t.status === 'needs_you').length,
      blocked: waiting.filter(t => t.status === 'blocked').length,
      environment_keys: Object.keys(runner?.env ?? {}),
      request_id: issueReview(this.store, 'run:' + id, { binding, enable }),
      enabled: limits.allow_headless && Boolean(runner), program: runner?.command ?? '未配置',
      template: workflow.name, steps: workflow.parsed.nodes.length,
      writes: workflow.parsed.nodes.filter(n => n.permission === 'mutating').map(n => n.name),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      hours, count: recent.length, titles: recent.slice(0, 10).map(t => t.title),
      max_concurrent: limits.max_concurrent, max_daily: limits.max_daily, timeout: auto.timeout_sec,
    }
  }

  confirm(id: string, ticket: string, enable = false) {
    if (!this.config.permissions.allow_headless) throw new CommandError('RUNNER_DISABLED', '本机未授权外部执行器。', 403)
    const { binding } = this.rule(id)
    this.store.tx(() => {
      requireReview(this.store, 'run:' + id, ticket, { binding, enable })
      if (enable) {
        if (!binding.runner) throw new CommandError('RUNNER_UNKNOWN', '请先配置执行器。')
        this.store.db.prepare('INSERT OR REPLACE INTO automation_consents(automation_id, digest) VALUES (?, ?)')
          .run(id, fingerprint(binding))
      }
      this.store.db.prepare('DELETE FROM review_tickets WHERE request_id = ?').run(ticket)
    })
  }

  // Local wall clock schedule, one claim per UTC minute. Never replay sleep gaps.
  claimMinute(automationId: string, at: Date) {
    const minute = Math.floor(at.getTime() / 60_000)
    return this.store.tx(() => {
      this.store.db.prepare('DELETE FROM cron_slots WHERE minute < ?').run(minute - 7 * 1440)
      return this.store.db.prepare('INSERT OR IGNORE INTO cron_slots VALUES (?, ?)').run(automationId, minute).changes === 1
    })
  }

  tick(at = new Date()) {
    if (!this.config.permissions.allow_headless || this.stopping) return
    for (const auto of this.store.listAutomations()) {
      if (!auto.enabled || !auto.cron_expr) continue
      try {
        if (matchesCron(parseCronExpression(auto.cron_expr), at) && this.claimMinute(auto.id, at)) {
          void this.triggerAutomation(auto.id, 'cron').catch(() =>
            this.onEvent?.('automation:updated', { automation_id: auto.id, error: '未启动，请核对配置' }))
        }
      } catch { /* Do not retry an invalid schedule within the tick. */ }
    }
  }

  startCronLoop(): void {
    this.stopCronLoop()
    this.cronTimer = setInterval(() => this.tick(), 15_000)
  }

  describeRun(run: AutomationRunRecord): AutomationRunRecord {
    const task = run.task_id ? this.store.getTask(run.task_id) : null
    const events = task ? this.store.listTaskEvents(task.id) : []
    const final = events.findLast(e => e.event_type === 'task_completed' || e.event_type === 'human_approved')
    const verification = task?.status !== 'completed' ? 'pending'
      : final?.actor.startsWith('human_') ? 'human' : final?.payload.evidence === 'checked' ? 'checked' : 'reported'
    return { ...run, task_status: task?.status, verification,
      process_status: run.status === 'running' ? 'running' : run.status === 'interrupted' ? 'interrupted'
        : run.status.startsWith('skipped') || (!run.pid && run.status === 'paused_needs_you') ? 'skipped'
          : run.exit_code === 0 ? 'exited' : 'failed' }
  }

  async stopRun(runId: string) {
    const entry = this.activeProcesses.get(runId)
    if (!entry) throw new CommandError('NOT_RUNNING', '本进程没有此运行实例。')
    entry.stopped = true
    if (entry.pid > 0) await killProcessGroup(entry.pid, 2000)
  }

  stopCronLoop(): void {
    if (this.cronTimer) {
      clearInterval(this.cronTimer)
      this.cronTimer = null
    }
  }

  async shutdownAllRunners(): Promise<void> {
    this.stopCronLoop()
    this.stopping = true
    const entries = [...this.activeProcesses.values()]
    await Promise.all(entries.map(async e => {
      e.stopped = true
      const closed = new Promise<void>(resolve => e.proc.once('close', () => resolve()))
      if (e.pid > 0) await killProcessGroup(e.pid, 2000)
      await closed
    }))
    this.activeProcesses.clear()
  }

  /**
   * Triggers an automation rule (or resumes an approved headless task).
   */
  async triggerAutomation(
    automationId: string,
    triggerSource: 'cron' | 'manual' | 'resume',
    existingTaskId?: string,
  ): Promise<AutomationRunRecord> {
    const auto = this.store.getAutomation(automationId)
    if (!auto) throw new Error(`Automation 不存在: ${automationId}`)

    const limits = this.config.permissions
    if (triggerSource !== 'manual') {
      const approval = this.store.db.prepare('SELECT digest FROM automation_consents WHERE automation_id = ?').get(auto.id)
      if (!auto.enabled || !approval || approval.digest !== fingerprint(this.rule(auto.id).binding)) {
        this.store.upsertAutomation({ ...auto, enabled: false })
        this.onEvent?.('automation:updated', { automation_id: auto.id, error: '执行条件已变，请重新预演。' })
        throw new CommandError('AUTOMATION_CHANGED', '执行条件已变，请重新预演。')
      }
    }
    if (!limits.allow_headless || this.stopping) {
      throw new CommandError('RUNNER_DISABLED', '默认不启动外部执行器。请在本机配置 permissions.allow_headless 后重启。', 403)
    }
    const runnerTpl = Object.hasOwn(this.config.headless_runners.runners, auto.runner_id)
      ? this.config.headless_runners.runners[auto.runner_id] : null
    if (!runnerTpl) throw new CommandError('RUNNER_UNKNOWN', '该执行器未在本机配置。', 400)
    if (!Number.isSafeInteger(auto.timeout_sec) || auto.timeout_sec < 1 || auto.timeout_sec > 86400) {
      throw new CommandError('INVALID_TIMEOUT', '超时范围应为 1 到 86400 秒。', 400)
    }
    mkdirSync(this.paths.runsLogDir, { recursive: true })
    const runId = genId('run')
    const logPath = join(this.paths.runsLogDir, `${runId}.log`)
    const now = nowIso()

    // Single-flight overlap guard (allow_overlap = false by default)
    if (!auto.allow_overlap) {
      const activeRuns = this.store.db.prepare("SELECT id, pid, task_id FROM automation_runs WHERE status='running' AND automation_id = ?")
        .all(auto.id) as Array<{ id: string; pid: number; task_id: string | null }>
      if (activeRuns.length > 0) {
        writeFileSync(
          logPath,
          `[${now}] Skipped trigger (${triggerSource}): previous run ${activeRuns[0].id} (PID ${activeRuns[0].pid}) is still running.\n`,
          'utf8',
        )
        const skipped = this.store.insertAutomationRun({
          id: runId,
          automation_id: auto.id,
          task_id: activeRuns[0].task_id,
          status: 'skipped_overlap',
          pid: null,
          exit_code: null,
          log_path: logPath,
          started_at: now,
          finished_at: now,
        })
        this.onEvent?.('automation:updated', { automation_id: auto.id, run: skipped })
        return skipped
      }
    }

    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const counts = this.store.db.prepare(`SELECT count(*) FILTER (WHERE status = 'running') AS active,
      count(*) FILTER (WHERE started_at >= ? AND status NOT LIKE 'skipped_%') AS daily FROM automation_runs`)
      .get(today.toISOString())!
    if (Number(counts.active) >= limits.max_concurrent || Number(counts.daily) >= limits.max_daily) {
      writeFileSync(logPath, '已达到并发或每日运行上限。', { mode: 0o600 })
      const run = this.store.insertAutomationRun({
        id: runId, automation_id: auto.id, task_id: existingTaskId ?? null, status: 'skipped_limit',
        pid: null, exit_code: null, log_path: logPath, started_at: now, finished_at: now,
      })
      this.onEvent?.('automation:updated', { automation_id: auto.id, run })
      return run
    }

    let task: TaskRecord
    let initialPrompt: string

    if (existingTaskId) {
      const resumed = this.engine.getNextBrief(existingTaskId)
      if (resumed.brief?.blocked || !resumed.brief || resumed.task.status !== 'ready') throw new Error('当前任务不允许自动恢复。')
      task = resumed.task
      initialPrompt = `请调用 aether_next(task_id: "${task.id}") 继续执行已获人工放行的任务，严格遵循返回的节点简报完成后续节点。\n\n${resumed.brief?.markdown ?? ''}`
    } else {
      const started = this.engine.startTask({
        title: `[Auto] ${auto.name}`,
        workflowId: auto.workflow_id,
        baselineId: auto.baseline_id ?? undefined,
        inputs: auto.inputs,
        policy: 'non_destructive',
        source: `cron:${auto.id}`,
      })
      task = started.task

      if (started.gated || started.brief?.blocked) {
        writeFileSync(
          logPath,
          `[${now}] Task ${task.id} immediately gated by non-destructive policy at entry node. Waiting in Needs You.\n`,
          'utf8',
        )
        const pausedRun = this.store.insertAutomationRun({
          id: runId,
          automation_id: auto.id,
          task_id: task.id,
          status: started.gated ? 'paused_needs_you' : 'incomplete',
          pid: null,
          exit_code: null,
          log_path: logPath,
          started_at: now,
          finished_at: now,
        })
        this.updateAutomationTimestamps(auto)
        this.onEvent?.('automation:updated', { automation_id: auto.id, run: pausedRun })
        return pausedRun
      }

      initialPrompt = [
        `你正在以无人值守模式 (non_destructive) 执行 Aether 任务 \`${task.id}\`。`,
        auto.prompt_override ? `补充指令：${auto.prompt_override}` : '',
        `请按下方首节点简报执行，每步完成后调用 \`aether_step_done(task_id: "${task.id}", ...)\`，若返回 \`needs_you\` 则立即停止并退出。`,
        '',
        '先调用 aether_next 读取任务编号、轮次和版本，再按规则提交证据。',
        auto.workflow_id === 'wf_summary' ? '请使用 aether_ready(completed_since: "' +
          new Date(Date.now() - Math.max(1, Math.min(8760, Number(auto.inputs.lookback_hours) || 24)) * 3600000).toISOString() +
          '")，按 next_offset 翻页至结束，保留原项目范围。' : '',
        started.brief?.markdown ?? '',
      ]
        .filter(Boolean)
        .join('\n')
    }

    const mcpConfigPath = join(this.paths.runsLogDir, runId + '.mcp.json')
    const token = localKey(this.paths.homeDir, 'mcp')
    const removeConfig = () => rmSync(mcpConfigPath, { force: true })
    if (runnerTpl.args.some(arg => arg.includes('mcp_config_path'))) {
      writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: {
        aether: { type: 'http', url: this.mcpHttpUrl, headers: { Authorization: 'Bearer ' + token } },
      } }), { flag: 'wx', mode: 0o600 })
    }
    initialPrompt = this.store.redactor.redact(initialPrompt)
    const interpolatedArgs = runnerTpl.args.map((arg) =>
      arg
        .replace(/\{\{\s*prompt\s*\}\}/g, () => initialPrompt)
        .replace(/\{\{\s*mcp_config_path\s*\}\}/g, mcpConfigPath)
        .replace(/\{\{\s*task_id\s*\}\}/g, task.id),
    )

    writeFileSync(
      logPath,
      `[${now}] Starting automation "${auto.name}" (run=${runId}, task=${task.id}, runner=${runnerTpl.command})\n`,
      'utf8',
    )

    this.store.insertAutomationRun({
      id: runId,
      automation_id: auto.id,
      task_id: task.id,
      status: 'running',
      pid: null,
      exit_code: null,
      log_path: logPath,
      started_at: now,
      finished_at: null,
    })
    this.updateAutomationTimestamps(auto)

    // Spawn in a detached process group so timeout kills children & grandchildren cleanly
    let child: ChildProcess
    try {
      child = spawn(runnerTpl.command, interpolatedArgs, {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG, TMPDIR: process.env.TMPDIR,
          ...(runnerTpl.env ?? {}),
          AETHER_TASK_ID: task.id,
          AETHER_MCP_URL: this.mcpHttpUrl,
          AETHER_MCP_TOKEN: token,
        },
      })
    } catch (err) {
      removeConfig()
      const msg = `[${nowIso()}] Failed to spawn "${runnerTpl.command}": ${(err as Error).message}\n`
      appendFileSync(logPath, this.store.redactor.redact(msg), 'utf8')
      this.releaseTask(task.id, 'failed')
      const failed = this.store.updateAutomationRun(runId, {
        status: 'failed',
        exit_code: -1,
        finished_at: nowIso(),
      })!
      this.onEvent?.('automation:updated', { automation_id: auto.id, run: failed })
      return failed
    }

    const pid = child.pid ?? 0
    this.store.updateAutomationRun(runId, { pid })
    const stateEntry = { proc: child, pid, timedOut: false, stopped: false }
    this.activeProcesses.set(runId, stateEntry)

    const appendChunk = (chunk: Buffer) => {
      const clean = this.store.redactor.redact(chunk.toString('utf8'))
      try {
        appendFileSync(logPath, clean, 'utf8')
      } catch {
        // ignore log write failure
      }
      this.onEvent?.('automation:log', { run_id: runId, automation_id: auto.id, chunk: clean })
    }

    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue
      const decoder = new StringDecoder('utf8')
      let line = ''
      let truncated = false
      stream.on('data', (chunk: Buffer) => {
        const parts = decoder.write(chunk).split('\n')
        for (const [index, part] of parts.entries()) {
          if (!truncated) line += part
          if (line.length > 16_384) { line = ''; truncated = true }
          if (index < parts.length - 1) {
            appendChunk(Buffer.from((truncated ? '[超长行已省略]' : line) + '\n'))
            line = ''
            truncated = false
          }
        }
      })
      stream.on('end', () => {
        line += decoder.end()
        if (line && !truncated) appendChunk(Buffer.from(line))
      })
    }

    const timeoutMs = Math.max(1, auto.timeout_sec) * 1000
    const timeoutHandle = setTimeout(() => {
      stateEntry.timedOut = true
      appendChunk(Buffer.from(`\n[aetherd] Execution exceeded timeout (${auto.timeout_sec}s). Terminating process group -${pid}...\n`))
      if (pid > 0) void killProcessGroup(pid, 3000)
    }, timeoutMs)

    child.once('error', () => {
      appendChunk(Buffer.from('执行器启动或通信失败，请检查本地命令。\n'))
    })

    child.once('close', (code) => {
      clearTimeout(timeoutHandle)
      this.activeProcesses.delete(runId)
      removeConfig()
      const latestTask = this.store.getTask(task.id)
      let finalStatus: AutomationRunRecord['status']
      if (stateEntry.stopped) {
        finalStatus = 'stopped'
      } else if (stateEntry.timedOut) {
        finalStatus = 'timed_out'
      } else if (code === 0 && latestTask?.status === 'needs_you') {
        finalStatus = 'paused_needs_you'
      } else if (code === 0 && latestTask?.status === 'completed') {
        const verdict = this.describeRun(this.store.getAutomationRun(runId)!).verification
        finalStatus = verdict === 'checked' || verdict === 'human' ? 'succeeded' : 'unverified'
      } else if (code === 0) {
        finalStatus = 'incomplete'
      } else {
        finalStatus = 'failed'
      }

      if (['stopped', 'failed', 'interrupted', 'timed_out', 'incomplete'].includes(finalStatus)) {
        this.releaseTask(task.id, finalStatus)
      }
      const updated = this.store.updateAutomationRun(runId, {
        status: finalStatus,
        exit_code: code ?? -1,
        finished_at: nowIso(),
      })
      this.onEvent?.('automation:updated', { automation_id: auto.id, run: updated })
    })

    const latestRun = this.store.getAutomationRun(runId)!
    this.onEvent?.('automation:updated', { automation_id: auto.id, run: latestRun })
    return latestRun
  }

  handleHeadlessTaskApproved(task: TaskRecord): void {
    if (!task.source.startsWith('cron:')) return
    const autoId = task.source.slice('cron:'.length)
    if (!this.config.permissions.allow_headless || !this.store.getAutomation(autoId)?.enabled) return
    void this.triggerAutomation(autoId, 'resume', task.id).catch(() =>
      this.onEvent?.('automation:updated', { automation_id: autoId, error: '等待手动接手' }))
  }

  readRunLogs(runId: string): string {
    const run = this.store.getAutomationRun(runId)
    if (!run || !/^run_[\w-]+$/.test(run.id) || run.log_path !== join(this.paths.runsLogDir, run.id + '.log') ||
        !existsSync(run.log_path)) return ''
    return this.store.redactor.redact(readFileSync(run.log_path, 'utf8')).slice(-128_000)
  }

  private updateAutomationTimestamps(auto: AutomationRecord): void {
    this.store.upsertAutomation({
      ...auto,
      last_run_at: nowIso(),
      next_run_at: computeNextCronIso(auto.cron_expr),
    })
  }
}
