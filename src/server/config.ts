import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import YAML from 'yaml'
import { AetherConfigSchema, PermissionsSchema } from '../shared/schemas.js'
import type { AetherConfig } from '../shared/types.js'
import { SerialWriteQueue } from './sync/write-queue.js'

export interface AetherPaths {
  homeDir: string
  configPath: string
  workflowsDir: string
  baselinesDir: string
  rejectionsPath: string
  dbPath: string
  lockPath: string
  logsDir: string
  runsLogDir: string
}

export function resolveAetherPaths(customHome?: string): AetherPaths {
  const homeDir = resolve(customHome || process.env.AETHER_HOME || join(homedir(), '.aether'))
  return {
    homeDir,
    configPath: join(homeDir, 'config.yaml'),
    workflowsDir: join(homeDir, 'workflows'),
    baselinesDir: join(homeDir, 'baselines'),
    rejectionsPath: join(homeDir, 'rejections.yaml'),
    dbPath: join(homeDir, 'aether.sqlite'),
    lockPath: join(homeDir, 'aetherd.lock'),
    logsDir: join(homeDir, 'logs'),
    runsLogDir: join(homeDir, 'logs', 'runs'),
  }
}

export function ensureAetherDirs(paths: AetherPaths): void {
  mkdirSync(paths.homeDir, { recursive: true, mode: 0o700 })
  mkdirSync(paths.workflowsDir, { recursive: true, mode: 0o700 })
  mkdirSync(paths.baselinesDir, { recursive: true, mode: 0o700 })
  mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 })
  mkdirSync(paths.runsLogDir, { recursive: true, mode: 0o700 })
}

export function expandTilde(filePath: string): string {
  if (filePath === '~') return homedir()
  if (filePath.startsWith('~/')) return join(homedir(), filePath.slice(2))
  return resolve(filePath)
}

export function buildDefaultConfig(vaultPath?: string): AetherConfig {
  const defaultVaultRoot = expandTilde(vaultPath || join(resolveAetherPaths().homeDir, 'vault'))
  return {
    permissions: PermissionsSchema.parse({}),
    server: {
      host: '127.0.0.1',
      port: Number(process.env.AETHER_PORT || 7520),
    },
    vaults: [
      {
        id: 'main',
        name: '个人知识库 (Obsidian)',
        root_path: defaultVaultRoot,
        include_dirs: [],
        exclude_patterns: ['.git/**', '.obsidian/**', '**/*.excalidraw.md'],
      },
    ],
    session_archives: [],
    writeback_mode: 'reviewed',
    headless_runners: {
      default: 'claude',
      runners: {
        claude: {
          command: 'claude',
          args: ['-p', '{{prompt}}', '--mcp-config', '{{mcp_config_path}}'],
        },
        opencode: {
          command: 'opencode',
          args: ['run', '{{prompt}}'],
        },
        dsh: {
          command: 'dsh',
          args: ['run', '--prompt', '{{prompt}}'],
        },
      },
    },
  }
}

export async function loadOrCreateConfig(
  paths: AetherPaths,
  writeQueue: SerialWriteQueue,
  vaultOverride?: string,
): Promise<AetherConfig> {
  ensureAetherDirs(paths)
  if (!existsSync(paths.configPath)) {
    const cfg = buildDefaultConfig(vaultOverride || join(paths.homeDir, 'vault'))
    if (!vaultOverride) mkdirSync(cfg.vaults[0].root_path, { recursive: true, mode: 0o700 })
    await writeQueue.atomicWriteFile(paths.configPath, YAML.stringify(cfg))
    return cfg
  }
  const raw = readFileSync(paths.configPath, 'utf8')
  const parsed = YAML.parse(raw) ?? {}
  const validated = AetherConfigSchema.parse(parsed)
  // Expand tilde on vault paths
  validated.vaults = validated.vaults.map((v) => ({
    ...v,
    root_path: expandTilde(v.root_path),
  }))
  validated.session_archives = validated.session_archives.map((archive) => ({
    ...archive,
    dir: expandTilde(archive.dir),
  }))
  validated.permissions.check_roots = validated.permissions.check_roots.map(expandTilde)
  for (const cmd of Object.values(validated.permissions.check_commands)) cmd.cwd = expandTilde(cmd.cwd)
  return validated
}
