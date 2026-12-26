import { execFileSync } from 'node:child_process'
import type { GitCommitSummary } from '../../shared/types.js'
import type { AetherStore } from '../db/store.js'
import { isGitRepository } from '../graph/git-snapshot.js'

export interface GitWindowQueryParams {
  repoIdOrPath?: string
  query?: string
  since?: string
  until?: string
  goodRef?: string
  badRef?: string
  pathPrefix?: string
  limit?: number
}

function resolveRepoPath(store: AetherStore, repoIdOrPath?: string): string | null {
  // A caller can select a configured repository, never introduce a new one.
  for (const bl of store.listBaselines()) {
    for (const r of bl.merged.assets?.git_repos ?? []) {
      if (!repoIdOrPath || r.id === repoIdOrPath || bl.id === repoIdOrPath || r.path === repoIdOrPath) {
        if (isGitRepository(r.path)) return r.path
      }
    }
    if (bl.merged.paths?.code_root) {
      if (!repoIdOrPath || bl.id === repoIdOrPath || bl.merged.paths.code_root === repoIdOrPath) {
        if (isGitRepository(bl.merged.paths.code_root)) return bl.merged.paths.code_root
      }
    }
  }
  return null
}

/**
 * Queries structured Git commit history within a time window or revision range.
 */
export function queryGitWindow(store: AetherStore, params: GitWindowQueryParams): {
  repo_path: string | null
  commits: GitCommitSummary[]
  note?: string
} {
  const repoPath = resolveRepoPath(store, params.repoIdOrPath)
  if (!repoPath) {
    return {
      repo_path: null,
      commits: [],
      note: '未找到可用的本地 Git 仓库，请检查 Baseline 中的 assets.git_repos 或 paths.code_root',
    }
  }

  const limit = Math.min(Math.max(params.limit ?? 25, 1), 100)
  const sep = '@@AETHER_FIELD@@'
  const recSep = '@@AETHER_COMMIT@@'
  const args: string[] = [
    'log',
    `-n`,
    String(limit),
    `--pretty=format:${recSep}%H${sep}%h${sep}%an${sep}%aI${sep}%s`,
    '--name-only',
  ]

  if (params.since) args.push(`--since=${params.since}`)
  if (params.until) args.push(`--until=${params.until}`)
  if (params.query?.trim()) {
    args.push(`--grep=${params.query.trim()}`, '-i')
  }

  args.push('--end-of-options')
  if (params.goodRef && params.badRef) {
    args.push(`${params.goodRef}..${params.badRef}`)
  } else if (params.badRef) {
    args.push(params.badRef)
  }

  if (params.pathPrefix?.trim()) {
    args.push('--', params.pathPrefix.trim())
  }

  try {
    const raw = execFileSync('git', args, {
      cwd: repoPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 8 * 1024 * 1024,
    })

    const blocks = raw.split(recSep).filter((b) => b.trim().length > 0)
    const commits: GitCommitSummary[] = []
    for (const block of blocks) {
      const lines = block.split(/\r?\n/)
      const header = lines[0] ?? ''
      const [sha, shortSha, author, date, subject] = header.split(sep)
      if (!sha) continue
      const files = lines
        .slice(1)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 20)
      commits.push({
        sha,
        short_sha: shortSha ?? sha.slice(0, 8),
        author: author ?? '',
        date: date ?? '',
        subject: store.redactor.redact(subject ?? ''),
        files,
      })
    }

    return { repo_path: repoPath, commits }
  } catch (err) {
    return {
      repo_path: repoPath,
      commits: [],
      note: `Git 查询返回异常: ${(err as Error).message}`,
    }
  }
}
