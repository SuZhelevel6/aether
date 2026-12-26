#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureAetherDirs, loadOrCreateConfig, resolveAetherPaths } from './config.js'
import { REPO_ROOT, seedDefaultConfigsIfEmpty, startAetherDaemon } from './daemon.js'
import { ensureDaemonRunningWithLock, runStdioMcpProxy } from './mcp/stdio-proxy.js'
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
    },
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
  const paths = resolveAetherPaths(parseFlag(rest, '--home'))
  ensureAetherDirs(paths)
  const writeQueue = new SerialWriteQueue()
  const config = await loadOrCreateConfig(paths, writeQueue, parseFlag(rest, '--vault'))
  const baseUrl = `http://${config.server.host}:${config.server.port}`

  if (subcmd === 'serve') {
    const daemon = await startAetherDaemon({
      aetherHome: paths.homeDir,
      portOverride: parseFlag(rest, '--port') ? Number(parseFlag(rest, '--port')) : undefined,
    })
    console.log(`[aetherd] Listening on ${daemon.baseUrl} (AETHER_HOME=${paths.homeDir})`)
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
    const noLaunchd = rest.includes('--no-launchd')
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
    if (plistPath) console.log(`  自启服务 : ${plistPath}`)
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

  if (subcmd === 'connect') {
    const target = rest[0]
    if (target === 'cursor') {
      const mcpJsonPath = join(homedir(), '.cursor', 'mcp.json')
      mkdirSync(dirname(mcpJsonPath), { recursive: true })
      let current: { mcpServers?: Record<string, unknown> } = { mcpServers: {} }
      if (existsSync(mcpJsonPath)) {
        try {
          current = JSON.parse(readFileSync(mcpJsonPath, 'utf8'))
        } catch {
          current = { mcpServers: {} }
        }
      }
      current.mcpServers = current.mcpServers ?? {}
      const builtCli = join(REPO_ROOT, 'dist', 'server', 'cli.js')
      current.mcpServers.aether = existsSync(builtCli)
        ? {
            command: process.execPath,
            args: [builtCli, 'mcp'],
          }
        : {
            url: `${baseUrl}/mcp`,
          }
      writeFileSync(mcpJsonPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8')
      console.log(`已将 Aether 注入 Cursor MCP 配置: ${mcpJsonPath}`)
      return
    }

    if (target === 'dsh') {
      const profile = parseFlag(rest, '--profile') ?? 'default'
      const dshDir = join(homedir(), '.dsh', 'profiles', profile)
      mkdirSync(dshDir, { recursive: true })
      const overlayPath = join(dshDir, 'aether.overlay.yml')
      const pluginDir = join(REPO_ROOT, 'plugins', 'dsh-plugin')
      const overlayYaml = `# Generated by aether connect dsh\n- insert:\n    - id: aether\n      name: "${pluginDir}"\n      config:\n        endpoint: "${baseUrl}"\n`
      writeFileSync(overlayPath, overlayYaml, 'utf8')
      console.log(`已写入 DSH Cordis 插件配置层: ${overlayPath}`)
      return
    }

    throw new Error(`未知宿主目标 "${target ?? ''}"，支持: aether connect cursor | aether connect dsh`)
  }

  if (subcmd === 'approve') {
    const id = rest[0]
    if (!id) throw new Error('用法: aether approve <tsk_xxx | prop_xxx> [--note "..."]')
    const note = parseFlag(rest, '--note')
    await ensureDaemonRunningWithLock({ paths, baseUrl })
    if (id.startsWith('prop_')) {
      const res = await callLocalApi(baseUrl, 'POST', `/api/proposals/${id}/approve`, {})
      console.log(`已批准经验提案 ${id} 并回写至本地 Markdown:`, res.absPath)
    } else {
      const res = await callLocalApi(baseUrl, 'POST', `/api/tasks/${id}/approve`, { note })
      console.log(`已放行任务 ${id}:`, (res.task as { status: string }).status)
    }
    return
  }

  if (subcmd === 'reject') {
    const id = rest[0]
    const reason = parseFlag(rest, '--reason') ?? '人工打回'
    const scope = parseFlag(rest, '--scope') ?? 'workflow_node'
    if (!id) throw new Error('用法: aether reject <tsk_xxx | prop_xxx> --reason "..." [--scope workflow_node|baseline|global]')
    await ensureDaemonRunningWithLock({ paths, baseUrl })
    if (id.startsWith('prop_')) {
      const res = await callLocalApi(baseUrl, 'POST', `/api/proposals/${id}/reject`, { reason, scope })
      console.log(`已打回提案 ${id} 并沉淀为拒绝记忆:`, (res.rejection as { id: string }).id)
    } else {
      const res = await callLocalApi(baseUrl, 'POST', `/api/tasks/${id}/reject`, { reason })
      console.log(`已打回任务 ${id} 重做当前节点:`, (res.task as { current_node_id: string }).current_node_id)
    }
    return
  }

  console.log(`Aether CLI v1.0.0 — 个人研发跨宿主流程编排与知识进化引擎
用法:
  aether init [--vault <path>]       初始化配置、种子母图并启动后台守护进程
  aether serve [--port 7520]         前台运行 aetherd 守护进程
  aether status                      查看守护进程、任务队列与知识库状态
  aether mcp                         启动薄 stdio MCP 桥接代理（自动按需唤醒守护进程）
  aether connect cursor              一键配置 ~/.cursor/mcp.json
  aether connect dsh [--profile ..]  一键生成 DeepSeek Harness 插件配置
  aether approve <tsk_id | prop_id>  终端物理放行任务门禁或批准经验入库
  aether reject <id> --reason "..."  打回任务门禁或将提案转入拒绝记忆
`)
}

main().catch((err) => {
  console.error(`[aether] Error: ${(err as Error).message}`)
  process.exit(1)
})
