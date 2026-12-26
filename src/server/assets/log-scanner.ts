import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { AssetLogRecord, BaselineRecord } from '../../shared/types.js'
import type { AetherStore } from '../db/store.js'
import { nowIso } from '../db/store.js'

function makeLogId(absPath: string): string {
  return `log_${createHash('sha256').update(absPath).digest('hex').slice(0, 10)}`
}

function isArchiveFile(path: string): boolean {
  try {
    // A link inside an archive may point to a file outside the configured root.
    return lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false
  } catch {
    return false
  }
}

export function scanLogArchives(store: AetherStore, baselines?: BaselineRecord[]): number {
  const blList = baselines ?? store.listBaselines()
  const archives = new Map<string, string>()
  const seenRootPaths = new Set<string>()

  for (const bl of blList) {
    for (const arch of bl.merged.assets?.log_archives ?? []) {
      if (!seenRootPaths.has(arch.path)) {
        seenRootPaths.add(arch.path)
        archives.set(arch.id, arch.path)
      }
    }
  }

  const collected: AssetLogRecord[] = []
  for (const [archiveId, rootPath] of archives.entries()) {
    if (!existsSync(rootPath)) continue
    let entries
    try {
      entries = readdirSync(rootPath, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries.slice(0, 250)) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const absPath = join(rootPath, entry.name)
      let st
      try {
        st = statSync(absPath)
      } catch {
        continue
      }

      const summaryPath = join(absPath, 'summary.json')
      const clustersJsonPath = join(absPath, 'clusters.json')
      const clustersMdPath = join(absPath, 'clusters.md')
      const reportPath = join(absPath, 'report.md')

      const hasSummary = isArchiveFile(summaryPath)
      const hasClusters = isArchiveFile(clustersJsonPath) || isArchiveFile(clustersMdPath)
      const hasReport = isArchiveFile(reportPath)

      let appVersion: string | null = null
      let sdkVersion: string | null = null
      const excerptParts: string[] = []

      if (hasSummary) {
        try {
          const sumJson = JSON.parse(readFileSync(summaryPath, 'utf8')) as Record<string, unknown>
          if (typeof sumJson.app_version === 'string') appVersion = sumJson.app_version
          if (typeof sumJson.sdk_version === 'string') sdkVersion = sumJson.sdk_version
          if (typeof sumJson.description === 'string') excerptParts.push(sumJson.description)
        } catch {
          // ignore malformed summary
        }
      }

      if (hasReport) {
        try {
          const repText = readFileSync(reportPath, 'utf8').slice(0, 1200)
          appVersion ??= repText.match(/\bApp(?: version)?[:\s]+v?(\d+\.\d+\.\d+)\b/i)?.[1] ?? null
          sdkVersion ??= repText.match(/\bSDK(?: version)?[:\s]+v?(\d+\.\d+\.\d+)\b/i)?.[1] ?? null
          const lines = repText
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l && !l.startsWith('#') && !l.startsWith('---'))
          if (lines.length > 0) {
            excerptParts.push(lines.slice(0, 2).join(' '))
          }
        } catch {
          // ignore read error
        }
      }

      const summaryExcerpt = excerptParts.join(' | ').replace(/\s+/g, ' ').trim().slice(0, 260)

      collected.push({
        id: makeLogId(absPath),
        archive_id: archiveId,
        dir_name: entry.name,
        abs_path: absPath,
        mtime_ms: st.mtimeMs,
        has_summary: hasSummary,
        has_clusters: hasClusters,
        has_report: hasReport,
        app_version: appVersion,
        sdk_version: sdkVersion,
        summary_excerpt: summaryExcerpt,
        indexed_at: nowIso(),
      })
    }
  }

  store.replaceAssetLogs(collected)
  return collected.length
}
