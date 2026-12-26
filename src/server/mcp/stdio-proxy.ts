import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { localKey } from '../security/access.js'
import { isProcessAlive } from '../automation/spawner.js'
import type { AetherPaths } from '../config.js'

async function checkDaemonHealthy(baseUrl: string): Promise<boolean> {
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 1200)
    const res = await fetch(`${baseUrl}/api/health`, { signal: ctrl.signal })
    clearTimeout(timer)
    return res.ok
  } catch {
    return false
  }
}

/**
 * Coordinates cold-start spawning across multiple concurrent `aether mcp` stdio processes
 * using an atomic O_CREAT | O_EXCL lockfile (~/.aether/aetherd.lock).
 */
export async function ensureDaemonRunningWithLock(params: {
  paths: AetherPaths
  baseUrl: string
  spawnDaemonFn?: () => void
  timeoutMs?: number
}): Promise<void> {
  const { paths, baseUrl, spawnDaemonFn, timeoutMs = 10_000 } = params
  if (await checkDaemonHealthy(baseUrl)) return

  mkdirSync(paths.homeDir, { recursive: true })
  const lockPath = paths.lockPath
  let acquiredLock = false

  // Clean up stale lockfile if holder PID is dead or lock is older than 20s
  if (existsSync(lockPath)) {
    try {
      const st = statSync(lockPath)
      const raw = readFileSync(lockPath, 'utf8').trim()
      const holderPid = Number(raw.split(':')[0])
      const isStale = Date.now() - st.mtimeMs > 20_000 || (holderPid > 0 && !isProcessAlive(holderPid))
      if (isStale) {
        unlinkSync(lockPath)
      }
    } catch {
      // ignore race if already unlinked
    }
  }

  try {
    const fd = openSync(lockPath, 'wx', 0o644)
    const payload = Buffer.from(`${process.pid}:${Date.now()}\n`, 'utf8')
    writeSync(fd, payload, 0, payload.length)
    closeSync(fd)
    acquiredLock = true
  } catch {
    acquiredLock = false
  }

  try {
    if (acquiredLock) {
      if (spawnDaemonFn) {
        spawnDaemonFn()
      } else {
        const cliScript = process.argv[1]
        const logFile = openSync(`${paths.logsDir}/aetherd.log`, 'a')
        const runtime = cliScript.endsWith('.ts') ? ['--import', 'tsx'] : []
        const port = new URL(baseUrl).port || '80'
        const child = spawn(process.execPath, [...runtime, cliScript, 'serve', '--port', port], {
          detached: true,
          stdio: ['ignore', logFile, logFile],
          env: { ...process.env, AETHER_HOME: paths.homeDir },
        })
        child.unref()
        closeSync(logFile)
      }
    }

    // Poll until /api/health responds ok
    const deadline = Date.now() + timeoutMs
    let delay = 80
    while (Date.now() < deadline) {
      if (await checkDaemonHealthy(baseUrl)) return
      await new Promise((r) => setTimeout(r, delay))
      delay = Math.min(300, Math.round(delay * 1.25))
    }

    throw new Error(`Timed out waiting for aetherd to start at ${baseUrl}`)
  } finally {
    if (acquiredLock) {
      try {
        unlinkSync(lockPath)
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Thin stdio MCP proxy forwarding newline-delimited JSON-RPC messages over HTTP POST /mcp.
 */
export async function runStdioMcpProxy(paths: AetherPaths, baseUrl: string): Promise<void> {
  await ensureDaemonRunningWithLock({ paths, baseUrl })

  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })

  for await (const line of rl) {
    const trimmed = line.trim()
    if (!trimmed) continue

    try {
      await ensureDaemonRunningWithLock({ paths, baseUrl })
      const res = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer ' + localKey(paths.homeDir, 'mcp'),
        },
        redirect: 'error',
        body: trimmed,
      })

      const text = await res.text()
      if (text.trim()) {
        // Handle both direct JSON response and potential SSE data lines
        if (res.headers.get('content-type')?.includes('text/event-stream')) {
          for (const sseLine of text.split(/\r?\n/)) {
            if (sseLine.startsWith('data:')) {
              const payload = sseLine.slice(5).trim()
              if (payload) process.stdout.write(`${payload}\n`)
            }
          }
        } else {
          process.stdout.write(`${text.trim()}\n`)
        }
      }
    } catch (err) {
      try {
        const reqObj = JSON.parse(trimmed) as { id?: unknown }
        if (reqObj.id !== undefined) {
          const errResp = {
            jsonrpc: '2.0',
            id: reqObj.id,
            error: {
              code: -32603,
              message: `Aether proxy error: ${(err as Error).message}`,
            },
          }
          process.stdout.write(`${JSON.stringify(errResp)}\n`)
        }
      } catch {
        // notification or unparseable input
      }
    }
  }
}
