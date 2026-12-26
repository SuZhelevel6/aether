import { createHash } from 'node:crypto'
import { existsSync, openSync, readdirSync, readSync, closeSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { AssetSessionRecord, SessionArchive } from '../../shared/types.js'
import type { AetherStore } from '../db/store.js'
import { nowIso } from '../db/store.js'

function makeSessionId(filePath: string): string {
  return `ses_${createHash('sha256').update(filePath).digest('hex').slice(0, 10)}`
}

function readHeadUtf8(filePath: string, maxBytes = 16384): string {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(maxBytes)
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
  }
}

function extractJsonlExcerpt(headText: string, fallbackName: string): { title: string; excerpt: string } {
  const lines = headText.split(/\r?\n/).filter(Boolean)
  for (const line of lines.slice(0, 25)) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>
      const rawText =
        typeof obj.message === 'string'
          ? obj.message
          : typeof obj.content === 'string'
            ? obj.content
            : typeof (obj.message as Record<string, unknown> | undefined)?.content === 'string'
              ? String((obj.message as Record<string, unknown>).content)
              : ''
      const cleaned = rawText
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (cleaned.length >= 6) {
        return {
          title: cleaned.slice(0, 72),
          excerpt: cleaned.slice(0, 240),
        }
      }
    } catch {
      // ignore partial JSON line
    }
  }
  return { title: fallbackName, excerpt: headText.replace(/\s+/g, ' ').trim().slice(0, 200) }
}

// Never discover transcript directories from the user's home or the calling host.
export function scanSessionArchives(store: AetherStore, roots: SessionArchive[] = []): number {
  const candidates: Array<{ host: AssetSessionRecord['host_type']; path: string; mtimeMs: number }> = []

  const collectFiles = (host: AssetSessionRecord['host_type'], dir: string, depth: number) => {
    if (depth > 3 || !existsSync(dir)) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        collectFiles(host, full, depth + 1)
      } else if (e.isFile() && (e.name.endsWith('.jsonl') || e.name.endsWith('.md'))) {
        try {
          const st = statSync(full)
          if (st.size > 64) {
            candidates.push({ host, path: full, mtimeMs: st.mtimeMs })
          }
        } catch {
          // ignore
        }
      }
    }
  }

  for (const r of roots) {
    collectFiles(r.host, r.dir, 0)
  }

  // Index top 60 most recent transcripts
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const recent = candidates.slice(0, 60)

  const records: AssetSessionRecord[] = recent.map((c) => {
    const head = readHeadUtf8(c.path)
    const { title, excerpt } = extractJsonlExcerpt(head, basename(c.path))
    return {
      id: makeSessionId(c.path),
      host_type: c.host,
      session_path: c.path,
      title,
      mtime_ms: c.mtimeMs,
      excerpt,
      indexed_at: nowIso(),
    }
  })

  store.replaceAssetSessions(records)
  return records.length
}
