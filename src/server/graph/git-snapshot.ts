import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GitSnapshotRecord } from '../../shared/types.js'
import { genId, nowIso } from '../db/store.js'

function runGit(repoPath: string, args: string[], extraEnv?: Record<string, string>): string {
  return execFileSync('git', args, {
    cwd: repoPath,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

export function isGitRepository(repoPath: string): boolean {
  if (!existsSync(repoPath)) return false
  try {
    const inside = runGit(repoPath, ['rev-parse', '--is-inside-work-tree'])
    return inside === 'true'
  } catch {
    return false
  }
}

/**
 * Captures a zero-copy shadow snapshot of the working tree into refs/aether/snapshots/...
 * without touching HEAD, user's index, or git commit history.
 */
export function captureShadowGitSnapshot(params: {
  repoPath: string
  taskId: string
  nodeId: string
  phase: 'before' | 'after'
}): GitSnapshotRecord | null {
  const { repoPath, taskId, nodeId, phase } = params
  if (!isGitRepository(repoPath)) return null

  const tmpDir = mkdtempSync(join(tmpdir(), 'aether-gitidx-'))
  const tempIndex = join(tmpDir, 'index')

  try {
    const gitDir = runGit(repoPath, ['rev-parse', '--absolute-git-dir'])
    const realIndex = join(gitDir, 'index')
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, tempIndex)
    }

    const env = {
      GIT_INDEX_FILE: tempIndex,
      GIT_AUTHOR_NAME: 'Aether Snapshot',
      GIT_AUTHOR_EMAIL: 'aether@local',
      GIT_COMMITTER_NAME: 'Aether Snapshot',
      GIT_COMMITTER_EMAIL: 'aether@local',
    }

    const statusPorcelain = runGit(repoPath, ['status', '--porcelain'], env)
    const dirtyCount = statusPorcelain ? statusPorcelain.split(/\r?\n/).filter(Boolean).length : 0

    runGit(repoPath, ['add', '-A'], env)
    const treeSha = runGit(repoPath, ['write-tree'], env)

    let headSha: string | null = null
    try {
      headSha = runGit(repoPath, ['rev-parse', 'HEAD'])
    } catch {
      headSha = null
    }

    const commitArgs = headSha
      ? ['commit-tree', treeSha, '-p', headSha, '-m', `aether snapshot ${taskId} ${nodeId} (${phase})`]
      : ['commit-tree', treeSha, '-m', `aether snapshot ${taskId} ${nodeId} (${phase})`]
    const commitSha = runGit(repoPath, commitArgs, env)

    const refName = `refs/aether/snapshots/${taskId}/${nodeId}/${phase}`
    runGit(repoPath, ['update-ref', refName, commitSha])

    return {
      id: genId('snap'),
      task_id: taskId,
      node_id: nodeId,
      phase,
      repo_path: repoPath,
      ref_name: refName,
      commit_sha: commitSha,
      dirty_files_count: dirtyCount,
      created_at: nowIso(),
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export function diffShadowSnapshots(repoPath: string, fromSha: string, toSha?: string): string {
  if (!isGitRepository(repoPath)) return ''
  try {
    if (toSha) {
      return runGit(repoPath, ['diff', fromSha, toSha])
    }
    return runGit(repoPath, ['diff', fromSha])
  } catch (err) {
    return `Diff error: ${(err as Error).message}`
  }
}

/**
 * Restores tracked & snapshot files from a shadow commit into the working tree without moving HEAD.
 */
export function restoreShadowSnapshot(repoPath: string, commitSha: string): void {
  if (!isGitRepository(repoPath)) {
    throw new Error(`Not a valid Git repository: ${repoPath}`)
  }
  runGit(repoPath, ['checkout', commitSha, '--', '.'])
}
