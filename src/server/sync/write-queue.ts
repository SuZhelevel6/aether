import { createHash, randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

interface SuppressionEntry {
  mtimeMs: number
  sha256: string
  expireAt: number
}

export function sha256Text(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * Serializes disk writes & mirror sync mutations to prevent write races and
 * suppresses fs.watch echo storms using (abs_path, mtime_ms, sha256, TTL).
 */
export class SerialWriteQueue {
  private tail: Promise<unknown> = Promise.resolve()
  private suppressions = new Map<string, SuppressionEntry>()
  private readonly ttlMs: number

  constructor(ttlMs = 1500) {
    this.ttlMs = ttlMs
  }

  enqueue<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.tail.then(
      () => fn(),
      () => fn(),
    )
    this.tail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  atomicWriteSyncInternal(targetPath: string, content: string, mode = 0o600): { sha256: string; mtimeMs: number } {
    const absPath = resolve(targetPath)
    const dir = dirname(absPath)
    mkdirSync(dir, { recursive: true })
    const tmpPath = join(dir, `.aether-tmp-${process.pid}-${randomBytes(4).toString('hex')}`)
    const buf = Buffer.from(content, 'utf8')
    let fd: number | undefined
    try {
      fd = openSync(tmpPath, 'wx', mode)
      writeSync(fd, buf, 0, buf.length)
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(tmpPath, absPath)
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // ignore secondary close error
        }
      }
      try {
        unlinkSync(tmpPath)
      } catch {
        // ignore cleanup failure
      }
      throw err
    }

    const st = statSync(absPath)
    const hash = sha256Text(buf)
    this.suppressions.set(absPath, {
      mtimeMs: st.mtimeMs,
      sha256: hash,
      expireAt: Date.now() + this.ttlMs,
    })
    return { sha256: hash, mtimeMs: st.mtimeMs }
  }

  /**
   * Atomically writes file via temp file + fsync + rename in the same directory,
   * and registers the resulting (mtimeMs, sha256) in the echo-suppression window.
   */
  atomicWriteFile(targetPath: string, content: string, mode = 0o600): Promise<{ sha256: string; mtimeMs: number }> {
    return this.enqueue(() => this.atomicWriteSyncInternal(targetPath, content, mode))
  }

  shouldSuppressWatchEvent(targetPath: string, currentMtimeMs: number, currentSha256: string): boolean {
    const absPath = resolve(targetPath)
    const entry = this.suppressions.get(absPath)
    if (!entry) return false
    if (Date.now() > entry.expireAt) {
      this.suppressions.delete(absPath)
      return false
    }
    if (entry.sha256 === currentSha256 || Math.abs(entry.mtimeMs - currentMtimeMs) < 5) {
      return true
    }
    return false
  }
}
