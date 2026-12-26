import { existsSync, readFileSync, statSync } from 'node:fs'
import YAML from 'yaml'
import { CommandError, CommandRequest, finishReceipt, issueReview, requireReview } from '../db/requests.js'
import { publishMarkdown, readMarkdown, recoverStaging, resolveSafeVaultTarget } from './publish.js'
import { RejectionsFileSchema } from '../../shared/schemas.js'
import type { MemoryProposalRecord, ProposalActionType, RejectionItem, VaultConfig } from '../../shared/types.js'
import type { AetherStore } from '../db/store.js'
import { genId, nowIso } from '../db/store.js'
import { SerialWriteQueue, sha256Text } from '../sync/write-queue.js'
import { parseMarkdownDocument } from './parser.js'

export class WritebackConflictError extends Error {
  readonly expectedHash: string | null
  readonly actualHash: string | null
  constructor(message: string, expectedHash: string | null, actualHash: string | null) {
    super(message)
    this.name = 'WritebackConflictError'
    this.expectedHash = expectedHash
    this.actualHash = actualHash
  }
}

export interface WritebackPreview {
  request_id: string
  abs_path: string
  file_exists: boolean
  current_hash: string | null
  before_content: string
  after_content: string
  unified_diff: string
  available_headings: string[]
}

function appendBlock(prefix: string, block: string, newline: string): string {
  const missing = !prefix || prefix.endsWith(newline + newline) ? '' : prefix.endsWith(newline) ? newline : newline + newline
  return prefix + missing + block + newline
}

function sectionOffsets(markdown: string) {
  const headings: Array<{ title: string; start: number; end: number }> = []
  let fence = ''
  for (const match of markdown.matchAll(/^.*$/gm)) {
    const line = match[0]
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker) {
      if (!fence) fence = marker
      else if (marker.startsWith(fence) && line.trim() === marker) fence = ''
      continue
    }
    if (fence) continue
    const heading = /^ {0,3}(#{1,2})\s+(.+)$/.exec(line)
    if (!heading) continue
    const prev = headings.at(-1)
    if (prev && prev.end === markdown.length) prev.end = match.index
    if (heading[1] === '##') headings.push({ title: heading[2].trim(), start: match.index, end: markdown.length })
  }
  return headings
}

export function computeMergedMarkdown(params: {
  beforeContent: string
  fileExists: boolean
  actionType: ProposalActionType
  title: string
  targetHeading?: string | null
  proposedMarkdown: string
  triggerText?: string | null
}): string {
  const { beforeContent, fileExists, actionType, title, targetHeading, proposedMarkdown, triggerText } = params
  const trimmedBlock = proposedMarkdown.trim()

  if (actionType === 'new_doc' && fileExists) {
    throw new WritebackConflictError('同名文件已存在。请选择新文件名。', null, sha256Text(beforeContent))
  }
  if (actionType === 'replace_section' && !fileExists) {
    throw new WritebackConflictError('原文件已不存在，请重新预览。', null, null)
  }
  if (!trimmedBlock) throw new Error('提案正文不能为空。')
  if (!fileExists) {
    if (trimmedBlock.startsWith('---')) {
      return `${trimmedBlock}\n`
    }
    const fm: Record<string, unknown> = { tags: ['Aether沉淀'] }
    if (triggerText?.trim()) {
      fm.aether_trigger = triggerText.trim()
    }
    const hasH1 = /^#\s+/m.test(trimmedBlock)
    const body = hasH1 ? trimmedBlock : `# ${title}\n\n${trimmedBlock}`
    return `---\n${YAML.stringify(fm).trim()}\n---\n\n${body}\n`
  }

  // Slice the original bytes by line offsets. Do not normalize unrelated
  // whitespace, fenced code or line endings in a different section.
  const newline = beforeContent.includes('\r\n') ? '\r\n' : '\n'
  const block = trimmedBlock.replace(/\r?\n/g, newline)
  const normalizedTarget = targetHeading?.replace(/^##\s+/, '').trim()
  const headings = sectionOffsets(beforeContent)
  const matches = headings.filter(h => h.title === normalizedTarget)
  if (matches.length > 1 || (actionType === 'replace_section' && matches.length !== 1)) {
    throw new Error('目标二级标题不存在或不唯一，请重新选择。')
  }
  if (matches.length) {
    const { start, end } = matches[0]
    if (actionType === 'replace_section') {
      const replacement = block.startsWith('## ') ? block : '## ' + normalizedTarget + newline + newline + block
      return beforeContent.slice(0, start) + replacement + newline + (end < beforeContent.length ? newline : '') + beforeContent.slice(end)
    }
    return appendBlock(beforeContent.slice(0, end), block, newline) +
      (end < beforeContent.length ? newline : '') + beforeContent.slice(end)
  }
  const content = /^#{2,3} /.test(block) ? block : '## ' + (normalizedTarget || title) + newline + newline + block
  return appendBlock(beforeContent, content, newline)
}

/**
 * Show the changed middle region with up to three unchanged lines on each side.
 */
export function generateUnifiedDiff(relPath: string, before: string, after: string): string {
  if (before === after) return `--- a/${relPath}\n+++ b/${relPath}\n(无差异)`
  const aLines = before ? before.split(/\r?\n/) : []
  const bLines = after ? after.split(/\r?\n/) : []

  let prefixLen = 0
  while (prefixLen < aLines.length && prefixLen < bLines.length && aLines[prefixLen] === bLines[prefixLen]) {
    prefixLen++
  }

  let aEnd = aLines.length - 1
  let bEnd = bLines.length - 1
  while (aEnd >= prefixLen && bEnd >= prefixLen && aLines[aEnd] === bLines[bEnd]) {
    aEnd--
    bEnd--
  }

  const ctxStart = Math.max(0, prefixLen - 3)
  const aCtxEnd = Math.min(aLines.length, aEnd + 4)
  const bCtxEnd = Math.min(bLines.length, bEnd + 4)

  const out: string[] = [
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -${ctxStart + 1},${Math.max(0, aCtxEnd - ctxStart)} +${ctxStart + 1},${Math.max(0, bCtxEnd - ctxStart)} @@`,
  ]

  for (let i = ctxStart; i < prefixLen; i++) {
    out.push(` ${aLines[i]}`)
  }
  for (let i = prefixLen; i <= aEnd; i++) {
    out.push(`-${aLines[i]}`)
  }
  for (let i = prefixLen; i <= bEnd; i++) {
    out.push(`+${bLines[i]}`)
  }
  for (let i = aEnd + 1; i < aCtxEnd; i++) {
    out.push(` ${aLines[i]}`)
  }

  return out.join('\n')
}

type Change = Pick<MemoryProposalRecord, 'action_type' | 'target_rel_path' | 'target_heading' | 'proposed_markdown'>
type Applied = { proposal: MemoryProposalRecord; absPath: string; syncedChunks: number }

function buildPreview(
  store: AetherStore, vault: VaultConfig, proposal: MemoryProposalRecord, overrides: Partial<Change>,
) {
  if (proposal.vault_id !== vault.id) throw new CommandError('VAULT_CHANGED', '知识库已变化。')
  const change: Change = {
    target_rel_path: overrides.target_rel_path ?? proposal.target_rel_path,
    target_heading: overrides.target_heading !== undefined ? overrides.target_heading : proposal.target_heading,
    proposed_markdown: store.redactor.redact(overrides.proposed_markdown ?? proposal.proposed_markdown),
    action_type: overrides.action_type ?? proposal.action_type,
  }
  if (!['new_doc', 'append_section', 'replace_section'].includes(change.action_type)) {
    throw new CommandError('INVALID_ACTION', '未知的写入方式。', 400)
  }
  const path = resolveSafeVaultTarget(vault, change.target_rel_path)
  const current = readMarkdown(path)
  const after = computeMergedMarkdown({
    beforeContent: current.text, fileExists: current.hash !== null,
    actionType: change.action_type, title: proposal.title, targetHeading: change.target_heading,
    proposedMarkdown: change.proposed_markdown, triggerText: proposal.trigger_text,
  })
  const binding = {
    vault_id: vault.id, target_path: path, ...change, before_hash: current.hash,
    after_hash: sha256Text(after), proposal_id: proposal.id,
  }
  return { binding, current, after }
}

export function previewProposalWriteback(
  vault: VaultConfig, proposal: MemoryProposalRecord, overrides: Partial<Change>, store: AetherStore,
): WritebackPreview {
  const { binding, current, after } = buildPreview(store, vault, proposal, overrides)
  if (proposal.status !== 'pending') throw new CommandError('STALE_PROPOSAL', '提案已处理。')
  return {
    request_id: issueReview(store, proposal.id, binding),
    abs_path: binding.target_path, file_exists: current.hash !== null, current_hash: current.hash,
    before_content: current.text, after_content: after,
    unified_diff: generateUnifiedDiff(binding.target_rel_path, current.text, after),
    available_headings: sectionOffsets(current.text).map(h => h.title),
  }
}

export const BACKUP_RETENTION_MS = 7 * 86_400_000

type Journal = ReturnType<typeof buildPreview>['binding'] & {
  request_id: string
  fingerprint: string
  backup: string | null
}

function finishWriteback(store: AetherStore, journal: Journal, text: string): Applied {
  const path = journal.target_path
  const bundle = parseMarkdownDocument({
    vaultId: journal.vault_id, relPath: journal.target_rel_path, absPath: path,
    markdown: text, mtimeMs: statSync(path).mtimeMs,
  })
  return store.tx(() => {
    store.replaceDocumentAndChunks(bundle.doc, bundle.chunks)
    const proposal = store.updateProposalStatus(journal.proposal_id, 'approved', {
      ...journal, base_file_hash: journal.after_hash,
    })
    return finishReceipt(store, journal.proposal_id, journal.request_id, journal.fingerprint,
      { proposal, absPath: path, syncedChunks: bundle.chunks.length })
  })
}

function discardUnpublished(store: AetherStore, row: Journal) {
  store.tx(() => {
    store.db.prepare('DELETE FROM writeback_journal WHERE proposal_id = ? AND request_id = ?').run(row.proposal_id, row.request_id)
    store.db.prepare('DELETE FROM command_receipts WHERE subject = ? AND request_id = ? AND response_json IS NULL')
      .run(row.proposal_id, row.request_id)
    store.db.prepare('DELETE FROM review_tickets WHERE request_id = ?').run(row.request_id)
  })
}

export async function applyProposalWriteback(params: {
  vault: VaultConfig
  store: AetherStore
  writeQueue: SerialWriteQueue
  proposalId: string
  requestId: string
  expectedBaseHash: string | null
  overrides?: Partial<Change>
}): Promise<Applied> {
  const { vault, store, writeQueue, proposalId, requestId, expectedBaseHash, overrides = {} } = params
  return writeQueue.enqueue(() => {
    const request = new CommandRequest(store, proposalId, requestId, {
      operation: 'write', vaultId: vault.id, root: vault.root_path, expectedBaseHash, overrides,
    })
    const prior = request.replay<Applied>()
    if (prior) return prior
    const proposal = store.getProposal(proposalId)
    if (!proposal || proposal.status !== 'pending') throw new CommandError('STALE_PROPOSAL', '提案已处理。')
    const { binding, current, after } = buildPreview(store, vault, proposal, overrides)
    if (current.hash !== expectedBaseHash) {
      throw new WritebackConflictError('目标文件与预览不一致，请重新核对。', expectedBaseHash, current.hash)
    }
    const row: Journal = {
      ...binding, request_id: request.id, fingerprint: request.digest,
      backup: current.hash === null ? null : current.text,
    }
    store.tx(() => {
      requireReview(store, proposalId, request.id, binding)
      if (store.getProposal(proposalId)?.status !== 'pending') throw new CommandError('STALE_PROPOSAL', '提案已处理。')
      request.reserve()
      store.db.prepare(`INSERT INTO writeback_journal
        (proposal_id, request_id, fingerprint, vault_id, target_rel_path, target_path, action_type, target_heading,
         proposed_markdown, before_hash, after_hash, backup, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(row.proposal_id, row.request_id, row.fingerprint, row.vault_id, row.target_rel_path, row.target_path,
          row.action_type, row.target_heading, row.proposed_markdown, row.before_hash, row.after_hash, row.backup, Date.now())
    })
    try {
      publishMarkdown(vault, row.target_rel_path, row.request_id, row.before_hash, after)
    } catch (err) {
      if (readMarkdown(row.target_path).hash === row.before_hash) discardUnpublished(store, row)
      throw err
    }
    const written = readMarkdown(row.target_path)
    if (written.hash !== row.after_hash) throw new WritebackConflictError('写入后文件已变化，请核对。', row.after_hash, written.hash)
    return finishWriteback(store, row, written.text)
  })
}

// Reconcile only known states. A different version belongs to the user, never overwrite it.
export function reconcileWritebacks(store: AetherStore, vaults: VaultConfig[]): void {
  const pending = store.db.prepare(`SELECT j.*, r.owner_pid FROM writeback_journal j
    JOIN command_receipts r ON r.subject = j.proposal_id AND r.request_id = j.request_id
    JOIN memory_proposals p ON p.id = j.proposal_id WHERE p.status = 'pending'`).all()
  for (const raw of pending) {
    if (raw.owner_pid && Number(raw.owner_pid) !== process.pid) {
      try { process.kill(Number(raw.owner_pid), 0); continue }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue }
    }
    const row = raw as unknown as Journal
    const vault = vaults.find(v => v.id === row.vault_id)
    if (!vault) continue
    try {
      if (resolveSafeVaultTarget(vault, row.target_rel_path) !== row.target_path) continue
      const file = readMarkdown(row.target_path)
      if (file.hash === row.after_hash) {
        finishWriteback(store, row, file.text)
      } else if (file.hash === row.before_hash ||
          (file.hash === null && row.before_hash !== null &&
            recoverStaging(row.target_path, row.request_id, row.before_hash, row.after_hash))) {
        discardUnpublished(store, row)
      } else {
        console.warn('[aether] 写入状态需人工核对，已保留备份', row.proposal_id)
      }
    } catch {
      console.warn('[aether] 未完成的写入需要核对', row.proposal_id)
    }
  }
  store.db.prepare(`DELETE FROM writeback_journal WHERE created_at < ?
    AND proposal_id IN (SELECT id FROM memory_proposals WHERE status = 'approved')`)
    .run(Date.now() - BACKUP_RETENTION_MS)
}

export class RejectionsManager {
  constructor(
    private readonly rejectionsPath: string,
    private readonly store: AetherStore,
    private readonly writeQueue: SerialWriteQueue,
  ) {}

  syncFromDisk(): RejectionItem[] {
    if (!existsSync(this.rejectionsPath)) {
      this.store.replaceAllRejections([])
      return []
    }
    const raw = readFileSync(this.rejectionsPath, 'utf8')
    const parsed = YAML.parse(raw) ?? { rejections: [] }
    const validated = RejectionsFileSchema.parse(parsed)
    this.store.replaceAllRejections(validated.rejections)
    return this.store.listRejections()
  }

  async saveRejections(items: RejectionItem[]): Promise<RejectionItem[]> {
    const sanitized = items.map((it) => ({
      ...it,
      title: this.store.redactor.redact(it.title),
      reason: this.store.redactor.redact(it.reason),
    }))
    const yamlStr = YAML.stringify({ rejections: sanitized })
    await this.writeQueue.atomicWriteFile(this.rejectionsPath, yamlStr)
    this.store.replaceAllRejections(sanitized)
    return this.store.listRejections()
  }

  rejectProposal(id: string, requestId: string, reason: string, scope: RejectionItem['scope'], recordRule = true) {
    return this.writeQueue.enqueue(() => this.store.tx(() => {
      const request = new CommandRequest(this.store, id, requestId, { operation: 'reject', reason, scope, recordRule })
      const previous = request.replay<{ proposal: MemoryProposalRecord; rejection: RejectionItem | null }>()
      if (previous) return previous
      const current = this.store.getProposal(id)
      if (!current || current.status !== 'pending') throw new CommandError('STALE_PROPOSAL', '提案已处理。')
      requireReview(this.store, id, requestId, { operation: 'reject', proposal: current })
      request.reserve()
      const proposal = this.store.updateProposalStatus(id, 'rejected')
      if (!recordRule) return request.finish({ proposal, rejection: null })
      const existing = this.syncFromDisk()
      let rejection = existing.find(item => item.source_proposal_id === id)
      if (!rejection) {
        rejection = {
          id: genId('rej'), scope, title: current.title, reason: this.store.redactor.redact(reason),
          workflow_id: current.workflow_id ?? undefined, node_id: current.node_id ?? undefined,
          baseline_id: current.baseline_id ?? undefined, source_proposal_id: id, active: true, created_at: nowIso(),
        }
        const data = RejectionsFileSchema.parse({ rejections: [rejection, ...existing] })
        this.writeQueue.atomicWriteSyncInternal(this.rejectionsPath, YAML.stringify(data))
        this.store.replaceAllRejections(data.rejections)
      }
      return request.finish({ proposal, rejection })
    }))
  }

  async addRejection(input: {
    scope: RejectionItem['scope']
    workflow_id?: string
    node_id?: string
    baseline_id?: string
    title: string
    reason: string
    source_proposal_id?: string
  }): Promise<RejectionItem> {
    const existing = this.store.listRejections()
    const newItem: RejectionItem = {
      id: genId('rej'),
      scope: input.scope,
      workflow_id: input.workflow_id,
      node_id: input.node_id,
      baseline_id: input.baseline_id,
      title: this.store.redactor.redact(input.title),
      reason: this.store.redactor.redact(input.reason),
      source_proposal_id: input.source_proposal_id,
      created_at: nowIso(),
      active: true,
    }
    await this.saveRejections([newItem, ...existing])
    return newItem
  }
}
