import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type {
  AssetLogRecord,
  AssetSessionRecord,
  AutomationRecord,
  AutomationRunRecord,
  AutomationRunStatus,
  BaselineRecord,
  CheckStatus,
  GitSnapshotRecord,
  KbChunkRecord,
  KbDocumentRecord,
  MemoryProposalRecord,
  PendingDecision,
  RejectionItem,
  TaskCheckResultRecord,
  TaskEventRecord,
  TaskRecord,
  TaskStatus,
  VisitCounts,
  WorkflowRecord,
} from '../../shared/types.js'
import { SecretRedactor } from '../security/redactor.js'
import { CommandError, fingerprint } from './requests.js'
import { MemoryLedger } from '../vault/memory.js'
import { SCHEMA_SQL } from './schema.js'

export function genId(prefix: string): string {
  return `${prefix}_${randomBytes(4).toString('hex')}`
}

export function nowIso(): string {
  return new Date().toISOString()
}

export class AetherStore {
  readonly db: DatabaseSync
  readonly redactor: SecretRedactor
  readonly memory = new MemoryLedger(this)
  private inTx = false

  constructor(dbPath: string, redactor: SecretRedactor = new SecretRedactor()) {
    this.db = new DatabaseSync(dbPath)
    this.redactor = redactor
    try {
      this.db.exec(SCHEMA_SQL)
    } catch (err) {
      this.db.close()
      if (err instanceof Error && err.message.includes('no such module: fts5')) {
        throw new Error('本机 Node 缺少 SQLite FTS5。请运行 node scripts/check-runtime.mjs 并切换到具备 FTS5 的构建。', { cause: err })
      }
      throw err
    }
    this.tx(() => {
      const add = (table: string, column: string, definition: string) => {
        if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column)) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
        }
      }
      const legacy = !this.db.prepare('PRAGMA table_info(tasks)').all().some(c => c.name === 'pending_json')
      add('tasks', 'revision', 'INTEGER NOT NULL DEFAULT 0')
      add('tasks', 'attempt', 'INTEGER NOT NULL DEFAULT 1')
      add('tasks', 'pending_json', 'TEXT')
      add('task_check_results', 'attempt', 'INTEGER NOT NULL DEFAULT 0')
      if (legacy) this.migrateActiveTasks()
    })
  }

  // Old checkpoints and failed checks could already have written unverified
  // data to outputs. Retain that data in history, never approve it implicitly.
  private migrateActiveTasks(): void {
    for (const task of this.listTasks({ includeCompleted: false })) {
      const node = task.current_node_id
      const draft = node ? task.outputs[node] : undefined
      if (node && draft) delete task.outputs[node]
      const pending = task.status === 'needs_you' ? { kind: 'legacy' }
        : task.status === 'blocked' && !task.wait_reason?.startsWith('depends_on:') ? { kind: 'unblock' } : null
      this.db.prepare(`UPDATE tasks SET pending_json = ?, outputs_json = ?, revision = revision + 1 WHERE id = ?`)
        .run(pending ? JSON.stringify(pending) : null, JSON.stringify(task.outputs), task.id)
      this.appendTaskEventInternal(task.id, node, 'legacy_task_review', { draft, unverified: true }, 'system')
    }
  }

  close(): void {
    this.db.close()
  }

  /**
   * Executes synchronous mutations inside an atomic BEGIN IMMEDIATE transaction.
   * Supports nested calls safely via SAVEPOINT.
   */
  tx<T>(fn: () => T): T {
    if (this.inTx) {
      const sp = `sp_${randomBytes(3).toString('hex')}`
      this.db.exec(`SAVEPOINT ${sp}`)
      try {
        const res = fn()
        this.db.exec(`RELEASE SAVEPOINT ${sp}`)
        return res
      } catch (err) {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        this.db.exec(`RELEASE SAVEPOINT ${sp}`)
        throw err
      }
    }

    this.db.exec('BEGIN IMMEDIATE')
    this.inTx = true
    try {
      const res = fn()
      this.db.exec('COMMIT')
      return res
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // ignore rollback error if sqlite already rolled back
      }
      throw err
    } finally {
      this.inTx = false
    }
  }

  latestEventSeq(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM task_events').get() as { seq: number }
    return Number(row?.seq ?? 0)
  }

  // -------------------- Workflows & Baselines --------------------

  upsertWorkflow(rec: WorkflowRecord): void {
    this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO workflows (id, name, summary, file_path, file_hash, raw_yaml, parsed_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             summary = excluded.summary,
             file_path = excluded.file_path,
             file_hash = excluded.file_hash,
             raw_yaml = excluded.raw_yaml,
             parsed_json = excluded.parsed_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          rec.id,
          rec.name,
          rec.summary,
          rec.file_path,
          rec.file_hash,
          rec.raw_yaml,
          JSON.stringify(rec.parsed),
          rec.updated_at,
        )
    })
  }

  deleteWorkflow(id: string): void {
    this.db.prepare('DELETE FROM workflows WHERE id = ?').run(id)
  }

  listWorkflows(): WorkflowRecord[] {
    const rows = this.db
      .prepare(
        `SELECT w.*, l.positions_json
         FROM workflows w
         LEFT JOIN ui_graph_layouts l ON l.workflow_id = w.id
         ORDER BY w.id ASC`,
      )
      .all() as Array<Record<string, unknown>>
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      summary: String(r.summary),
      file_path: String(r.file_path),
      file_hash: String(r.file_hash),
      raw_yaml: String(r.raw_yaml),
      parsed: JSON.parse(String(r.parsed_json)),
      updated_at: String(r.updated_at),
      layout: r.positions_json ? JSON.parse(String(r.positions_json)) : undefined,
    }))
  }

  getWorkflow(id: string): WorkflowRecord | null {
    const r = this.db
      .prepare(
        `SELECT w.*, l.positions_json
         FROM workflows w
         LEFT JOIN ui_graph_layouts l ON l.workflow_id = w.id
         WHERE w.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined
    if (!r) return null
    return {
      id: String(r.id),
      name: String(r.name),
      summary: String(r.summary),
      file_path: String(r.file_path),
      file_hash: String(r.file_hash),
      raw_yaml: String(r.raw_yaml),
      parsed: JSON.parse(String(r.parsed_json)),
      updated_at: String(r.updated_at),
      layout: r.positions_json ? JSON.parse(String(r.positions_json)) : undefined,
    }
  }

  saveWorkflowLayout(workflowId: string, positions: Record<string, { x: number; y: number }>): void {
    this.db
      .prepare(
        `INSERT INTO ui_graph_layouts (workflow_id, positions_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(workflow_id) DO UPDATE SET
           positions_json = excluded.positions_json,
           updated_at = excluded.updated_at`,
      )
      .run(workflowId, JSON.stringify(positions), nowIso())
  }

  upsertBaseline(rec: BaselineRecord): void {
    const sanitizedMerged = this.redactor.redactValue(rec.merged)
    this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO baselines (id, name, description, file_path, file_hash, raw_yaml, merged_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             description = excluded.description,
             file_path = excluded.file_path,
             file_hash = excluded.file_hash,
             raw_yaml = excluded.raw_yaml,
             merged_json = excluded.merged_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          rec.id,
          rec.name,
          rec.description,
          rec.file_path,
          rec.file_hash,
          rec.raw_yaml,
          JSON.stringify(sanitizedMerged),
          rec.updated_at,
        )
    })
  }

  deleteBaseline(id: string): void {
    this.db.prepare('DELETE FROM baselines WHERE id = ?').run(id)
  }

  listBaselines(): BaselineRecord[] {
    const rows = this.db.prepare('SELECT * FROM baselines ORDER BY id ASC').all() as Array<Record<string, unknown>>
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description),
      file_path: String(r.file_path),
      file_hash: String(r.file_hash),
      raw_yaml: String(r.raw_yaml),
      merged: JSON.parse(String(r.merged_json)),
      updated_at: String(r.updated_at),
    }))
  }

  getBaseline(id: string): BaselineRecord | null {
    const r = this.db.prepare('SELECT * FROM baselines WHERE id = ?').get(id) as Record<string, unknown> | undefined
    if (!r) return null
    return {
      id: String(r.id),
      name: String(r.name),
      description: String(r.description),
      file_path: String(r.file_path),
      file_hash: String(r.file_hash),
      raw_yaml: String(r.raw_yaml),
      merged: JSON.parse(String(r.merged_json)),
      updated_at: String(r.updated_at),
    }
  }

  // -------------------- Knowledge Vault & FTS5 --------------------

  getKbDocument(docId: string): KbDocumentRecord | null {
    const r = this.db.prepare('SELECT * FROM kb_documents WHERE doc_id = ?').get(docId) as
      | Record<string, unknown>
      | undefined
    if (!r) return null
    return {
      doc_id: String(r.doc_id),
      vault_id: String(r.vault_id),
      rel_path: String(r.rel_path),
      abs_path: String(r.abs_path),
      title: String(r.title),
      tags: JSON.parse(String(r.tags_json)),
      file_hash: String(r.file_hash),
      mtime_ms: Number(r.mtime_ms),
      line_count: Number(r.line_count),
      synced_at: String(r.synced_at),
    }
  }

  listKbDocuments(vaultId?: string): KbDocumentRecord[] {
    const rows = (
      vaultId
        ? this.db.prepare('SELECT * FROM kb_documents WHERE vault_id = ? ORDER BY rel_path ASC').all(vaultId)
        : this.db.prepare('SELECT * FROM kb_documents ORDER BY vault_id, rel_path ASC').all()
    ) as Array<Record<string, unknown>>

    return rows.map((r) => ({
      doc_id: String(r.doc_id),
      vault_id: String(r.vault_id),
      rel_path: String(r.rel_path),
      abs_path: String(r.abs_path),
      title: String(r.title),
      tags: JSON.parse(String(r.tags_json)),
      file_hash: String(r.file_hash),
      mtime_ms: Number(r.mtime_ms),
      line_count: Number(r.line_count),
      synced_at: String(r.synced_at),
    }))
  }

  listChunksByDoc(docId: string): KbChunkRecord[] {
    const rows = this.db
      .prepare(
        `SELECT c.*, d.vault_id, d.rel_path
         FROM kb_chunks c
         JOIN kb_documents d ON d.doc_id = c.doc_id
         WHERE c.doc_id = ?
         ORDER BY c.start_line ASC`,
      )
      .all(docId) as Array<Record<string, unknown>>
    return rows.map((r) => this.mapChunkRow(r))
  }

  replaceDocumentAndChunks(
    doc: KbDocumentRecord,
    chunks: Array<
      KbChunkRecord & {
        heading_ngrams: string
        trigger_ngrams: string
        tags_text: string
        content_ngrams: string
      }
    >,
  ): void {
    this.tx(() => {
      // Remove previous FTS entries for this document
      const oldChunks = this.db.prepare('SELECT chunk_id FROM kb_chunks WHERE doc_id = ?').all(doc.doc_id) as Array<{
        chunk_id: string
      }>
      const delFts = this.db.prepare('DELETE FROM kb_chunks_fts WHERE chunk_id = ?')
      for (const old of oldChunks) {
        delFts.run(old.chunk_id)
      }
      this.db.prepare('DELETE FROM kb_chunks WHERE doc_id = ?').run(doc.doc_id)

      this.db
        .prepare(
          `INSERT INTO kb_documents (doc_id, vault_id, rel_path, abs_path, title, tags_json, file_hash, mtime_ms, line_count, synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(doc_id) DO UPDATE SET
             title = excluded.title,
             tags_json = excluded.tags_json,
             file_hash = excluded.file_hash,
             mtime_ms = excluded.mtime_ms,
             line_count = excluded.line_count,
             synced_at = excluded.synced_at`,
        )
        .run(
          doc.doc_id,
          doc.vault_id,
          doc.rel_path,
          doc.abs_path,
          doc.title,
          JSON.stringify(doc.tags),
          doc.file_hash,
          doc.mtime_ms,
          doc.line_count,
          doc.synced_at,
        )

      const insChunk = this.db.prepare(
        `INSERT INTO kb_chunks (chunk_id, short_id, doc_id, level, heading, trigger_text, content, start_line, end_line, content_fingerprint)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const insFts = this.db.prepare(
        `INSERT INTO kb_chunks_fts (chunk_id, short_id, heading, heading_ngrams, trigger_text, trigger_ngrams, tags_text, content, content_ngrams)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )

      for (const ch of chunks) {
        insChunk.run(
          ch.chunk_id,
          ch.short_id,
          doc.doc_id,
          ch.level,
          ch.heading,
          ch.trigger_text,
          ch.content,
          ch.start_line,
          ch.end_line,
          ch.content_fingerprint,
        )
        insFts.run(
          ch.chunk_id,
          ch.short_id,
          ch.heading,
          ch.heading_ngrams,
          ch.trigger_text,
          ch.trigger_ngrams,
          ch.tags_text,
          ch.content,
          ch.content_ngrams,
        )
      }
    })
  }

  deleteKbDocument(docId: string): void {
    this.tx(() => {
      const oldChunks = this.db.prepare('SELECT chunk_id FROM kb_chunks WHERE doc_id = ?').all(docId) as Array<{
        chunk_id: string
      }>
      const delFts = this.db.prepare('DELETE FROM kb_chunks_fts WHERE chunk_id = ?')
      for (const old of oldChunks) {
        delFts.run(old.chunk_id)
      }
      this.db.prepare('DELETE FROM kb_documents WHERE doc_id = ?').run(docId)
    })
  }

  listKbChunksByDoc(docId: string): KbChunkRecord[] {
    if (!this.memory.allowed(docId)) return []
    const rows = this.db
      .prepare(
        `SELECT c.*, d.vault_id, d.rel_path
         FROM kb_chunks c
         JOIN kb_documents d ON d.doc_id = c.doc_id
         WHERE c.doc_id = ?
         ORDER BY c.start_line ASC`,
      )
      .all(docId) as Array<Record<string, unknown>>
    return rows.map((r) => this.mapChunkRow(r))
  }

  getKbChunkByIdOrShort(id: string): KbChunkRecord | null {
    let row = this.db
      .prepare(
        `SELECT c.*, d.vault_id, d.rel_path
         FROM kb_chunks c
         JOIN kb_documents d ON d.doc_id = c.doc_id
         WHERE c.short_id = ? OR c.chunk_id = ?`,
      )
      .get(id, id) as Record<string, unknown> | undefined

    if (!row) {
      // Also allow matching by rel_path or rel_path#heading without vault prefix
      row = this.db
        .prepare(
          `SELECT c.*, d.vault_id, d.rel_path
           FROM kb_chunks c
           JOIN kb_documents d ON d.doc_id = c.doc_id
           WHERE d.rel_path = ? OR c.chunk_id LIKE ?
           ORDER BY c.level ASC, c.start_line ASC
           LIMIT 1`,
        )
        .get(id, `%:${id}`) as Record<string, unknown> | undefined
    }
    return row && this.memory.allowed(String(row.doc_id)) ? this.mapChunkRow(row) : null
  }

  findLinkedChunks(refs: Array<{ ref?: string; tag?: string }>): KbChunkRecord[] {
    const results = new Map<string, KbChunkRecord>()
    for (const link of refs) {
      if (link.ref) {
        const refClean = link.ref.trim()
        const rows = this.db
          .prepare(
            `SELECT c.*, d.vault_id, d.rel_path
             FROM kb_chunks c
             JOIN kb_documents d ON d.doc_id = c.doc_id
             WHERE d.rel_path = ? OR c.chunk_id = ? OR c.chunk_id LIKE ? OR c.short_id = ?
             ORDER BY c.level DESC, c.start_line ASC
             LIMIT 25`,
          )
          .all(refClean, refClean, `%:${refClean}%`, refClean) as Array<Record<string, unknown>>
        for (const r of rows) {
          const mapped = this.mapChunkRow(r)
          results.set(mapped.chunk_id, mapped)
        }
      }
      if (link.tag) {
        const rows = this.db
          .prepare(
            `SELECT c.*, d.vault_id, d.rel_path
             FROM kb_chunks c
             JOIN kb_documents d ON d.doc_id = c.doc_id
             WHERE EXISTS (SELECT 1 FROM json_each(d.tags_json) WHERE value = ?) AND c.level = 2
             ORDER BY d.rel_path ASC, c.start_line ASC
             LIMIT 20`,
          )
          .all(link.tag) as Array<Record<string, unknown>>
        for (const r of rows) {
          const mapped = this.mapChunkRow(r)
          results.set(mapped.chunk_id, mapped)
        }
      }
    }
    return [...results.values()]
  }

  private mapChunkRow(r: Record<string, unknown>): KbChunkRecord {
    return {
      chunk_id: String(r.chunk_id),
      short_id: String(r.short_id),
      doc_id: String(r.doc_id),
      vault_id: r.vault_id ? String(r.vault_id) : undefined,
      rel_path: r.rel_path ? String(r.rel_path) : undefined,
      level: Number(r.level),
      heading: String(r.heading),
      trigger_text: String(r.trigger_text),
      content: String(r.content),
      start_line: Number(r.start_line),
      end_line: Number(r.end_line),
      content_fingerprint: String(r.content_fingerprint),
      score: r.score !== undefined ? Number(r.score) : undefined,
    }
  }

  // -------------------- Rejections --------------------

  replaceAllRejections(items: RejectionItem[]): void {
    this.tx(() => {
      this.db.prepare('DELETE FROM rejections').run()
      const ins = this.db.prepare(
        `INSERT INTO rejections (id, scope, workflow_id, node_id, baseline_id, title, reason, source_proposal_id, active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const item of items) {
        ins.run(
          item.id,
          item.scope,
          item.workflow_id ?? null,
          item.node_id ?? null,
          item.baseline_id ?? null,
          this.redactor.redact(item.title),
          this.redactor.redact(item.reason),
          item.source_proposal_id ?? null,
          item.active ? 1 : 0,
          item.created_at,
        )
      }
    })
  }

  listRejections(onlyActive = false): RejectionItem[] {
    const rows = (
      onlyActive
        ? this.db.prepare('SELECT * FROM rejections WHERE active = 1 ORDER BY created_at DESC').all()
        : this.db.prepare('SELECT * FROM rejections ORDER BY created_at DESC').all()
    ) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      id: String(r.id),
      scope: r.scope as RejectionItem['scope'],
      workflow_id: r.workflow_id ? String(r.workflow_id) : undefined,
      node_id: r.node_id ? String(r.node_id) : undefined,
      baseline_id: r.baseline_id ? String(r.baseline_id) : undefined,
      title: String(r.title),
      reason: String(r.reason),
      source_proposal_id: r.source_proposal_id ? String(r.source_proposal_id) : undefined,
      active: Boolean(r.active),
      created_at: String(r.created_at),
    }))
  }

  matchRejections(workflowId?: string | null, nodeId?: string | null, baselineId?: string | null): RejectionItem[] {
    return this.listRejections(true).filter((r) => {
      if (r.scope === 'global') return true
      if (r.scope === 'baseline') return Boolean(baselineId && r.baseline_id === baselineId)
      if (r.scope === 'workflow_node') {
        if (r.workflow_id !== workflowId || (r.baseline_id && r.baseline_id !== baselineId)) return false
        return !r.node_id || r.node_id === nodeId
      }
      return false
    })
  }

  // -------------------- Tasks, Events, Checks & Snapshots --------------------

  pinWorkflow(taskId: string, workflow: WorkflowRecord, baselineId: string | null): void {
    const hash = fingerprint(workflow.parsed)
    this.db.prepare('INSERT OR IGNORE INTO workflow_versions(hash, definition) VALUES (?, ?)').run(
      hash, JSON.stringify(workflow.parsed),
    )
    const baselineHash = baselineId ? this.getBaseline(baselineId)?.file_hash ?? null : null
    this.db.prepare('INSERT OR REPLACE INTO task_versions(task_id, workflow_hash, baseline_hash) VALUES (?, ?, ?)')
      .run(taskId, hash, baselineHash)
  }

  taskWorkflow(task: TaskRecord): WorkflowRecord | null {
    if (!task.workflow_id) return null
    const row = this.db.prepare(`SELECT v.definition, v.hash FROM task_versions t
      JOIN workflow_versions v ON t.workflow_hash = v.hash WHERE t.task_id = ?`).get(task.id)
    if (!row) return null
    const parsed = JSON.parse(String(row.definition)) as WorkflowRecord['parsed']
    return {
      id: parsed.id, name: parsed.name, summary: parsed.summary, parsed, file_hash: String(row.hash),
      file_path: '', raw_yaml: '', updated_at: task.created_at,
    }
  }

  versionStatus(task: TaskRecord) {
    const pinned = this.db.prepare('SELECT * FROM task_versions WHERE task_id = ?').get(task.id)
    const live = task.workflow_id ? this.getWorkflow(task.workflow_id) : null
    const hash = live ? fingerprint(live.parsed) : null
    const currentBaseline = task.baseline_id ? this.getBaseline(task.baseline_id)?.file_hash : null
    return {
      pinned: pinned?.workflow_hash ?? null, current: hash,
      missing: Boolean(task.workflow_id && !pinned), changed: Boolean(pinned && pinned.workflow_hash !== hash),
      baseline_changed: Boolean(pinned && pinned.baseline_hash !== currentBaseline),
    }
  }

  createTaskWithEvent(
    task: Omit<TaskRecord, 'revision' | 'attempt' | 'pending'> & { pending?: PendingDecision | null },
    eventType: string,
    payload: Record<string, unknown>,
    actor: TaskEventRecord['actor'] = 'agent',
  ): { task: TaskRecord; eventSeq: number } {
    return this.tx(() => {
      const sanitizedInputs = this.redactor.redactValue(task.inputs)
      const sanitizedOutputs = this.redactor.redactValue(task.outputs)
      this.db
        .prepare(
          `INSERT INTO tasks (id, title, mode, workflow_id, baseline_id, status, wait_reason, policy, current_node_id, inputs_json, outputs_json, visit_counts_json, depends_on_json, source, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          task.id,
          this.redactor.redact(task.title),
          task.mode,
          task.workflow_id,
          task.baseline_id,
          task.status,
          task.wait_reason ? this.redactor.redact(task.wait_reason) : null,
          task.policy,
          task.current_node_id,
          JSON.stringify(sanitizedInputs),
          JSON.stringify(sanitizedOutputs),
          JSON.stringify(task.visit_counts),
          JSON.stringify(task.depends_on),
          task.source,
          task.created_at,
          task.updated_at,
        )

      if (task.workflow_id) {
        const wf = this.getWorkflow(task.workflow_id)
        if (wf) this.pinWorkflow(task.id, wf, task.baseline_id)
      }
      if (task.pending) {
        this.db.prepare('UPDATE tasks SET pending_json = ? WHERE id = ?').run(JSON.stringify(task.pending), task.id)
      }
      const eventSeq = this.appendTaskEventInternal(task.id, task.current_node_id, eventType, payload, actor)
      return { task: this.getTask(task.id)!, eventSeq }
    })
  }

  /**
   * Atomically writes check results, appends event, and updates projected task state inside BEGIN IMMEDIATE.
   */
  transitionTaskAtomically(params: {
    taskId: string
    status: TaskStatus
    expectedRevision: number
    inputs?: Record<string, string>
    pending?: PendingDecision | null
    nextAttempt?: boolean
    waitReason?: string | null
    currentNodeId?: string | null
    outputs?: Record<string, Record<string, unknown>>
    visitCounts?: VisitCounts
    checkResults?: Array<{ nodeId: string; checkId: string; status: CheckStatus; detail: string }>
    eventNodeId?: string | null
    eventType: string
    eventPayload: Record<string, unknown>
    actor: TaskEventRecord['actor']
  }): { task: TaskRecord; eventSeq: number } {
    return this.tx(() => {
      const existing = this.getTask(params.taskId)
      if (!existing) throw new Error(`Task not found: ${params.taskId}`)

      if (existing.revision !== params.expectedRevision) throw new CommandError('STALE_REVISION', '任务已更新。')
      if (existing.status === 'completed' || existing.status === 'cancelled') {
        throw new CommandError('TERMINAL_TASK', '任务已结束。')
      }
      const now = nowIso()

      if (params.checkResults && params.checkResults.length > 0) {
        const insCheck = this.db.prepare(
          `INSERT INTO task_check_results (task_id, node_id, check_id, status, detail, checked_at, attempt)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        for (const cr of params.checkResults) {
          insCheck.run(params.taskId, cr.nodeId, cr.checkId, cr.status, this.redactor.redact(cr.detail), now, existing.attempt)
        }
      }

      const nextOutputs = params.outputs ? this.redactor.redactValue(params.outputs) : existing.outputs
      const nextVisits = params.visitCounts ?? existing.visit_counts
      const nextNode = params.currentNodeId !== undefined ? params.currentNodeId : existing.current_node_id
      const nextWaitReason =
        params.waitReason !== undefined
          ? params.waitReason
            ? this.redactor.redact(params.waitReason)
            : null
          : existing.wait_reason

      const updated = this.db
        .prepare(
          `UPDATE tasks
           SET status = ?, revision = revision + 1, attempt = attempt + ?, pending_json = ?,
               wait_reason = ?,
               current_node_id = ?,
               inputs_json = ?, outputs_json = ?,
               visit_counts_json = ?,
               updated_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(
          params.status,
          params.nextAttempt ? 1 : 0,
          params.pending ? JSON.stringify(this.redactor.redactValue(params.pending)) : null,
          nextWaitReason,
          nextNode,
          JSON.stringify(params.inputs ? this.redactor.redactValue(params.inputs) : existing.inputs),
          JSON.stringify(nextOutputs),
          JSON.stringify(nextVisits),
          now,
          params.taskId,
          params.expectedRevision,
        )
      if (!updated.changes) throw new CommandError('STALE_REVISION', '任务已更新。')

      const eventSeq = this.appendTaskEventInternal(
        params.taskId,
        params.eventNodeId !== undefined ? params.eventNodeId : existing.current_node_id,
        params.eventType,
        { ...params.eventPayload, attempt: existing.attempt, revision: existing.revision + 1 },
        params.actor,
      )

      // Unblock dependent tasks if this task completed
      if (params.status === 'completed') {
        this.refreshDependentBlockedTasksInternal()
      }

      return { task: this.getTask(params.taskId)!, eventSeq }
    })
  }

  appendTaskEvent(
    taskId: string,
    nodeId: string | null,
    eventType: string,
    payload: Record<string, unknown>,
    actor: TaskEventRecord['actor'] = 'agent',
  ): number {
    return this.tx(() => this.appendTaskEventInternal(taskId, nodeId, eventType, payload, actor))
  }

  private appendTaskEventInternal(
    taskId: string,
    nodeId: string | null,
    eventType: string,
    payload: Record<string, unknown>,
    actor: TaskEventRecord['actor'],
  ): number {
    const cleanPayload = this.redactor.redactValue(payload)
    const res = this.db
      .prepare(
        `INSERT INTO task_events (task_id, node_id, event_type, payload_json, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(taskId, nodeId, eventType, JSON.stringify(cleanPayload), actor, nowIso())
    return Number(res.lastInsertRowid)
  }

  private refreshDependentBlockedTasksInternal(): void {
    const blocked = this.listTasks({ status: 'blocked' })
    for (const t of blocked) {
      if (t.depends_on.length === 0 || t.pending) continue
      const allDone = t.depends_on.every((depId) => {
        const dep = this.getTask(depId)
        return dep?.status === 'completed'
      })
      if (allDone && t.wait_reason?.startsWith('depends_on:')) {
        const workflow = this.taskWorkflow(t)
        const node = workflow?.parsed.nodes.find(n => n.id === t.current_node_id)
        const writeGate = t.policy === 'non_destructive' && node?.permission === 'mutating'
        const pending: PendingDecision | null = writeGate ? {
          kind: 'write', workflow_hash: this.getWorkflow(workflow!.id)?.file_hash ?? '',
          baseline_hash: t.baseline_id ? this.getBaseline(t.baseline_id)?.file_hash ?? null : null,
        } : null
        this.db.prepare(`UPDATE tasks SET status = ?, wait_reason = ?, pending_json = ?,
          revision = revision + 1, updated_at = ? WHERE id = ?`)
          .run(writeGate ? 'needs_you' : 'ready', writeGate ? 'non_destructive_mutating_node:' + node!.id : null,
            pending ? JSON.stringify(pending) : null, nowIso(), t.id)
        this.appendTaskEventInternal(t.id, t.current_node_id, 'dependencies_resolved', {}, 'system')
      }
    }
  }

  getTask(id: string): TaskRecord | null {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return r ? this.mapTaskRow(r) : null
  }

  completedSince(since: string): TaskRecord[] {
    const rows = this.db.prepare("SELECT * FROM tasks WHERE status = 'completed' AND updated_at >= ? ORDER BY updated_at DESC, id")
      .all(new Date(since).toISOString()) as Array<Record<string, unknown>>
    return rows.map(row => this.mapTaskRow(row))
  }

  listTasks(opts?: { status?: TaskStatus; includeCompleted?: boolean; all?: boolean }): TaskRecord[] {
    let rows: Array<Record<string, unknown>>
    if (opts?.status) {
      rows = this.db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY updated_at DESC, id').all(opts.status) as Array<
        Record<string, unknown>
      >
    } else if (opts?.includeCompleted === false) {
      rows = this.db
        .prepare("SELECT * FROM tasks WHERE status NOT IN ('completed', 'cancelled') ORDER BY updated_at DESC, id")
        .all() as Array<Record<string, unknown>>
    } else {
      rows = this.db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC, id' + (opts?.all ? '' : ' LIMIT 200')).all() as Array<
        Record<string, unknown>
      >
    }
    return rows.map((r) => this.mapTaskRow(r))
  }

  listTaskEvents(taskId: string): TaskEventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY seq ASC')
      .all(taskId) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      seq: Number(r.seq),
      task_id: String(r.task_id),
      node_id: r.node_id ? String(r.node_id) : null,
      event_type: String(r.event_type),
      payload: JSON.parse(String(r.payload_json)),
      actor: r.actor as TaskEventRecord['actor'],
      created_at: String(r.created_at),
    }))
  }

  listTaskCheckResults(taskId: string): TaskCheckResultRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM task_check_results WHERE task_id = ? ORDER BY id ASC')
      .all(taskId) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      id: Number(r.id),
      task_id: String(r.task_id),
      node_id: String(r.node_id),
      check_id: String(r.check_id),
      attempt: Number(r.attempt),
      status: r.status as CheckStatus,
      detail: String(r.detail),
      checked_at: String(r.checked_at),
    }))
  }

  saveGitSnapshot(snap: GitSnapshotRecord): void {
    this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO git_snapshots (id, task_id, node_id, phase, repo_path, ref_name, commit_sha, dirty_files_count, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          snap.id,
          snap.task_id,
          snap.node_id,
          snap.phase,
          snap.repo_path,
          snap.ref_name,
          snap.commit_sha,
          snap.dirty_files_count,
          snap.created_at,
        )
      this.appendTaskEventInternal(
        snap.task_id,
        snap.node_id,
        'snapshot_saved',
        { snapshot_id: snap.id, phase: snap.phase, ref_name: snap.ref_name, commit_sha: snap.commit_sha },
        'system',
      )
    })
  }

  listGitSnapshots(taskId: string): GitSnapshotRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM git_snapshots WHERE task_id = ? ORDER BY created_at ASC')
      .all(taskId) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      id: String(r.id),
      task_id: String(r.task_id),
      node_id: String(r.node_id),
      phase: r.phase as 'before' | 'after',
      repo_path: String(r.repo_path),
      ref_name: String(r.ref_name),
      commit_sha: String(r.commit_sha),
      dirty_files_count: Number(r.dirty_files_count),
      created_at: String(r.created_at),
    }))
  }

  getGitSnapshot(snapId: string): GitSnapshotRecord | null {
    const r = this.db.prepare('SELECT * FROM git_snapshots WHERE id = ?').get(snapId) as
      | Record<string, unknown>
      | undefined
    if (!r) return null
    return {
      id: String(r.id),
      task_id: String(r.task_id),
      node_id: String(r.node_id),
      phase: r.phase as 'before' | 'after',
      repo_path: String(r.repo_path),
      ref_name: String(r.ref_name),
      commit_sha: String(r.commit_sha),
      dirty_files_count: Number(r.dirty_files_count),
      created_at: String(r.created_at),
    }
  }

  private mapTaskRow(r: Record<string, unknown>): TaskRecord {
    const rawVisits = r.visit_counts_json ? JSON.parse(String(r.visit_counts_json)) : {}
    return {
      id: String(r.id),
      title: String(r.title),
      revision: Number(r.revision),
      attempt: Number(r.attempt),
      pending: r.pending_json ? JSON.parse(String(r.pending_json)) : null,
      mode: r.mode as 'workflow' | 'freeform',
      workflow_id: r.workflow_id ? String(r.workflow_id) : null,
      baseline_id: r.baseline_id ? String(r.baseline_id) : null,
      status: r.status as TaskStatus,
      wait_reason: r.wait_reason ? String(r.wait_reason) : null,
      policy: r.policy as TaskRecord['policy'],
      current_node_id: r.current_node_id ? String(r.current_node_id) : null,
      inputs: JSON.parse(String(r.inputs_json || '{}')),
      outputs: JSON.parse(String(r.outputs_json || '{}')),
      visit_counts: {
        nodes: rawVisits.nodes ?? {},
        edges: rawVisits.edges ?? {},
        extra_node_quota: rawVisits.extra_node_quota ?? {},
      },
      depends_on: JSON.parse(String(r.depends_on_json || '[]')),
      source: String(r.source),
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    }
  }

  // -------------------- Staging Memory Proposals --------------------

  createProposal(prop: MemoryProposalRecord): MemoryProposalRecord {
    const cleanMd = this.redactor.redact(prop.proposed_markdown)
    const cleanEvidence = this.redactor.redact(prop.evidence_summary)
    const cleanTitle = this.redactor.redact(prop.title)
    const cleanTrigger = prop.trigger_text ? this.redactor.redact(prop.trigger_text) : null

    this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO memory_proposals (
             id, task_id, workflow_id, node_id, baseline_id, title, action_type,
             vault_id, target_rel_path, target_heading, proposed_markdown, trigger_text,
             evidence_summary, base_file_hash, status, created_at, reviewed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          prop.id,
          prop.task_id,
          prop.workflow_id,
          prop.node_id,
          prop.baseline_id,
          cleanTitle,
          prop.action_type,
          prop.vault_id,
          prop.target_rel_path,
          prop.target_heading,
          cleanMd,
          cleanTrigger,
          cleanEvidence,
          prop.base_file_hash,
          prop.status,
          prop.created_at,
          prop.reviewed_at,
        )
    })
    return this.getProposal(prop.id)!
  }

  getProposal(id: string): MemoryProposalRecord | null {
    const r = this.db.prepare('SELECT * FROM memory_proposals WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined
    return r ? this.mapProposalRow(r) : null
  }

  listProposals(status?: 'pending' | 'approved' | 'rejected'): MemoryProposalRecord[] {
    const rows = (
      status
        ? this.db
            .prepare('SELECT * FROM memory_proposals WHERE status = ? ORDER BY created_at DESC')
            .all(status)
        : this.db.prepare('SELECT * FROM memory_proposals ORDER BY created_at DESC LIMIT 100').all()
    ) as Array<Record<string, unknown>>
    return rows.map((r) => this.mapProposalRow(r))
  }

  updateProposalStatus(
    id: string,
    status: 'approved' | 'rejected',
    updates?: Partial<Pick<MemoryProposalRecord, 'proposed_markdown' | 'target_heading' | 'base_file_hash' | 'target_rel_path' | 'action_type'>>,
  ): MemoryProposalRecord {
    this.tx(() => {
      const existing = this.getProposal(id)
      if (!existing) throw new Error(`Proposal not found: ${id}`)
      if (existing.status !== 'pending' || (status === 'rejected' &&
        this.db.prepare('SELECT 1 FROM writeback_journal WHERE proposal_id = ?').get(id))) {
        throw new CommandError('STALE_PROPOSAL', '提案已处理或正在写入。')
      }
      const md =
        updates?.proposed_markdown !== undefined
          ? this.redactor.redact(updates.proposed_markdown)
          : existing.proposed_markdown
      const heading = updates?.target_heading !== undefined ? updates.target_heading : existing.target_heading
      const baseHash = updates?.base_file_hash !== undefined ? updates.base_file_hash : existing.base_file_hash
      this.db
        .prepare(
          `UPDATE memory_proposals
           SET status = ?, proposed_markdown = ?, target_heading = ?, base_file_hash = ?, reviewed_at = ?,
               target_rel_path = ?, action_type = ? WHERE id = ? AND status = 'pending'`,
        )
        .run(status, md, heading, baseHash, nowIso(), updates?.target_rel_path ?? existing.target_rel_path,
          updates?.action_type ?? existing.action_type, id)
    })
    return this.getProposal(id)!
  }

  private mapProposalRow(r: Record<string, unknown>): MemoryProposalRecord {
    return {
      id: String(r.id),
      task_id: r.task_id ? String(r.task_id) : null,
      workflow_id: r.workflow_id ? String(r.workflow_id) : null,
      node_id: r.node_id ? String(r.node_id) : null,
      baseline_id: r.baseline_id ? String(r.baseline_id) : null,
      title: String(r.title),
      action_type: r.action_type as MemoryProposalRecord['action_type'],
      vault_id: String(r.vault_id),
      target_rel_path: String(r.target_rel_path),
      target_heading: r.target_heading ? String(r.target_heading) : null,
      proposed_markdown: String(r.proposed_markdown),
      trigger_text: r.trigger_text ? String(r.trigger_text) : null,
      evidence_summary: String(r.evidence_summary),
      base_file_hash: r.base_file_hash ? String(r.base_file_hash) : null,
      status: r.status as MemoryProposalRecord['status'],
      created_at: String(r.created_at),
      reviewed_at: r.reviewed_at ? String(r.reviewed_at) : null,
    }
  }

  // -------------------- Assets --------------------

  replaceAssetLogs(items: AssetLogRecord[]): void {
    this.tx(() => {
      this.db.exec('DELETE FROM temp.asset_logs')
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO temp.asset_logs (id, archive_id, dir_name, abs_path, mtime_ms, has_summary, has_clusters, has_report, app_version, sdk_version, summary_excerpt, indexed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const item of items) {
        stmt.run(
          item.id,
          item.archive_id,
          item.dir_name,
          item.abs_path,
          item.mtime_ms,
          item.has_summary ? 1 : 0,
          item.has_clusters ? 1 : 0,
          item.has_report ? 1 : 0,
          item.app_version,
          item.sdk_version,
          this.redactor.redact(item.summary_excerpt),
          item.indexed_at,
        )
      }
    })
  }

  queryAssetLogs(query?: string, archiveId?: string, limit = 30): AssetLogRecord[] {
    let sql = 'SELECT * FROM temp.asset_logs WHERE 1=1'
    const args: Array<string | number> = []
    if (archiveId) {
      sql += ' AND archive_id = ?'
      args.push(archiveId)
    }
    if (query?.trim()) {
      sql += ' AND (dir_name LIKE ? OR summary_excerpt LIKE ? OR app_version LIKE ? OR sdk_version LIKE ?)'
      const q = `%${query.trim()}%`
      args.push(q, q, q, q)
    }
    sql += ' ORDER BY mtime_ms DESC LIMIT ?'
    args.push(limit)
    const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      id: String(r.id),
      archive_id: String(r.archive_id),
      dir_name: String(r.dir_name),
      abs_path: String(r.abs_path),
      mtime_ms: Number(r.mtime_ms),
      has_summary: Boolean(r.has_summary),
      has_clusters: Boolean(r.has_clusters),
      has_report: Boolean(r.has_report),
      app_version: r.app_version ? String(r.app_version) : null,
      sdk_version: r.sdk_version ? String(r.sdk_version) : null,
      summary_excerpt: String(r.summary_excerpt),
      indexed_at: String(r.indexed_at),
    }))
  }

  replaceAssetSessions(items: AssetSessionRecord[]): void {
    this.tx(() => {
      this.db.exec('DELETE FROM temp.asset_sessions')
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO temp.asset_sessions (id, host_type, session_path, title, mtime_ms, excerpt, indexed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const item of items) {
        stmt.run(
          item.id,
          item.host_type,
          item.session_path,
          this.redactor.redact(item.title),
          item.mtime_ms,
          this.redactor.redact(item.excerpt),
          item.indexed_at,
        )
      }
    })
  }

  queryAssetSessions(query?: string, limit = 30): AssetSessionRecord[] {
    let sql = 'SELECT * FROM temp.asset_sessions WHERE 1=1'
    const args: Array<string | number> = []
    if (query?.trim()) {
      sql += ' AND (title LIKE ? OR excerpt LIKE ? OR host_type LIKE ?)'
      const q = `%${query.trim()}%`
      args.push(q, q, q)
    }
    sql += ' ORDER BY mtime_ms DESC LIMIT ?'
    args.push(limit)
    const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      id: String(r.id),
      host_type: r.host_type as AssetSessionRecord['host_type'],
      session_path: String(r.session_path),
      title: String(r.title),
      mtime_ms: Number(r.mtime_ms),
      excerpt: String(r.excerpt),
      indexed_at: String(r.indexed_at),
    }))
  }

  // -------------------- Automations --------------------

  upsertAutomation(auto: AutomationRecord): AutomationRecord {
    this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO automations (
             id, name, cron_expr, enabled, allow_overlap, timeout_sec,
             workflow_id, baseline_id, runner_id, inputs_json, prompt_override,
             policy, last_run_at, next_run_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             cron_expr = excluded.cron_expr,
             enabled = excluded.enabled,
             allow_overlap = excluded.allow_overlap,
             timeout_sec = excluded.timeout_sec,
             workflow_id = excluded.workflow_id,
             baseline_id = excluded.baseline_id,
             runner_id = excluded.runner_id,
             inputs_json = excluded.inputs_json,
             prompt_override = excluded.prompt_override,
             policy = excluded.policy,
             last_run_at = excluded.last_run_at,
             next_run_at = excluded.next_run_at`,
        )
        .run(
          auto.id,
          auto.name,
          auto.cron_expr,
          auto.enabled ? 1 : 0,
          auto.allow_overlap ? 1 : 0,
          auto.timeout_sec,
          auto.workflow_id,
          auto.baseline_id,
          auto.runner_id,
          JSON.stringify(this.redactor.redactValue(auto.inputs)),
          this.redactor.redact(auto.prompt_override),
          auto.policy,
          auto.last_run_at,
          auto.next_run_at,
          auto.created_at,
        )
    })
    return this.getAutomation(auto.id)!
  }

  deleteAutomation(id: string): void {
    this.db.prepare('DELETE FROM automations WHERE id = ?').run(id)
  }

  getAutomation(id: string): AutomationRecord | null {
    const r = this.db.prepare('SELECT * FROM automations WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined
    return r ? this.mapAutomationRow(r) : null
  }

  listAutomations(): AutomationRecord[] {
    const rows = this.db.prepare('SELECT * FROM automations ORDER BY created_at ASC').all() as Array<
      Record<string, unknown>
    >
    return rows.map((r) => this.mapAutomationRow(r))
  }

  insertAutomationRun(run: AutomationRunRecord): AutomationRunRecord {
    this.db
      .prepare(
        `INSERT INTO automation_runs (id, automation_id, task_id, status, pid, exit_code, log_path, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.automation_id,
        run.task_id,
        run.status,
        run.pid,
        run.exit_code,
        run.log_path,
        run.started_at,
        run.finished_at,
      )
    return this.getAutomationRun(run.id)!
  }

  updateAutomationRun(
    id: string,
    patch: { status?: AutomationRunStatus; pid?: number | null; exit_code?: number | null; finished_at?: string | null; task_id?: string | null },
  ): AutomationRunRecord | null {
    const cur = this.getAutomationRun(id)
    if (!cur) return null
    this.db
      .prepare(
        `UPDATE automation_runs
         SET status = ?, pid = ?, exit_code = ?, finished_at = ?, task_id = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        patch.pid !== undefined ? patch.pid : cur.pid,
        patch.exit_code !== undefined ? patch.exit_code : cur.exit_code,
        patch.finished_at !== undefined ? patch.finished_at : cur.finished_at,
        patch.task_id !== undefined ? patch.task_id : cur.task_id,
        id,
      )
    return this.getAutomationRun(id)
  }

  getAutomationRun(id: string): AutomationRunRecord | null {
    const r = this.db.prepare('SELECT * FROM automation_runs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined
    return r ? this.mapAutomationRunRow(r) : null
  }

  listAutomationRuns(automationId?: string, limit = 40): AutomationRunRecord[] {
    const rows = (
      automationId
        ? this.db
            .prepare('SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY started_at DESC LIMIT ?')
            .all(automationId, limit)
        : this.db.prepare('SELECT * FROM automation_runs ORDER BY started_at DESC LIMIT ?').all(limit)
    ) as Array<Record<string, unknown>>
    return rows.map((r) => this.mapAutomationRunRow(r))
  }

  private mapAutomationRow(r: Record<string, unknown>): AutomationRecord {
    return {
      id: String(r.id),
      name: String(r.name),
      cron_expr: r.cron_expr ? String(r.cron_expr) : null,
      enabled: Boolean(r.enabled),
      allow_overlap: Boolean(r.allow_overlap),
      timeout_sec: Number(r.timeout_sec),
      workflow_id: String(r.workflow_id),
      baseline_id: r.baseline_id ? String(r.baseline_id) : null,
      runner_id: String(r.runner_id),
      inputs: JSON.parse(String(r.inputs_json || '{}')),
      prompt_override: String(r.prompt_override || ''),
      policy: r.policy as AutomationRecord['policy'],
      last_run_at: r.last_run_at ? String(r.last_run_at) : null,
      next_run_at: r.next_run_at ? String(r.next_run_at) : null,
      created_at: String(r.created_at),
    }
  }

  private mapAutomationRunRow(r: Record<string, unknown>): AutomationRunRecord {
    return {
      id: String(r.id),
      automation_id: String(r.automation_id),
      task_id: r.task_id ? String(r.task_id) : null,
      status: r.status as AutomationRunStatus,
      pid: r.pid !== null && r.pid !== undefined ? Number(r.pid) : null,
      exit_code: r.exit_code !== null && r.exit_code !== undefined ? Number(r.exit_code) : null,
      log_path: String(r.log_path),
      started_at: String(r.started_at),
      finished_at: r.finished_at ? String(r.finished_at) : null,
    }
  }
}
