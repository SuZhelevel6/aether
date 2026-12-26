#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type { DecisionTicket, TaskRecord } from '../shared/types.js'
import { ensureAetherDirs, loadOrCreateConfig, resolveAetherPaths } from './config.js'
import { REPO_ROOT, seedDefaultConfigsIfEmpty, startAetherDaemon } from './daemon.js'
import { ensureDaemonRunningWithLock, runStdioMcpProxy } from './mcp/stdio-proxy.js'
import { localKey, assertLoopback } from './security/access.js'
import { BACKUP_RETENTION_MS } from './vault/writeback.js'
import { SerialWriteQueue } from './sync/write-queue.js'

const CLI_FILE = resolve(fileURLToPath(import.meta.url))

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1]
  return undefined
}

async function callLocalApi(
  baseUrl: string,
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-aether-cli': '1',
      authorization: 'Bearer ' + localKey(resolveAetherPaths(parseFlag(process.argv.slice(3), '--home')).homeDir, 'cli'),
    },
    redirect: 'error',
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = (await res.json()) as Record<string, unknown>
  if (!res.ok) {
    const errMsg = (json.error as { message?: string } | undefined)?.message ?? JSON.stringify(json)
    throw new Error(errMsg)
  }
  return json
}

function writeMacLaunchAgent(paths: ReturnType<typeof resolveAetherPaths>): string | null {
  if (process.platform !== 'darwin') return null
  const launchAgentsDir = join(homedir(), 'Library', 'LaunchAgents')
  mkdirSync(launchAgentsDir, { recursive: true })
  const plistPath = join(launchAgentsDir, 'com.aether.daemon.plist')
  const builtCli = join(REPO_ROOT, 'dist', 'server', 'cli.js')
  const entryScript = existsSync(builtCli) ? builtCli : CLI_FILE

  const plistXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.aether.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>${process.execPath}</string>
    <string>${entryScript}</string>
    <string>serve</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${join(paths.logsDir, 'aetherd.log')}</string>
  <key>StandardErrorPath</key>
  <string>${join(paths.logsDir, 'aetherd.log')}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${process.env.PATH ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'}</string>
    <key>AETHER_HOME</key>
    <string>${paths.homeDir}</string>
  </dict>
</dict>
</plist>
`
  writeFileSync(plistPath, plistXml, 'utf8')
  return plistPath
}

async function main(): Promise<void> {
  const [, , subcmd = 'help', ...rest] = process.argv
  if (subcmd === 'demo') {
    const dir = mkdtempSync(join(tmpdir(), 'aether-demo-'))
    try {
      const demo = await startAetherDaemon({
        aetherHome: dir, portOverride: 0, enableCron: false, enableInitialAssetScan: false, enableWatchers: false,
      })
      console.log('一次性本机演示入口（2 分钟内有效），请勿分享')
      console.log(demo.baseUrl + '/#pair=' + demo.issuePairing())
      console.log('Ctrl+C 退出并清理临时数据。')
      await new Promise<void>(done => {
        process.once('SIGINT', () => done())
        process.once('SIGTERM', () => done())
      })
      await demo.shutdown()
    } finally { rmSync(dir, { recursive: true, force: true }) }
    return
  }
  const paths = resolveAetherPaths(parseFlag(rest, '--home'))
  if (subcmd === 'doctor') {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec("CREATE VIRTUAL TABLE probe USING fts5(content, tokenize='unicode61')")
      const report = {
        node: process.versions.node, platform: process.platform, architecture: process.arch,
        sqlite: db.prepare('SELECT sqlite_version() AS v').get()?.v, fts5: true,
        dashboard: existsSync(join(REPO_ROOT, 'dist/web/index.html')),
        templates: existsSync(join(REPO_ROOT, 'seeds/workflows/wf_review.yaml')),
        initialized: existsSync(paths.configPath),
      }
      console.log(JSON.stringify(report, null, 2))
      if (!report.dashboard || !report.templates) process.exitCode = 1
    } finally { db.close() }
    return
  }
  if (subcmd === 'backup') {
    const out = parseFlag(rest, '--out')
    if (!rest[0]?.startsWith('prop_') || !out) throw new Error('用法: aether backup <prop_id> --out <新文件>')
    const db = new DatabaseSync(paths.dbPath, { readOnly: true })
    try {
      const row = db.prepare(`SELECT backup FROM writeback_journal j JOIN memory_proposals p ON j.proposal_id = p.id
        WHERE proposal_id = ? AND (p.status = 'pending' OR j.created_at >= ?)`)
        .get(rest[0], Date.now() - BACKUP_RETENTION_MS)
      if (typeof row?.backup !== 'string') throw new Error('没有可导出的原文备份。')
      writeFileSync(out, row.backup, { flag: 'wx', mode: 0o600 })
      console.log('原文已导出到新文件', out)
    } finally { db.close() }
    return
  }
  if (subcmd === 'help' || subcmd === '--help' || subcmd === '-h') return help()
  ensureAetherDirs(paths)
  const writeQueue = new SerialWriteQueue()
  const config = await loadOrCreateConfig(paths, writeQueue, parseFlag(rest, '--vault'))
  assertLoopback(config.server.host)
  const port = Number(parseFlag(rest, '--port') ?? config.server.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口应在 1 到 65535 之间。')
  const baseUrl = 'http://' + config.server.host + ':' + port

  if (subcmd === 'serve') {
    const daemon = await startAetherDaemon({
      aetherHome: paths.homeDir,
      portOverride: parseFlag(rest, '--port') ? Number(parseFlag(rest, '--port')) : undefined,
    })
    console.log(`[aetherd] Listening on ${daemon.baseUrl} (AETHER_HOME=${paths.homeDir})`)
    if (process.stdout.isTTY) console.log('工作台一次性入口（2 分钟）', daemon.baseUrl + '/#pair=' + daemon.issuePairing())
    const onSignal = () => {
      void daemon.shutdown().then(() => process.exit(0))
    }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
    return
  }

  if (subcmd === 'mcp') {
    await runStdioMcpProxy(paths, baseUrl)
    return
  }

  if (subcmd === 'init') {
    seedDefaultConfigsIfEmpty(paths.workflowsDir, paths.baselinesDir)
    const noLaunchd = !rest.includes('--launchd') || rest.includes('--no-launchd')
    let plistPath: string | null = null
    if (!noLaunchd) {
      plistPath = writeMacLaunchAgent(paths)
      if (plistPath) {
        try {
          execFileSync('launchctl', ['unload', plistPath], { stdio: 'ignore' })
        } catch {
          // ignore
        }
        try {
          execFileSync('launchctl', ['load', plistPath], { stdio: 'ignore' })
        } catch {
          // fallback to direct background start below
        }
      }
    }
    await ensureDaemonRunningWithLock({ paths, baseUrl })
    console.log(`Aether 初始化完成:`)
    console.log(`  数据目录 : ${paths.homeDir}`)
    console.log(`  工作台   : ${baseUrl}`)
    console.log(`  知识库   : ${config.vaults.map((v) => v.root_path).join(', ')}`)
    console.log('运行 aether pair 获取一次性工作台链接。')
    if (plistPath) console.log(`  自启服务 : ${plistPath}`)
    return
  }

  if (subcmd === 'pair') {
    await ensureDaemonRunningWithLock({ paths, baseUrl })
    const { code } = await callLocalApi(baseUrl, 'POST', '/api/pair')
    console.log('配对入口仅可使用一次（2 分钟内有效），请勿分享。')
    console.log(baseUrl + '/#pair=' + code)
    return
  }

  if (subcmd === 'stop') {
    await callLocalApi(baseUrl, 'POST', '/api/shutdown')
    console.log('已请求停止本机服务。')
    return
  }

  if (subcmd === 'status') {
    try {
      const ov = await callLocalApi(baseUrl, 'GET', '/api/overview')
      const counts = ov.counts as Record<string, number>
      console.log(`aetherd 在线 (${baseUrl}, uptime=${ov.uptime_sec}s, seq=${ov.event_seq})`)
      console.log(
        `任务队列 : Needs You=${counts.needs_you_tasks} | Ready=${counts.ready_tasks} | Running=${counts.running_tasks} | Blocked=${counts.blocked_tasks}`,
      )
      console.log(
        `知识与图 : 母图=${counts.workflows} | 基线=${counts.baselines} | 文档=${counts.kb_documents} (${counts.kb_chunks} 章节) | 待审经验=${counts.pending_proposals}`,
      )
    } catch {
      console.log(`aetherd 当前未运行 (${baseUrl})。可执行 "aether init" 或 "aether serve" 启动。`)
      process.exitCode = 1
    }
    return
  }

  if (subcmd === 'connect' || subcmd === 'disconnect') {
    const target = rest[0]
    const remove = subcmd === 'disconnect'
    const preview = !rest.includes('--apply')
    const entry = join(REPO_ROOT, 'dist/server/cli.js')
    if (target === 'cursor') {
      const path = join(homedir(), '.cursor', 'mcp.json')
      const current = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
      if (!current || typeof current !== 'object' || Array.isArray(current)) throw new Error('无法解析 Cursor 配置。')
      current.mcpServers ??= {}
      if (typeof current.mcpServers !== 'object' || Array.isArray(current.mcpServers)) throw new Error('现有配置无效。')
      const spec = { command: process.execPath, args: [entry, 'mcp', '--home', paths.homeDir] }
      const existing = current.mcpServers.aether
      if (existing && JSON.stringify(existing) !== JSON.stringify(spec)) throw new Error('已有不同的 aether 配置，请先核对。')
      if (preview) {
        console.log('预览，未修改宿主。确认后追加 --apply。', remove ? '移除 aether' : JSON.stringify(spec, null, 2))
        return
      }
      if (remove) delete current.mcpServers.aether
      else current.mcpServers.aether = spec
      if ((remove && !existing) || (!remove && existing)) return
      await writeQueue.atomicWriteFile(path, JSON.stringify(current, null, 2) + '\n', 0o600)
      console.log('已更新 Cursor 中的 aether 条目。')
      return
    }
    if (target === 'dsh') {
      const profile = parseFlag(rest, '--profile') ?? 'default'
      if (!/^[\w-]+$/.test(profile)) throw new Error('无效的 profile。')
      const overlay = join(homedir(), '.dsh', 'profiles', profile, 'aether.overlay.yml')
      const plugin = join(REPO_ROOT, 'plugins', 'dsh-plugin')
      const text = '# Aether managed overlay\n- insert:\n    - id: aether\n      name: ' + JSON.stringify(plugin) +
        '\n      config:\n        endpoint: ' + JSON.stringify(baseUrl) + '\n        tokenFile: ' +
        JSON.stringify(join(paths.homeDir, '.access-mcp')) + '\n'
      if (existsSync(overlay) && readFileSync(overlay, 'utf8') !== text) throw new Error('已有其他内容，保留原配置。')
      if (preview) { console.log('预览，确认后追加 --apply。', remove ? '移除 Aether 配置层' : text); return }
      if (remove) rmSync(overlay, { force: true })
      else {
        if (!existsSync(join(plugin, 'dist/index.js'))) throw new Error('缺少 DSH 插件构建产物。')
        localKey(paths.homeDir, 'mcp')
        await writeQueue.atomicWriteFile(overlay, text, 0o600)
      }
      console.log('已更新 DSH 配置层。')
      return
    }
    throw new Error('支持 cursor 或 dsh。')
  }

  if (subcmd === 'approve' || subcmd === 'reject' || subcmd === 'unblock') {
    const id = rest[0]
    if (!/^(tsk|prop)_[\w-]+$/.test(id)) throw new Error('请指定任务或提案编号。')
    const proposal = id.startsWith('prop_')
    if (proposal && subcmd === 'unblock') throw new Error('只能解除任务阻塞。')
    const url = '/api/' + (proposal ? 'proposals/' : 'tasks/') + id
    const request_id = parseFlag(rest, '--review')
    const revision = parseFlag(rest, '--revision')
    const base = parseFlag(rest, '--base')
    const reason = parseFlag(rest, '--reason') ?? '人工打回'
    const scope = parseFlag(rest, '--scope') ?? 'workflow_node'
    const note = parseFlag(rest, '--note')
    await ensureDaemonRunningWithLock({ paths, baseUrl })
    if (!request_id) {
      const cmd = 'aether ' + subcmd + ' ' + id
      if (proposal && subcmd === 'approve') {
        const data = await callLocalApi(baseUrl, 'POST', url + '/preview', {})
        const preview = data.preview as { request_id: string; current_hash: string | null; unified_diff: string; writeback_mode: string }
        console.log(preview.unified_diff)
        if (preview.writeback_mode !== 'reviewed') throw new Error('当前仅可预览。')
        console.log('尚未写入。确认后执行', cmd, '--review', preview.request_id, '--base', preview.current_hash ?? 'absent')
      } else if (proposal) {
        const data = await callLocalApi(baseUrl, 'GET', url)
        console.log(JSON.stringify(data.proposal, null, 2))
        console.log('尚未打回。确认后执行', cmd, '--review', data.request_id, '--reason "打回理由" --scope', scope)
      } else {
        const data = await callLocalApi(baseUrl, 'GET', url)
        const task = data.task as TaskRecord
        const ticket = data.decision as DecisionTicket | null
        if (!ticket) throw new Error('没有可处理的审批，依赖阻塞时请先完成前置任务。')
        if ((task.pending?.kind === 'unblock') !== (subcmd === 'unblock')) throw new Error('操作与待决类型不符。')
        console.log(JSON.stringify({ title: task.title, node: task.current_node_id, attempt: task.attempt,
          review: task.pending, reason: task.wait_reason, checks: data.checks }, null, 2))
        console.log('尚未提交。确认后执行', cmd, '--review', ticket.request_id, '--revision', ticket.expected_revision)
      }
      if (parseFlag(rest, '--home')) console.log('再次执行时请保留原 --home 参数。')
      return
    }

    if (proposal && subcmd === 'approve' && !base) throw new Error('请提供预览中的 --base。')
    if (!proposal && !revision) throw new Error('请提供审阅时显示的 --revision。')
    const body = proposal
      ? subcmd === 'approve' ? { request_id, base_file_hash: base === 'absent' ? null : base } : { request_id, reason, scope }
      : { request_id, expected_revision: Number(revision), note, reason }
    const result = await callLocalApi(baseUrl, 'POST', url + '/' + subcmd, body)
    console.log('已记录决定', id, ((result.task ?? result.proposal) as { status: string }).status)
    return
  }

  throw new Error('未知命令，请运行 aether help。')
}

function help() {
  console.log(`Aether CLI v1.0.0 — 个人研发跨宿主流程编排与知识进化引擎
用法:
  aether demo                       临时演示，退出时清理
  aether doctor                     输出不含本地路径与正文的环境诊断
  aether stop                       停止服务
  aether pair                       获取工作台一次性配对链接\n  aether init [--vault <path>] [--launchd]       初始化配置、种子母图并启动后台守护进程
  aether serve [--port 7520]         前台运行 aetherd 守护进程
  aether status                      查看守护进程、任务队列与知识库状态
  aether mcp                         启动薄 stdio MCP 桥接代理（自动按需唤醒守护进程）
  aether connect cursor|dsh [--apply]    预览连接配置，确认后写入
  aether disconnect cursor|dsh [--apply] 预览移除配置，确认后移除
  aether approve <tsk_id | prop_id>  查看审批依据，按返回的审阅参数确认
  aether reject <id> --reason "..."  查看打回对象，按返回的审阅参数确认
  aether unblock <tsk_id>            审阅并解除外部条件阻塞
  aether backup <prop_id> --out 新文件  导出原文，不覆盖已有文件
`)
}

main().catch((err) => {
  console.error(`[aether] Error: ${(err as Error).message}`)
  process.exit(1)
})
