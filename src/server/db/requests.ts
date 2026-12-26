import { randomUUID } from 'node:crypto'
import { sha256Text } from '../sync/write-queue.js'
import type { AetherStore } from './store.js'

export class CommandError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(`${code}: ${message}`)
  }
}

// Sort object keys, including nested output maps. Never persist the raw request.
export function fingerprint(value: unknown): string {
  return sha256Text(JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
      : item,
  ))
}

export function issueReview(store: AetherStore, subject: string, binding: unknown): string {
  const id = randomUUID()
  const now = Date.now()
  store.db.prepare('DELETE FROM review_tickets WHERE expires_at <= ?').run(now)
  store.db.prepare('INSERT INTO review_tickets VALUES (?, ?, ?, ?)').run(id, subject, fingerprint(binding), now + 600_000)
  return id
}

export function requireReview(store: AetherStore, subject: string, id: string, binding: unknown): void {
  const row = store.db.prepare('SELECT binding, expires_at FROM review_tickets WHERE request_id = ? AND subject = ?')
    .get(id, subject)
  if (!row || Number(row.expires_at) <= Date.now() || row.binding !== fingerprint(binding)) {
    throw new CommandError('STALE_REVIEW', '审阅已失效或内容发生改变，请重新查看并确认。')
  }
}

// Receipt lookup always precedes state/revision checks, even after a restart.
export class CommandRequest {
  readonly digest: string
  constructor(
    private readonly store: AetherStore,
    readonly subject: string,
    readonly id: string,
    payload: unknown,
  ) {
    if (typeof id !== 'string' || !id.trim() || id.length > 128) {
      throw new CommandError('REQUEST_ID_REQUIRED', '缺少有效的 request_id。', 400)
    }
    this.digest = fingerprint(payload)
  }

  replay<T>(): T | undefined {
    const row = this.store.db.prepare('SELECT * FROM command_receipts WHERE subject = ? AND request_id = ?')
      .get(this.subject, this.id)
    if (!row) return undefined
    if (row.fingerprint !== this.digest) {
      throw new CommandError('REQUEST_ID_CONFLICT', '该请求编号已用于不同的内容。')
    }
    if (row.response_json === null) throw new CommandError('IN_PROGRESS', '操作尚未完成，请先核对状态。')
    if (row.response_json === 'null') throw new CommandError('CHECK_INTERRUPTED', '上次检查结果不确定，请核对后重新审阅。')
    return JSON.parse(String(row.response_json)) as T
  }

  // Reserve outside the final transaction only when a command has external effects.
  reserve(): void {
    const result = this.store.db.prepare(
      'INSERT OR IGNORE INTO command_receipts(subject, request_id, fingerprint, owner_pid, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(this.subject, this.id, this.digest, process.pid, new Date().toISOString())
    if (!result.changes) throw new CommandError('IN_PROGRESS', '该对象上仍有操作待核对。')
  }

  // Called inside the same transaction as the state change and its event.
  finish<T>(response: T): T {
    return finishReceipt(this.store, this.subject, this.id, this.digest, response)
  }
}

export function finishReceipt<T>(store: AetherStore, subject: string, requestId: string, digest: string, response: T): T {
  const json = JSON.stringify(response)
  const result = store.db.prepare(
    'UPDATE command_receipts SET response_json = ?, owner_pid = NULL WHERE subject = ? AND request_id = ? AND fingerprint = ? AND response_json IS NULL',
  ).run(json, subject, requestId, digest)
  if (!result.changes) throw new CommandError('STALE_REQUEST', '请求已被处理，请刷新。')
  store.db.prepare('DELETE FROM review_tickets WHERE subject = ?').run(subject)
  return JSON.parse(json) as T
}
