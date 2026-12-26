import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync,
  mkdirSync, openSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { VaultConfig } from '../../shared/types.js'
import { CommandError } from '../db/requests.js'
import { sha256Text } from '../sync/write-queue.js'
import { isVaultPathAllowed } from './watcher.js'

export function resolveSafeVaultTarget(vault: VaultConfig, rel: string): string {
  const parts = rel.split('/')
  if (isAbsolute(rel) || /[\\:\x00-\x1f]/.test(rel) || parts.some(part => !part || part.startsWith('.')) ||
      !isVaultPathAllowed(vault, rel)) {
    throw new CommandError('INVALID_TARGET', '请选择知识库授权范围内的 Markdown 相对路径。', 400)
  }
  const root = resolve(vault.root_path)
  const target = join(root, rel)
  let path = root
  for (const segment of ['', ...parts]) {
    path = join(path, segment)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && (stat.isSymbolicLink() || (path === target ? !stat.isFile() : !stat.isDirectory()))) {
      throw new CommandError('INVALID_TARGET', '目标路径包含链接或不支持的文件类型。', 400)
    }
  }
  return path
}

export function readMarkdown(path: string): { text: string; hash: string | null; mode: number } {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error('只支持普通文件。')
    const bytes = readFileSync(fd)
    const text = bytes.toString('utf8')
    if (!Buffer.from(text).equals(bytes)) throw new Error('文件不是有效的 UTF-8。')
    return { text, hash: sha256Text(bytes), mode: stat.mode & 0o777 }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { text: '', hash: null, mode: 0o600 }
    throw err
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function stagingPaths(path: string, requestId: string) {
  const dir = join(dirname(path), '.aether-tmp-' + requestId)
  return { dir, staged: join(dir, 'new'), original: join(dir, 'previous') }
}

// Never rename a replacement over an unchecked target. The final hard link
// creates a complete file only if the name is still unoccupied (EEXIST loses).
export function publishMarkdown(
  vault: VaultConfig, rel: string, requestId: string, expected: string | null, content: string,
): void {
  const target = resolveSafeVaultTarget(vault, rel)
  const { dir, staged, original } = stagingPaths(target, requestId)
  const conflict = () => new CommandError('WRITE_CONFLICT', '目标文件发生变化，已停止写入，请重新核对。')
  const before = readMarkdown(target)
  if (before.hash !== expected) throw conflict()
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  resolveSafeVaultTarget(vault, rel)
  mkdirSync(dir, { mode: 0o700 })
  let moved = false
  let keep = false
  try {
    const fd = openSync(staged, 'wx', before.mode)
    try {
      writeFileSync(fd, content)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    resolveSafeVaultTarget(vault, rel)
    if (expected !== null) {
      renameSync(target, original)
      moved = true
      if (readMarkdown(original).hash !== expected) throw conflict()
    }
    linkSync(staged, target)
    moved = false
  } catch (err) {
    if (moved && existsSync(original)) {
      // Another writer may already own the name. Preserve both versions.
      try { linkSync(original, target) } catch { keep = true }
    }
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EEXIST' || code === 'ENOENT') throw conflict()
    throw err
  } finally {
    if (!keep) rmSync(dir, { force: true, recursive: true })
  }
}

// The daemon stopped between moving the reviewed version aside and publishing
// the new file. Restore the original name only if BOTH staged versions match.
export function recoverStaging(target: string, id: string, before: string, after: string): boolean {
  const { dir, staged, original } = stagingPaths(target, id)
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false
  if (readMarkdown(original).hash !== before || readMarkdown(staged).hash !== after) return false
  linkSync(original, target)
  rmSync(original)
  rmSync(staged)
  rmdirSync(dir)
  return true
}
