import { createHash } from 'node:crypto'
import YAML from 'yaml'
import type { AetherStore } from '../db/store.js'
import { nowIso } from '../db/store.js'
import { sha256Text } from '../sync/write-queue.js'
import type { KbChunkRecord, KbDocumentRecord } from '../../shared/types.js'

const HAN_SEQ_RE = /\p{Script=Han}+/gu
const ASCII_TOKEN_RE = /[A-Za-z0-9_]+/g

export function slugifyHeading(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/\s+/g, '-')
    .replace(/[#?:;/\\]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

export function makeShortChunkId(chunkId: string): string {
  return `kb_${createHash('sha256').update(chunkId).digest('hex').slice(0, 8)}`
}

/**
 * Generates space-separated CJK bigrams (plus single char fallback for 1-char sequences)
 * so SQLite FTS5 unicode61 recalls 2-char and multi-char Chinese phrases accurately.
 */
export function tokenizeCjkBigrams(text: string): string {
  if (!text) return ''
  const out: string[] = []
  for (const match of text.matchAll(HAN_SEQ_RE)) {
    const seq = match[0]
    if (seq.length === 1) {
      out.push(seq)
      continue
    }
    for (let i = 0; i < seq.length - 1; i++) {
      out.push(seq.slice(i, i + 2))
    }
  }
  return out.join(' ')
}

export function computeContentFingerprint(text: string): string {
  const tokens = new Set<string>()
  for (const m of text.toLowerCase().matchAll(ASCII_TOKEN_RE)) {
    if (m[0].length >= 2) tokens.add(m[0])
  }
  for (const m of text.matchAll(HAN_SEQ_RE)) {
    const s = m[0]
    for (let i = 0; i < Math.max(1, s.length - 1); i++) {
      tokens.add(s.slice(i, Math.min(s.length, i + 2)))
    }
  }
  return [...tokens].sort().slice(0, 120).join('|')
}

export function fingerprintSimilarity(fpA: string, fpB: string): number {
  if (!fpA || !fpB) return 0
  const setA = new Set(fpA.split('|').filter(Boolean))
  const setB = new Set(fpB.split('|').filter(Boolean))
  if (setA.size === 0 || setB.size === 0) return 0
  let inter = 0
  for (const t of setA) {
    if (setB.has(t)) inter++
  }
  const union = setA.size + setB.size - inter
  return union === 0 ? 0 : inter / union
}

export function extractFrontmatter(markdown: string): {
  tags: string[]
  explicitTrigger?: string
  bodyStartLine: number
  bodyLines: string[]
  allLines: string[]
} {
  const allLines = markdown.split(/\r?\n/)
  if (allLines[0]?.trim() !== '---') {
    return { tags: [], bodyStartLine: 1, bodyLines: allLines, allLines }
  }

  let endIdx = -1
  for (let i = 1; i < Math.min(allLines.length, 60); i++) {
    if (allLines[i].trim() === '---') {
      endIdx = i
      break
    }
  }
  if (endIdx === -1) {
    return { tags: [], bodyStartLine: 1, bodyLines: allLines, allLines }
  }

  const fmRaw = allLines.slice(1, endIdx).join('\n')
  let tags: string[] = []
  let explicitTrigger: string | undefined
  try {
    const parsed = YAML.parse(fmRaw) as Record<string, unknown> | null
    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.tags)) {
        tags = parsed.tags.map((t) => String(t).trim()).filter(Boolean)
      } else if (typeof parsed.tags === 'string') {
        tags = parsed.tags
          .split(/[,，\s]+/)
          .map((t) => t.trim())
          .filter(Boolean)
      }
      if (typeof parsed.aether_trigger === 'string' && parsed.aether_trigger.trim()) {
        explicitTrigger = parsed.aether_trigger.trim()
      } else if (typeof parsed.trigger === 'string' && parsed.trigger.trim()) {
        explicitTrigger = parsed.trigger.trim()
      }
    }
  } catch {
    // Ignore malformed frontmatter; keep parsing markdown body gracefully
  }

  return {
    tags,
    explicitTrigger,
    bodyStartLine: endIdx + 2,
    bodyLines: allLines.slice(endIdx + 1),
    allLines,
  }
}

export function extractTriggerText(lines: string[], fallbackHeading: string, docTrigger?: string): string {
  // 1. Explicit "> trigger: ..." callout inside section
  for (const rawLine of lines) {
    const m = rawLine.match(/^>\s*trigger\s*[：:]\s*(.+)$/i)
    if (m?.[1]?.trim()) {
      return truncateOneLine(m[1].trim())
    }
  }

  // 2. "**现象：**" or "现象：" pattern
  for (const rawLine of lines) {
    const m = rawLine.match(/(?:\*\*现象[：:]\*\*|\*\*现象\*\*[：:]|^现象[：:])\s*(.+)$/)
    if (m?.[1]?.trim()) {
      return truncateOneLine(stripMarkdownInline(m[1].trim()))
    }
  }

  if (docTrigger) {
    return truncateOneLine(docTrigger)
  }

  // 3. First meaningful prose line outside code fences
  let inFence = false
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence || !trimmed) continue
    if (/^#{1,6}\s/.test(trimmed) || /^---+$/.test(trimmed) || /^>\s*$/.test(trimmed)) continue
    const cleaned = stripMarkdownInline(trimmed.replace(/^[-*+]\s+/, '').replace(/^>\s*/, ''))
    if (cleaned.length >= 4) {
      return truncateOneLine(cleaned)
    }
  }

  return truncateOneLine(fallbackHeading)
}

function stripMarkdownInline(s: string): string {
  return s
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function truncateOneLine(s: string, maxLen = 120): string {
  const oneLine = s.replace(/\r?\n/g, ' ').trim()
  if (oneLine.length <= maxLen) return oneLine
  return `${oneLine.slice(0, maxLen - 1)}…`
}

export interface ParsedMarkdownBundle {
  doc: KbDocumentRecord
  chunks: Array<
    KbChunkRecord & {
      heading_ngrams: string
      trigger_ngrams: string
      tags_text: string
      content_ngrams: string
    }
  >
}

export function parseMarkdownDocument(params: {
  vaultId: string
  relPath: string
  absPath: string
  markdown: string
  mtimeMs: number
}): ParsedMarkdownBundle {
  const { vaultId, relPath, absPath, markdown, mtimeMs } = params
  const docId = `${vaultId}:${relPath}`
  const { tags, explicitTrigger, bodyStartLine, bodyLines, allLines } = extractFrontmatter(markdown)

  // Determine document title from first H1 or file basename
  let docTitle = relPath.replace(/\.md$/i, '').split('/').pop() || relPath
  let inFence = false
  const h2Positions: Array<{ idxInBody: number; heading: string }> = []

  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i]
    if (line.trim().startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    const h1 = line.match(/^#\s+(.+)$/)
    if (h1 && docTitle === (relPath.replace(/\.md$/i, '').split('/').pop() || relPath)) {
      docTitle = h1[1].trim()
    }
    const h2 = line.match(/^##\s+(.+)$/)
    if (h2) {
      h2Positions.push({ idxInBody: i, heading: h2[1].trim() })
    }
  }

  const tagsText = tags.join(' ')
  const chunks: ParsedMarkdownBundle['chunks'] = []
  const usedChunkIds = new Set<string>()

  // Level 0: Document intro / overview chunk
  const introEndIdx = h2Positions.length > 0 ? h2Positions[0].idxInBody : bodyLines.length
  const introLines = bodyLines.slice(0, introEndIdx)
  const introContent = (introLines.join('\n').trim() || bodyLines.slice(0, 30).join('\n').trim())
  const rootChunkId = docId
  usedChunkIds.add(rootChunkId)
  const rootTrigger = extractTriggerText(introLines, docTitle, explicitTrigger)

  chunks.push({
    chunk_id: rootChunkId,
    short_id: makeShortChunkId(rootChunkId),
    doc_id: docId,
    vault_id: vaultId,
    rel_path: relPath,
    level: 0,
    heading: docTitle,
    trigger_text: rootTrigger,
    content: introContent,
    start_line: 1,
    end_line: Math.max(1, bodyStartLine + introEndIdx - 1),
    content_fingerprint: computeContentFingerprint(introContent),
    heading_ngrams: tokenizeCjkBigrams(docTitle),
    trigger_ngrams: tokenizeCjkBigrams(rootTrigger),
    tags_text: `${tagsText} ${tokenizeCjkBigrams(tagsText)}`.trim(),
    content_ngrams: tokenizeCjkBigrams(introContent),
  })

  // Level 2: H2 section chunks
  for (let k = 0; k < h2Positions.length; k++) {
    const cur = h2Positions[k]
    const nextIdx = k + 1 < h2Positions.length ? h2Positions[k + 1].idxInBody : bodyLines.length
    const secLines = bodyLines.slice(cur.idxInBody, nextIdx)
    const secContent = secLines.join('\n').trim()
    const baseSlug = slugifyHeading(cur.heading) || `section-${k + 1}`
    let chunkId = `${docId}#${baseSlug}`
    let dupCounter = 2
    while (usedChunkIds.has(chunkId)) {
      chunkId = `${docId}#${baseSlug}-${dupCounter++}`
    }
    usedChunkIds.add(chunkId)

    const triggerText = extractTriggerText(secLines.slice(1), cur.heading)
    const startLine = bodyStartLine + cur.idxInBody
    const endLine = bodyStartLine + nextIdx - 1

    chunks.push({
      chunk_id: chunkId,
      short_id: makeShortChunkId(chunkId),
      doc_id: docId,
      vault_id: vaultId,
      rel_path: relPath,
      level: 2,
      heading: cur.heading,
      trigger_text: triggerText,
      content: secContent,
      start_line: startLine,
      end_line: Math.max(startLine, endLine),
      content_fingerprint: computeContentFingerprint(secContent),
      heading_ngrams: tokenizeCjkBigrams(cur.heading),
      trigger_ngrams: tokenizeCjkBigrams(triggerText),
      tags_text: `${tagsText} ${tokenizeCjkBigrams(tagsText)}`.trim(),
      content_ngrams: tokenizeCjkBigrams(secContent),
    })
  }

  const doc: KbDocumentRecord = {
    doc_id: docId,
    vault_id: vaultId,
    rel_path: relPath,
    abs_path: absPath,
    title: docTitle,
    tags,
    file_hash: sha256Text(markdown),
    mtime_ms: mtimeMs,
    line_count: allLines.length,
    synced_at: nowIso(),
  }

  return { doc, chunks }
}

/**
 * Builds a safe FTS5 MATCH expression combining ASCII tokens and CJK bigram phrases.
 */
export function buildSafeFtsMatchQuery(rawQuery: string): { ftsExpr: string | null; singleHanChars: string[] } {
  const clauses: string[] = []
  const singleHanChars: string[] = []

  for (const m of rawQuery.matchAll(ASCII_TOKEN_RE)) {
    const tok = m[0]
    if (tok.length > 0) {
      clauses.push(`"${tok.replace(/"/g, '""')}"*`)
    }
  }

  for (const m of rawQuery.matchAll(HAN_SEQ_RE)) {
    const seq = m[0]
    if (seq.length === 1) {
      singleHanChars.push(seq)
      clauses.push(`"${seq}"`)
    } else {
      const bigrams: string[] = []
      for (let i = 0; i < seq.length - 1; i++) {
        bigrams.push(seq.slice(i, i + 2))
      }
      // Phrase match for exact bigram sequence OR individual bigrams for fuzzy recall
      if (bigrams.length === 1) {
        clauses.push(`"${bigrams[0]}"`)
      } else {
        const phrase = `"${bigrams.join(' ')}"`
        const anyBigram = `(${bigrams.map((b) => `"${b}"`).join(' OR ')})`
        clauses.push(`(${phrase} OR ${anyBigram})`)
      }
    }
  }

  if (clauses.length === 0) {
    return { ftsExpr: null, singleHanChars }
  }
  // Prefer matching all distinct query segments, with OR fallback handled by caller if 0 hits
  return { ftsExpr: clauses.join(' AND '), singleHanChars }
}

export function searchKnowledgeChunks(
  store: AetherStore,
  params: { query: string; tags?: string[]; vaultId?: string; limit?: number; baselineId?: string | null },
): KbChunkRecord[] {
  const limit = Math.min(Math.max(params.limit ?? 12, 1), 50)
  const rawQuery = params.query.trim()
  if (!rawQuery) return []

  const { ftsExpr } = buildSafeFtsMatchQuery(rawQuery)
  const results = new Map<string, KbChunkRecord>()

  const runFts = (expr: string) => {
    let sql = `
      SELECT c.*, d.vault_id, d.rel_path,
             bm25(kb_chunks_fts, 0.0, 0.0, 8.0, 8.0, 5.0, 5.0, 3.0, 1.0, 1.0) AS raw_rank
      FROM kb_chunks_fts
      JOIN kb_chunks c ON c.chunk_id = kb_chunks_fts.chunk_id
      JOIN kb_documents d ON d.doc_id = c.doc_id
      WHERE kb_chunks_fts MATCH ?
    `
    const args: Array<string | number> = [expr]
    if (params.vaultId) {
      sql += ' AND d.vault_id = ?'
      args.push(params.vaultId)
    }
    for (const tag of params.tags ?? []) {
      sql += ' AND EXISTS (SELECT 1 FROM json_each(d.tags_json) WHERE value = ?)'
      args.push(tag)
    }
    sql += ' ORDER BY raw_rank ASC LIMIT ?'
    args.push(limit * 4)

    const rows = store.db.prepare(sql).all(...args) as Array<Record<string, unknown>>
    for (const r of rows) {
      const score = Number((-Number(r.raw_rank ?? 0)).toFixed(3))
      results.set(String(r.chunk_id), {
        chunk_id: String(r.chunk_id),
        short_id: String(r.short_id),
        doc_id: String(r.doc_id),
        vault_id: String(r.vault_id),
        rel_path: String(r.rel_path),
        level: Number(r.level),
        heading: String(r.heading),
        trigger_text: String(r.trigger_text),
        content: String(r.content),
        start_line: Number(r.start_line),
        end_line: Number(r.end_line),
        content_fingerprint: String(r.content_fingerprint),
        score,
      })
    }
  }

  if (ftsExpr) {
    try {
      runFts(ftsExpr)
      // Broaden with OR across tokens if strict AND yielded nothing
      if (results.size === 0 && ftsExpr.includes(' AND ')) {
        const orExpr = ftsExpr.split(' AND ').join(' OR ')
        runFts(orExpr)
      }
    } catch {
      // Fallback to LIKE below
    }
  }

  // Substring LIKE fallback for single Chinese characters, error codes (-15), or punctuation-heavy snippets
  if (results.size < Math.min(3, limit)) {
    let likeSql = `
      SELECT c.*, d.vault_id, d.rel_path
      FROM kb_chunks c
      JOIN kb_documents d ON d.doc_id = c.doc_id
      WHERE (c.heading LIKE ? OR c.trigger_text LIKE ? OR c.content LIKE ?)
    `
    const pat = `%${rawQuery}%`
    const args: Array<string | number> = [pat, pat, pat]
    if (params.vaultId) {
      likeSql += ' AND d.vault_id = ?'
      args.push(params.vaultId)
    }
    for (const tag of params.tags ?? []) {
      likeSql += ' AND EXISTS (SELECT 1 FROM json_each(d.tags_json) WHERE value = ?)'
      args.push(tag)
    }
    likeSql += ' ORDER BY c.level DESC, c.start_line ASC LIMIT ?'
    args.push(limit * 4)
    const rows = store.db.prepare(likeSql).all(...args) as Array<Record<string, unknown>>
    for (const r of rows) {
      const cid = String(r.chunk_id)
      if (!results.has(cid)) {
        results.set(cid, {
          chunk_id: cid,
          short_id: String(r.short_id),
          doc_id: String(r.doc_id),
          vault_id: String(r.vault_id),
          rel_path: String(r.rel_path),
          level: Number(r.level),
          heading: String(r.heading),
          trigger_text: String(r.trigger_text),
          content: String(r.content),
          start_line: Number(r.start_line),
          end_line: Number(r.end_line),
          content_fingerprint: String(r.content_fingerprint),
          score: 1.0,
        })
      }
    }
  }

  const allowed = new Map<string, boolean>()
  return [...results.values()].filter(item => {
    if (!allowed.has(item.doc_id)) allowed.set(item.doc_id, store.memory.canUse(item.doc_id, params.baselineId))
    return allowed.get(item.doc_id)
  }).slice(0, limit)
}
