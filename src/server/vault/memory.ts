import type { AetherStore } from '../db/store.js'
import { CommandError, issueReview, requireReview } from '../db/requests.js'
import type { VaultConfig } from '../../shared/types.js'
import { readMarkdown, resolveSafeVaultTarget } from './publish.js'

// Reuse is conservative at file granularity. A changed source cannot keep
// supplying facts via another chunk, an old short ID or a linked workflow.
export class MemoryLedger {
  private roots?: Map<string, VaultConfig>
  constructor(private store: AetherStore) {}

  configure(vaults: VaultConfig[]) {
    this.roots = new Map(vaults.map(v => [v.id, v]))
    for (const doc of this.store.listKbDocuments()) {
      if (!this.allowed(doc.doc_id)) this.store.deleteKbDocument(doc.doc_id)
    }
  }

  allowed(docId: string) {
    if (!this.roots) return true
    const doc = this.store.getKbDocument(docId)
    const vault = doc && this.roots.get(doc.vault_id)
    if (!doc || !vault) return false
    try { return resolveSafeVaultTarget(vault, doc.rel_path) === doc.abs_path }
    catch { return false }
  }

  private policy(docId: string) {
    const doc = this.store.getKbDocument(docId)
    if (!doc || !this.allowed(docId)) return null
    const review = this.store.db.prepare('SELECT * FROM memory_reviews WHERE doc_id=?').get(docId)
    const sources = this.store.db.prepare(`SELECT id, task_id, title, evidence_summary, base_file_hash, baseline_id, reviewed_at
      FROM memory_proposals WHERE status='approved' AND vault_id=? AND target_rel_path=? ORDER BY reviewed_at DESC, rowid DESC`)
      .all(doc.vault_id, doc.rel_path)
    const projects = [...new Set(sources.map(row => row.baseline_id).filter(Boolean))]
    const scope = review ? review.baseline_id : projects[0]
    const version = review ? review.verified_hash : sources[0]?.base_file_hash
    const stale = (!review && projects.length > 1) || (version && version !== doc.file_hash) ||
      (review?.expires_at && Number(review.expires_at) <= Date.now())
    return {
      doc_id: docId, title: doc.title, path: doc.rel_path, vault_id: doc.vault_id, sources,
      baseline_id: scope ? String(scope) : null, verified_at: review?.verified_at ?? sources[0]?.reviewed_at ?? null,
      expires_at: review?.expires_at ?? null, file_hash: doc.file_hash,
      state: review?.paused ? 'paused' : stale ? 'stale' : 'current',
    }
  }

  private live(docId: string) {
    const doc = this.store.getKbDocument(docId)
    if (!doc || !this.allowed(docId)) return null
    try { return readMarkdown(doc.abs_path) } catch { return null }
  }

  canUse(docId: string, baselineId?: string | null) {
    if (!this.roots) return true
    const row = this.policy(docId)
    if (!row || row.state !== 'current' || (row.baseline_id && baselineId !== undefined && baselineId !== row.baseline_id)) return false
    return this.live(docId)?.hash === row.file_hash
  }

  list() {
    return this.store.listKbDocuments().flatMap(doc => {
      const row = this.policy(doc.doc_id)
      if (!row) return []
      const live = this.live(doc.doc_id)
      return [{ ...row, state: row.state === 'paused' ? 'paused' : live?.hash !== doc.file_hash ? 'stale' : row.state }]
    })
  }

  review(docId: string) {
    const row = this.policy(docId)
    const live = this.live(docId)
    if (!row || !live?.hash) throw new CommandError('SOURCE_UNAVAILABLE', '原文已移动或不在授权范围内。')
    return { ...row, content: this.store.redactor.redact(live.text),
      request_id: issueReview(this.store, 'memory:' + docId, { row, hash: live.hash }) }
  }

  update(docId: string, requestId: string, pause: boolean, baselineId: string | null, days: number) {
    const row = this.policy(docId)
    const live = this.live(docId)
    if (!row || !live?.hash || (!pause && live.hash !== row.file_hash)) {
      throw new CommandError('SOURCE_CHANGED', '原文或索引已变化，请重扫后重新核对。')
    }
    if (baselineId && !this.store.getBaseline(baselineId)) throw new Error('项目设置不存在。')
    if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error('有效天数应为 0 至 3650。')
    const hash = live.hash
    this.store.tx(() => {
      requireReview(this.store, 'memory:' + docId, requestId, { row, hash })
      this.store.db.prepare(`INSERT OR REPLACE INTO memory_reviews
        (doc_id, paused, verified_hash, verified_at, baseline_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(docId, pause ? 1 : 0, hash, new Date().toISOString(), baselineId, days ? Date.now() + days * 86400000 : null)
      this.store.db.prepare('DELETE FROM review_tickets WHERE subject=?').run('memory:' + docId)
    })
    return this.policy(docId)
  }
}
