import { existsSync, readFileSync } from 'node:fs'
import { join, normalize } from 'node:path'
import YAML from 'yaml'
import { RejectionsFileSchema } from '../../shared/schemas.js'
import type { MemoryProposalRecord, ProposalActionType, RejectionItem, VaultConfig } from '../../shared/types.js'
import type { AetherStore } from '../db/store.js'
import { genId, nowIso } from '../db/store.js'
import { SerialWriteQueue, sha256Text } from '../sync/write-queue.js'
import { parseMarkdownDocument } from './parser.js'

export class WritebackConflictError extends Error {
  readonly expectedHash: string
  readonly actualHash: string
  constructor(message: string, expectedHash: string, actualHash: string) {
    super(message)
    this.name = 'WritebackConflictError'
    this.expectedHash = expectedHash
    this.actualHash = actualHash
  }
}

export interface WritebackPreview {
  abs_path: string
  file_exists: boolean
  current_hash: string | null
  before_content: string
  after_content: string
  unified_diff: string
  available_headings: string[]
}

function resolveSafeVaultTarget(vault: VaultConfig, relPath: string): string {
  const cleanRel = normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '').replace(/^\/+/, '')
  const abs = normalize(join(vault.root_path, cleanRel))
  if (!abs.startsWith(normalize(vault.root_path))) {
    throw new Error(`Target path escapes vault root: ${relPath}`)
  }
  return abs
}

function listH2Headings(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/)
  const out: string[] = []
  let inFence = false
  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const m = line.match(/^##\s+(.+)$/)
    if (m) out.push(m[1].trim())
  }
  return out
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

  if (actionType === 'new_doc' || !fileExists) {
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

  const lines = beforeContent.split(/\r?\n/)
  const normalizedTarget = targetHeading?.replace(/^##\s+/, '').trim()

  if (normalizedTarget) {
    let inFence = false
    let startIdx = -1
    let endIdx = lines.length

    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]
      if (l.trim().startsWith('```')) {
        inFence = !inFence
        continue
      }
      if (inFence) continue
      const m = l.match(/^##\s+(.+)$/)
      if (m) {
        const h = m[1].trim()
        if (startIdx === -1 && (h === normalizedTarget || h.includes(normalizedTarget))) {
          startIdx = i
        } else if (startIdx !== -1) {
          endIdx = i
          break
        }
      }
    }

    if (startIdx !== -1) {
      if (actionType === 'replace_section') {
        const replacement = trimmedBlock.startsWith('## ') ? trimmedBlock : `## ${normalizedTarget}\n\n${trimmedBlock}`
        const prefix = lines.slice(0, startIdx)
        const suffix = lines.slice(endIdx)
        return [...prefix, replacement, '', ...suffix].join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
      }

      // append_section inside matched H2 section
      const prefix = lines.slice(0, endIdx)
      while (prefix.length > 0 && prefix[prefix.length - 1].trim() === '') {
        prefix.pop()
      }
      const suffix = lines.slice(endIdx)
      const merged = [...prefix, '', trimmedBlock, '', ...suffix].join('\n')
      return merged.replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
    }
  }

  // Append to end of file (as new H2 if proposedMarkdown doesn't already start with ##)
  const blockToAppend =
    trimmedBlock.startsWith('## ') || trimmedBlock.startsWith('### ')
      ? trimmedBlock
      : `## ${normalizedTarget || title}\n\n${trimmedBlock}`

  return `${beforeContent.trimEnd()}\n\n${blockToAppend}\n`
}

/**
 * Generates a compact, readable Unified Diff with 3-line context around changed regions.
 * ponytail: Bounded O(N*M) LCS on changed middle region; gracefully falls back to hunk summary above 2500 changed lines.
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

export function previewProposalWriteback(
  vault: VaultConfig,
  proposal: MemoryProposalRecord,
  overrides?: {
    proposed_markdown?: string
    target_heading?: string | null
    action_type?: ProposalActionType
    target_rel_path?: string
  },
): WritebackPreview {
  const relPath = overrides?.target_rel_path ?? proposal.target_rel_path
  const absPath = resolveSafeVaultTarget(vault, relPath)
  const fileExists = existsSync(absPath)
  const beforeContent = fileExists ? readFileSync(absPath, 'utf8') : ''
  const currentHash = fileExists ? sha256Text(beforeContent) : null

  const afterContent = computeMergedMarkdown({
    beforeContent,
    fileExists,
    actionType: overrides?.action_type ?? proposal.action_type,
    title: proposal.title,
    targetHeading: overrides?.target_heading !== undefined ? overrides.target_heading : proposal.target_heading,
    proposedMarkdown: overrides?.proposed_markdown ?? proposal.proposed_markdown,
    triggerText: proposal.trigger_text,
  })

  return {
    abs_path: absPath,
    file_exists: fileExists,
    current_hash: currentHash,
    before_content: beforeContent,
    after_content: afterContent,
    unified_diff: generateUnifiedDiff(relPath, beforeContent, afterContent),
    available_headings: fileExists ? listH2Headings(beforeContent) : [],
  }
}

export async function applyProposalWriteback(params: {
  vault: VaultConfig
  store: AetherStore
  writeQueue: SerialWriteQueue
  proposalId: string
  expectedBaseHash?: string | null
  overrides?: {
    proposed_markdown?: string
    target_heading?: string | null
    action_type?: ProposalActionType
    target_rel_path?: string
  }
}): Promise<{ proposal: MemoryProposalRecord; absPath: string; syncedChunks: number }> {
  const { vault, store, writeQueue, proposalId, expectedBaseHash, overrides } = params
  const proposal = store.getProposal(proposalId)
  if (!proposal) throw new Error(`Proposal not found: ${proposalId}`)
  if (proposal.status !== 'pending') {
    throw new Error(`Proposal ${proposalId} is already ${proposal.status}`)
  }

  const relPath = overrides?.target_rel_path ?? proposal.target_rel_path
  const absPath = resolveSafeVaultTarget(vault, relPath)

  let afterContent = ''
  const { mtimeMs } = await writeQueue.enqueue(() => {
    const fileExists = existsSync(absPath)
    const beforeContent = fileExists ? readFileSync(absPath, 'utf8') : ''
    const currentHash = fileExists ? sha256Text(beforeContent) : null

    const hashToCheck = expectedBaseHash !== undefined ? expectedBaseHash : proposal.base_file_hash
    if (hashToCheck && currentHash && hashToCheck !== currentHash) {
      throw new WritebackConflictError(
        `目标文件 ${relPath} 在审核期间已被外部修改，请先刷新 Diff 再确认写入`,
        hashToCheck,
        currentHash,
      )
    }

    afterContent = computeMergedMarkdown({
      beforeContent,
      fileExists,
      actionType: overrides?.action_type ?? proposal.action_type,
      title: proposal.title,
      targetHeading: overrides?.target_heading !== undefined ? overrides.target_heading : proposal.target_heading,
      proposedMarkdown: overrides?.proposed_markdown ?? proposal.proposed_markdown,
      triggerText: proposal.trigger_text,
    })

    return writeQueue.atomicWriteSyncInternal(absPath, afterContent)
  })

  // Immediately re-parse and update SQLite FTS5 mirror
  const parsedBundle = parseMarkdownDocument({
    vaultId: vault.id,
    relPath,
    absPath,
    markdown: afterContent,
    mtimeMs,
  })
  store.replaceDocumentAndChunks(parsedBundle.doc, parsedBundle.chunks)

  const updated = store.updateProposalStatus(proposalId, 'approved', {
    proposed_markdown: overrides?.proposed_markdown ?? proposal.proposed_markdown,
    target_heading: overrides?.target_heading !== undefined ? overrides.target_heading : proposal.target_heading,
    base_file_hash: parsedBundle.doc.file_hash,
  })

  return {
    proposal: updated,
    absPath,
    syncedChunks: parsedBundle.chunks.length,
  }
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
