import { existsSync, lstatSync, type FSWatcher, readdirSync, readFileSync, statSync, watch } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import YAML from 'yaml'
import type { VaultConfig } from '../../shared/types.js'
import type { AetherStore } from '../db/store.js'
import { SerialWriteQueue, sha256Text } from '../sync/write-queue.js'
import { fingerprintSimilarity, parseMarkdownDocument } from './parser.js'

function toPosixPath(p: string): string {
  return p.split(sep).join('/')
}

export function isVaultPathAllowed(vault: VaultConfig, relPosixPath: string): boolean {
  if (!relPosixPath.endsWith('.md')) return false
  const parts = relPosixPath.split('/')
  if (parts.some((seg) => seg.startsWith('.'))) return false

  for (const pat of vault.exclude_patterns) {
    const clean = pat.replace(/\/\*\*$/, '').replace(/^\*\*\//, '')
    if (pat.startsWith('*.') && relPosixPath.endsWith(pat.slice(1))) return false
    if (pat.startsWith('**/*.') && relPosixPath.endsWith(pat.slice(4))) return false
    if (pat.startsWith('**/') && relPosixPath.endsWith(pat.slice(3))) return false
    if (clean && (relPosixPath === clean || relPosixPath.startsWith(`${clean}/`))) {
      return false
    }
  }

  if (vault.include_dirs.length > 0) {
    const allowed = vault.include_dirs.some((dir) => {
      const cleanDir = dir.replace(/\/+$/, '')
      return relPosixPath === cleanDir || relPosixPath.startsWith(`${cleanDir}/`)
    })
    if (!allowed) return false
  }

  return true
}

function safeDescendant(root: string, target: string) {
  const rel = relative(resolve(root), resolve(target))
  if (rel.startsWith('..')) return false
  let current = root
  try {
    for (const segment of ['', ...rel.split(sep)]) {
      current = join(current, segment)
      if (lstatSync(current).isSymbolicLink()) return false
    }
    return true
  } catch { return false }
}

function walkMarkdownFiles(vault: VaultConfig): Array<{ relPath: string; absPath: string }> {
  const out: Array<{ relPath: string; absPath: string }> = []
  if (!existsSync(vault.root_path)) return out

  const startDirs =
    vault.include_dirs.length > 0
      ? vault.include_dirs.map((d) => join(vault.root_path, d)).filter((p) => existsSync(p))
      : [vault.root_path]

  const visit = (dir: string) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const fullPath = join(dir, entry.name)
      const relPosix = toPosixPath(relative(vault.root_path, fullPath))
      if (entry.isDirectory()) {
        const excludedDir = vault.exclude_patterns.some((pat) => {
          const clean = pat.replace(/\/\*\*$/, '')
          return clean && (relPosix === clean || relPosix.startsWith(`${clean}/`))
        })
        if (!excludedDir) visit(fullPath)
      } else if (entry.isFile() && isVaultPathAllowed(vault, relPosix)) {
        out.push({ relPath: relPosix, absPath: fullPath })
      }
    }
  }

  for (const d of startDirs) {
    if (!safeDescendant(vault.root_path, d)) continue
    visit(d)
  }
  return out
}

export interface VaultSyncSummary {
  vault_id: string
  scanned_files: number
  updated_docs: number
  removed_docs: number
  relocated_links: number
}

export class VaultSyncEngine {
  private watchers: FSWatcher[] = []
  private debounceTimers = new Map<string, NodeJS.Timeout>()

  constructor(
    private readonly vaults: VaultConfig[],
    private readonly store: AetherStore,
    private readonly writeQueue: SerialWriteQueue,
    private readonly onSyncEvent?: (payload: Record<string, unknown>) => void,
  ) {}

  syncAllVaults(force = false): VaultSyncSummary[] {
    return this.vaults.map((v) => this.syncVault(v, force))
  }

  syncVault(vault: VaultConfig, force = false): VaultSyncSummary {
    const files = walkMarkdownFiles(vault)
    const seenDocIds = new Set<string>()
    let updatedDocs = 0
    let relocatedLinks = 0

    for (const f of files) {
      const docId = `${vault.id}:${f.relPath}`
      seenDocIds.add(docId)
      const res = this.syncSingleFile(vault, f.relPath, f.absPath, force)
      if (res.updated) updatedDocs++
      relocatedLinks += res.relocatedLinks
    }

    // Prune deleted files from SQLite mirror
    const existingDocs = this.store.listKbDocuments(vault.id)
    let removedDocs = 0
    for (const doc of existingDocs) {
      if (!seenDocIds.has(doc.doc_id)) {
        this.store.deleteKbDocument(doc.doc_id)
        removedDocs++
      }
    }

    const summary: VaultSyncSummary = {
      vault_id: vault.id,
      scanned_files: files.length,
      updated_docs: updatedDocs,
      removed_docs: removedDocs,
      relocated_links: relocatedLinks,
    }
    if (updatedDocs > 0 || removedDocs > 0) {
      this.onSyncEvent?.(summary as unknown as Record<string, unknown>)
    }
    return summary
  }

  syncSingleFile(
    vault: VaultConfig,
    relPath: string,
    absPath: string,
    force = false,
  ): { updated: boolean; relocatedLinks: number } {
    if (!isVaultPathAllowed(vault, relPath) || !safeDescendant(vault.root_path, absPath)) {
      return { updated: false, relocatedLinks: 0 }
    }
    let st
    try {
      st = statSync(absPath)
    } catch {
      return { updated: false, relocatedLinks: 0 }
    }

    const docId = `${vault.id}:${relPath}`
    const prevDoc = this.store.getKbDocument(docId)
    if (!force && prevDoc && Math.abs(prevDoc.mtime_ms - st.mtimeMs) < 1) {
      return { updated: false, relocatedLinks: 0 }
    }

    const markdown = readFileSync(absPath, 'utf8')
    const fileHash = sha256Text(markdown)

    if (this.writeQueue.shouldSuppressWatchEvent(absPath, st.mtimeMs, fileHash)) {
      if (prevDoc && prevDoc.file_hash === fileHash) {
        return { updated: false, relocatedLinks: 0 }
      }
    }

    if (!force && prevDoc && prevDoc.file_hash === fileHash) {
      return { updated: false, relocatedLinks: 0 }
    }

    const prevChunks = prevDoc ? this.store.listChunksByDoc(docId) : []
    const bundle = parseMarkdownDocument({
      vaultId: vault.id,
      relPath,
      absPath,
      markdown,
      mtimeMs: st.mtimeMs,
    })

    // Detect renamed H2 headings via content fingerprint similarity >= 0.75
    let relocatedLinks = 0
    if (prevChunks.length > 0) {
      const newIds = new Set(bundle.chunks.map((c) => c.chunk_id))
      const oldIds = new Set(prevChunks.map((c) => c.chunk_id))
      const vanished = prevChunks.filter((c) => c.level === 2 && !newIds.has(c.chunk_id))
      const added = bundle.chunks.filter((c) => c.level === 2 && !oldIds.has(c.chunk_id))

      for (const oldChunk of vanished) {
        let bestMatch: (typeof added)[number] | null = null
        let bestSim = 0
        for (const candidate of added) {
          const sim = fingerprintSimilarity(oldChunk.content_fingerprint, candidate.content_fingerprint)
          if (sim >= 0.75 && sim > bestSim) {
            bestSim = sim
            bestMatch = candidate
          }
        }
        if (bestMatch) {
          relocatedLinks += this.relocateWorkflowKnowledgeLinks(oldChunk.chunk_id, bestMatch.chunk_id, relPath)
        }
      }
    }

    this.store.replaceDocumentAndChunks(bundle.doc, bundle.chunks)
    return { updated: true, relocatedLinks }
  }

  private relocateWorkflowKnowledgeLinks(oldChunkId: string, newChunkId: string, relPath: string): number {
    const oldRefWithoutVault = oldChunkId.includes(':') ? oldChunkId.split(':').slice(1).join(':') : oldChunkId
    const newRefWithoutVault = newChunkId.includes(':') ? newChunkId.split(':').slice(1).join(':') : newChunkId
    let count = 0

    for (const wf of this.store.listWorkflows()) {
      let touched = false
      for (const node of wf.parsed.nodes) {
        for (const k of node.knowledge) {
          if (k.ref === oldChunkId || k.ref === oldRefWithoutVault) {
            k.ref = k.ref.includes(':') ? newChunkId : newRefWithoutVault
            touched = true
            count++
          }
        }
      }
      if (touched && existsSync(wf.file_path)) {
        const rawYaml = YAML.stringify(wf.parsed)
        void this.writeQueue.atomicWriteFile(wf.file_path, rawYaml)
        this.store.upsertWorkflow({
          ...wf,
          raw_yaml: rawYaml,
          file_hash: sha256Text(rawYaml),
        })
      }
    }
    void relPath
    return count
  }

  startWatching(): void {
    this.stopWatching()
    for (const vault of this.vaults) {
      if (!existsSync(vault.root_path)) continue
      try {
        const watcher = watch(vault.root_path, { recursive: true }, (_eventType, filename) => {
          if (!filename) return
          const relPosix = toPosixPath(String(filename))
          if (!isVaultPathAllowed(vault, relPosix)) return

          const timerKey = `${vault.id}:${relPosix}`
          const prevTimer = this.debounceTimers.get(timerKey)
          if (prevTimer) clearTimeout(prevTimer)

          // 150ms debounce to coalesce editor atomic-rename bursts
          const timer = setTimeout(() => {
            this.debounceTimers.delete(timerKey)
            this.handleDebouncedFileChange(vault, relPosix)
          }, 150)
          this.debounceTimers.set(timerKey, timer)
        })
        this.watchers.push(watcher)
      } catch (err) {
        console.error('[aether] 无法监听知识库，请检查本机访问权限。')
      }
    }
  }

  private handleDebouncedFileChange(vault: VaultConfig, relPosix: string): void {
    const absPath = join(vault.root_path, relPosix)
    if (existsSync(absPath)) {
      const res = this.syncSingleFile(vault, relPosix, absPath)
      if (res.updated) {
        this.onSyncEvent?.({
          vault_id: vault.id,
          rel_path: relPosix,
          action: 'updated',
          relocated_links: res.relocatedLinks,
        })
      }
      return
    }

    // Secondary delayed check (120ms) for transient ENOENT during Obsidian atomic save
    setTimeout(() => {
      if (existsSync(absPath)) {
        const res = this.syncSingleFile(vault, relPosix, absPath)
        if (res.updated) {
          this.onSyncEvent?.({ vault_id: vault.id, rel_path: relPosix, action: 'updated' })
        }
      } else {
        const docId = `${vault.id}:${relPosix}`
        if (this.store.getKbDocument(docId)) {
          this.store.deleteKbDocument(docId)
          this.onSyncEvent?.({ vault_id: vault.id, rel_path: relPosix, action: 'deleted' })
        }
      }
    }, 120)
  }

  stopWatching(): void {
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer)
    }
    this.debounceTimers.clear()
    for (const w of this.watchers) {
      w.close()
    }
    this.watchers = []
  }
}
