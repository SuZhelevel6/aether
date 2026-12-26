import { type ChildProcess, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
  private lastCheckedMinuteKey = ''
  private activeProcesses = new Map<string, { proc: ChildProcess; pid: number; timedOut: boolean }>()

  constructor(
    private readonly config: AetherConfig,
    private readonly paths: AetherPaths,
    private readonly store: AetherStore,
    private readonly engine: WorkflowEngine,
    private readonly mcpHttpUrl: string,
    private readonly onEvent?: (type: 'automation:updated' | 'automation:log', payload: Record<string, unknown>) => void,
  ) {}

  /**
   * Startup Reconciliation: marks any stale 'running' runs whose PID vanished as 'interrupted'.
   */
  reconcileOrphanRunsOnStartup(): number {
    mkdirSync(this.paths.runsLogDir, { recursive: true })
    const runs = this.store.listAutomationRuns(undefined, 200)
    let reconciled = 0

    for (const run of runs) {
      if (run.status !== 'running') continue
      if (!run.pid || !isProcessAlive(run.pid)) {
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
        if (run.task_id) {
          const task = this.store.getTask(run.task_id)
          if (task && task.status === 'running') {
            this.store.transitionTaskAtomically({
              taskId: task.id,
              expectedRevision: task.revision,
              status: 'ready',
              waitReason: null,
              eventType: 'note_added',
              eventPayload: { text: '守护进程重启对账：前序无头进程已中断，任务重置为就绪可续跑', abandoned: false },
              actor: 'system',
            })
          }
        }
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

  startCronLoop(): void {
    this.stopCronLoop()
    this.cronTimer = setInterval(() => {
      const now = new Date()
      const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`
      if (minuteKey === this.lastCheckedMinuteKey) return
      this.lastCheckedMinuteKey = minuteKey

      for (const auto of this.store.listAutomations()) {
        if (!auto.enabled || !auto.cron_expr) continue
        try {
          const parsed = parseCronExpression(auto.cron_expr)
          if (matchesCron(parsed, now)) {
            void this.triggerAutomation(auto.id, 'cron')
          }
        } catch {
          // ignore invalid cron expression at tick
        }
      }
    }, 15_000)
  }

  stopCronLoop(): void {
    if (this.cronTimer) {
      clearInterval(this.cronTimer)
      this.cronTimer = null
    }
  }

  async shutdownAllRunners(): Promise<void> {
    this.stopCronLoop()
    const entries = [...this.activeProcesses.values()]
    await Promise.all(entries.map((e) => killProcessGroup(e.pid, 2000)))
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

    mkdirSync(this.paths.runsLogDir, { recursive: true })
    const runId = genId('run')
    const logPath = join(this.paths.runsLogDir, `${runId}.log`)
    const now = nowIso()

    // Single-flight overlap guard (allow_overlap = false by default)
    if (!auto.allow_overlap && triggerSource !== 'resume') {
      const activeRuns = this.store
        .listAutomationRuns(auto.id, 10)
        .filter((r) => r.status === 'running' && r.pid && isProcessAlive(r.pid))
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

    let task: TaskRecord
    let initialPrompt: string

    if (existingTaskId) {
      const resumed = this.engine.getNextBrief(existingTaskId)
      task = resumed.task
      initialPrompt = `请调用 aether_next(task_id: "${task.id}") 继续执行已获人工放行的任务，严格遵循返回的节点简报完成后续节点。\n\n${resumed.brief?.markdown ?? ''}`
    } else {
      const started = this.engine.startTask({
        title: `[Auto] ${auto.name}`,
        workflowId: auto.workflow_id,
        baselineId: auto.baseline_id ?? undefined,
        inputs: auto.inputs,
        policy: auto.policy,
        source: `cron:${auto.id}`,
      })
      task = started.task

      if (started.gated) {
        writeFileSync(
          logPath,
          `[${now}] Task ${task.id} immediately gated by non-destructive policy at entry node. Waiting in Needs You.\n`,
          'utf8',
        )
        const pausedRun = this.store.insertAutomationRun({
          id: runId,
          automation_id: auto.id,
          task_id: task.id,
          status: 'paused_needs_you',
          pid: null,
          exit_code: 0,
          log_path: logPath,
          started_at: now,
          finished_at: now,
        })
        this.updateAutomationTimestamps(auto)
        this.onEvent?.('automation:updated', { automation_id: auto.id, run: pausedRun })
        return pausedRun
      }

      initialPrompt = [
        `你正在以无人值守模式 (${auto.policy}) 执行 Aether 任务 \`${task.id}\`。`,
        auto.prompt_override ? `补充指令：${auto.prompt_override}` : '',
        `请按下方首节点简报执行，每步完成后调用 \`aether_step_done(task_id: "${task.id}", ...)\`，若返回 \`needs_you\` 则立即停止并退出。`,
        '',
        started.brief?.markdown ?? '',
      ]
        .filter(Boolean)
        .join('\n')
    }

    // Write temporary MCP config JSON so claude -p --mcp-config can mount Aether seamlessly
    const mcpConfigPath = join(this.paths.homeDir, 'headless-mcp.json')
    writeFileSync(
      mcpConfigPath,
      JSON.stringify(
        {
          mcpServers: {
            aether: {
              url: this.mcpHttpUrl,
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    const runnerTpl =
      this.config.headless_runners.runners[auto.runner_id] ??
      this.config.headless_runners.runners[this.config.headless_runners.default] ?? {
        command: auto.runner_id,
        args: ['{{prompt}}'],
      }

    const interpolatedArgs = runnerTpl.args.map((arg) =>
      arg
        .replace(/\{\{\s*prompt\s*\}\}/g, initialPrompt)
        .replace(/\{\{\s*mcp_config_path\s*\}\}/g, mcpConfigPath)
        .replace(/\{\{\s*task_id\s*\}\}/g, task.id),
    )

    writeFileSync(
      logPath,
      `[${now}] Starting automation "${auto.name}" (run=${runId}, task=${task.id}, runner=${runnerTpl.command})\n`,
      'utf8',
    )

    const runRec = this.store.insertAutomationRun({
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
          ...process.env,
          ...(runnerTpl.env ?? {}),
          AETHER_TASK_ID: task.id,
          AETHER_MCP_URL: this.mcpHttpUrl,
        },
      })
    } catch (err) {
      const msg = `[${nowIso()}] Failed to spawn "${runnerTpl.command}": ${(err as Error).message}\n`
      appendFileSync(logPath, this.store.redactor.redact(msg), 'utf8')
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
    const stateEntry = { proc: child, pid, timedOut: false }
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

    child.stdout?.on('data', appendChunk)
    child.stderr?.on('data', appendChunk)

    const timeoutMs = Math.max(1, auto.timeout_sec) * 1000
    const timeoutHandle = setTimeout(() => {
      stateEntry.timedOut = true
      appendChunk(Buffer.from(`\n[aetherd] Execution exceeded timeout (${auto.timeout_sec}s). Terminating process group -${pid}...\n`))
      void killProcessGroup(pid, 3000)
    }, timeoutMs)

    child.on('error', (err) => {
      clearTimeout(timeoutHandle)
      this.activeProcesses.delete(runId)
      appendChunk(Buffer.from(`\n[aetherd] Process error: ${err.message}\n`))
      const updated = this.store.updateAutomationRun(runId, {
        status: 'failed',
        exit_code: -1,
        finished_at: nowIso(),
      })
      this.onEvent?.('automation:updated', { automation_id: auto.id, run: updated })
    })

    child.on('close', (code) => {
      clearTimeout(timeoutHandle)
      this.activeProcesses.delete(runId)

      const latestTask = this.store.getTask(task.id)
      let finalStatus: AutomationRunRecord['status']
      if (stateEntry.timedOut) {
        finalStatus = 'timed_out'
      } else if (latestTask?.status === 'needs_you') {
        finalStatus = 'paused_needs_you'
      } else if (code === 0) {
        finalStatus = 'succeeded'
      } else {
        finalStatus = 'failed'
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
    if (!this.store.getAutomation(autoId)) return
    void this.triggerAutomation(autoId, 'resume', task.id)
  }

  readRunLogs(runId: string): string {
    const run = this.store.getAutomationRun(runId)
    if (!run || !existsSync(run.log_path)) return ''
    return readFileSync(run.log_path, 'utf8')
  }

  private updateAutomationTimestamps(auto: AutomationRecord): void {
    this.store.upsertAutomation({
      ...auto,
      last_run_at: nowIso(),
      next_run_at: computeNextCronIso(auto.cron_expr),
    })
  }
}
