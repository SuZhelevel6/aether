import { copyFileSync, existsSync, readdirSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanLogArchives } from './assets/log-scanner.js'
import { scanSessionArchives } from './assets/session-scanner.js'
import { AutomationScheduler } from './automation/spawner.js'
import { loadOrCreateConfig, resolveAetherPaths } from './config.js'
import { AetherStore } from './db/store.js'
import { DemoSessions } from './demo.js'
import { WorkflowEngine } from './graph/engine.js'
import { GraphConfigLoader } from './graph/loader.js'
import { createAetherHttpServer } from './http/router.js'
import { SseBus } from './http/sse.js'
import { LocalAccess, assertLoopback } from './security/access.js'
import { SecretRedactor } from './security/redactor.js'
import { SerialWriteQueue } from './sync/write-queue.js'
import { VaultSyncEngine } from './vault/watcher.js'
import { reconcileWritebacks, RejectionsManager } from './vault/writeback.js'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(HERE, '..', '..')

export function seedDefaultConfigsIfEmpty(workflowsDir: string, baselinesDir: string): void {
  const seedWfDir = join(REPO_ROOT, 'seeds', 'workflows')
  const seedBlDir = join(REPO_ROOT, 'seeds', 'baselines')

  if (existsSync(seedWfDir) && readdirSync(workflowsDir).filter((f) => f.endsWith('.yaml')).length === 0) {
    for (const f of readdirSync(seedWfDir).filter((n) => n.endsWith('.yaml') && !n.endsWith('.local.yaml'))) {
      copyFileSync(join(seedWfDir, f), join(workflowsDir, f))
    }
  }
  if (existsSync(seedBlDir) && readdirSync(baselinesDir).filter((f) => f.endsWith('.yaml')).length === 0) {
    for (const f of readdirSync(seedBlDir).filter((n) => n.endsWith('.yaml') && !n.endsWith('.local.yaml'))) {
      copyFileSync(join(seedBlDir, f), join(baselinesDir, f))
    }
  }
}

export interface RunningDaemon {
  port: number
  host: string
  baseUrl: string
  issuePairing: () => string
  store: AetherStore
  shutdown: () => Promise<void>
}

export async function startAetherDaemon(opts?: {
  aetherHome?: string
  portOverride?: number
  vaultOverride?: string
  enableWatchers?: boolean
  enableCron?: boolean
  enableInitialAssetScan?: boolean
}): Promise<RunningDaemon> {
  const startedAtMs = Date.now()
  const paths = resolveAetherPaths(opts?.aetherHome)
  const writeQueue = new SerialWriteQueue(1500)
  const config = await loadOrCreateConfig(paths, writeQueue, opts?.vaultOverride)
  if (opts?.portOverride !== undefined) {
    config.server.port = opts.portOverride
  }

  assertLoopback(config.server.host)
  seedDefaultConfigsIfEmpty(paths.workflowsDir, paths.baselinesDir)

  const redactor = new SecretRedactor()
  const store = new AetherStore(paths.dbPath, redactor)
  const access = new LocalAccess(paths.homeDir, store)
  const sse = new SseBus(store.latestEventSeq(), 500)

  const loader = new GraphConfigLoader(paths, store, writeQueue, (payload) => {
    if (payload.kind === 'baseline') scanLogArchives(store)
    sse.emit('graph:updated', payload)
  })
  loader.syncAllFromDisk()

  const rejections = new RejectionsManager(paths.rejectionsPath, store, writeQueue)
  rejections.syncFromDisk()

  store.memory.configure(config.vaults)
  reconcileWritebacks(store, config.vaults)
  const vaultSync = new VaultSyncEngine(config.vaults, store, writeQueue, (payload) => {
    sse.emit('vault:synced', payload)
  })
  vaultSync.syncAllVaults()

  // Initial lightweight asset scan (deferred after server listen unless disabled in unit tests)
  let closed = false
  if (opts?.enableInitialAssetScan !== false) {
    setTimeout(() => {
      if (closed) return
      try {
        scanLogArchives(store)
        scanSessionArchives(store, config.session_archives)
      } catch {
        // non-fatal on startup
      }
    }, 50).unref()
  }

  let effectiveBaseUrl = `http://${config.server.host}:${config.server.port}`
  let schedulerRef: AutomationScheduler | null = null

  const engine = new WorkflowEngine(
    store,
    effectiveBaseUrl,
    (task, eventSeq) => {
      sse.emit('task:updated', { task_id: task.id, status: task.status }, eventSeq)
    },
    (readyTask) => {
      schedulerRef?.handleHeadlessTaskApproved(readyTask)
    },
    config.permissions,
  )

  engine.reconcileInterruptedChecks()
  const scheduler = new AutomationScheduler(
    config,
    paths,
    store,
    engine,
    `${effectiveBaseUrl}/mcp`,
    (type, payload) => {
      sse.emit(type, payload)
    },
  )
  schedulerRef = scheduler
  scheduler.reconcileOrphanRunsOnStartup()
  scheduler.ensureDefaultAutomationsSeeded()

  const webDistDir = join(REPO_ROOT, 'dist', 'web')
  const demos = new DemoSessions()
  const server = createAetherHttpServer({
    shutdown: () => { void shutdown() },
    demos,
    access,
    config,
    paths,
    webDistDir,
    startedAtMs,
    store,
    writeQueue,
    sse,
    loader,
    vaultSync,
    rejections,
    engine,
    scheduler,
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(config.server.port, config.server.host, () => {
      server.removeListener('error', rejectListen)
      resolveListen()
    })
  })

  const addr = server.address() as AddressInfo
  const actualPort = addr.port
  effectiveBaseUrl = `http://${config.server.host}:${actualPort}`

  engine.baseUrl = effectiveBaseUrl
  scheduler.mcpHttpUrl = effectiveBaseUrl + '/mcp'
  if (opts?.enableWatchers !== false) {
    loader.startWatching()
    vaultSync.startWatching()
  }
  if (opts?.enableCron !== false) {
    scheduler.startCronLoop()
  }

  const shutdown = async () => {
    if (closed) return
    closed = true
    demos.close()
    loader.stopWatching()
    vaultSync.stopWatching()
    await scheduler.shutdownAllRunners()
    sse.closeAll()
    server.closeAllConnections()
    await new Promise<void>((resClose) => server.close(() => resClose()))
    store.close()
  }

  return {
    port: actualPort,
    host: config.server.host,
    baseUrl: effectiveBaseUrl,
    issuePairing: () => access.issuePairing(),
    store,
    shutdown,
  }
}
