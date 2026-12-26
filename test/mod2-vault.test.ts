import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AetherStore, genId, nowIso } from '../src/server/db/store.js'
import { SecretRedactor } from '../src/server/security/redactor.js'
import { SerialWriteQueue, sha256Text } from '../src/server/sync/write-queue.js'
import { searchKnowledgeChunks } from '../src/server/vault/parser.js'
import { VaultSyncEngine } from '../src/server/vault/watcher.js'
import {
  applyProposalWriteback,
  previewProposalWriteback,
  RejectionsManager,
  WritebackConflictError,
} from '../src/server/vault/writeback.js'
import type { VaultConfig } from '../src/shared/types.js'

const SAMPLE_CHECKLIST_MD = `---
tags: [工作, 缓存, 问题清单]
---

# 缓存问题清单

缓存功能测试记录。

## ①已解：cache_demo 条目过期后无法刷新

**现象：** 第二次刷新缓存失败，提示条目已过期。

**原因：** 未更新条目有效期。

\`\`\`text
cache_demo: expired
## 这行在代码块里，绝不能被误判为二级标题
\`\`\`

## ②已解：清空缓存后索引残留

**现象：** 清空缓存后仍能查到旧条目。

**原因：** 索引未同步清理。
`

test('Module 2: H2 chunking, CJK bigram FTS5 recall, section writeback & optimistic lock', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aether-m2-'))
  try {
    const vaultRoot = join(tmp, 'Knowledge')
    mkdirSync(join(vaultRoot, '示例', '文档'), { recursive: true })
    mkdirSync(join(vaultRoot, '忽略'), { recursive: true })

    const mdPath = join(vaultRoot, '示例', '文档', '缓存问题清单.md')
    writeFileSync(mdPath, SAMPLE_CHECKLIST_MD, 'utf8')
    writeFileSync(join(vaultRoot, '忽略', '忽略.md'), '# 其他文档\n\n忽略目录应被排除\n', 'utf8')

    const vaultCfg: VaultConfig = {
      id: 'main',
      name: 'Test Vault',
      root_path: vaultRoot,
      include_dirs: ['示例'],
      exclude_patterns: ['.git/**', '.obsidian/**', '忽略/**'],
    }

    const store = new AetherStore(join(tmp, 'aether.sqlite'), new SecretRedactor())
    const writeQueue = new SerialWriteQueue()
    const syncEngine = new VaultSyncEngine([vaultCfg], store, writeQueue)

    const [summary] = syncEngine.syncAllVaults()
    assert.equal(summary.scanned_files, 1)
    assert.equal(summary.updated_docs, 1)

    // Verify 1 root chunk + 2 H2 chunks (code block ## must NOT create a 3rd H2 chunk)
    const chunks = store.listChunksByDoc('main:示例/文档/缓存问题清单.md')
    assert.equal(chunks.length, 3)
    assert.ok(chunks[1].trigger_text.includes('第二次刷新缓存失败'))

    // Verify 2-char & multi-char Chinese FTS5 bigram recall + ASCII symbol recall
    const hits2Char = searchKnowledgeChunks(store, { query: '缓存' })
    assert.ok(hits2Char.length >= 2, '2-char CJK query "缓存" must recall chunks')

    const hitsPhrase = searchKnowledgeChunks(store, { query: '清空缓存' })
    assert.ok(hitsPhrase.length >= 1, 'Multi-char CJK phrase "清空缓存" must recall chunk ②')
    assert.ok(hitsPhrase[0].heading.includes('②'))

    const hitsAscii = searchKnowledgeChunks(store, { query: 'cache_demo' })
    assert.ok(hitsAscii.some((c) => c.heading.includes('①')))

    // Test Staging preview & optimistic lock conflict detection
    const prop = store.createProposal({
      id: genId('prop'),
      task_id: null,
      workflow_id: 'wf_review',
      node_id: 'n_report',
      baseline_id: 'demo',
      title: '③已解：缓存容量限制',
      action_type: 'append_section',
      vault_id: 'main',
      target_rel_path: '示例/文档/缓存问题清单.md',
      target_heading: '①已解：cache_demo 条目过期后无法刷新',
      proposed_markdown: '**补充验证：** 示例测试通过。',
      trigger_text: null,
      evidence_summary: 'Task tsk_demo log check',
      base_file_hash: sha256Text(SAMPLE_CHECKLIST_MD),
      status: 'pending',
      created_at: nowIso(),
      reviewed_at: null,
    })

    const preview = previewProposalWriteback(vaultCfg, prop, {}, store)
    assert.ok(preview.unified_diff.includes('+**补充验证：** 示例测试通过。'))

    // Simulate concurrent Obsidian edit causing hash mismatch -> must throw WritebackConflictError
    await assert.rejects(
      () =>
        applyProposalWriteback({
          vault: vaultCfg,
          store,
          writeQueue,
          proposalId: prop.id,
          requestId: preview.request_id,
          expectedBaseHash: 'stale_hash_0000',
        }),
      WritebackConflictError,
    )

    // Apply with valid base hash -> succeeds and updates FTS5 immediately
    const applied = await applyProposalWriteback({
      vault: vaultCfg,
      store,
      writeQueue,
      proposalId: prop.id,
      requestId: preview.request_id,
      expectedBaseHash: preview.current_hash,
    })
    assert.equal(applied.proposal.status, 'approved')
    const diskAfter = readFileSync(mdPath, 'utf8')
    assert.ok(diskAfter.indexOf('补充验证') < diskAfter.indexOf('## ②已解'))

    // Test RejectionsManager YAML persistence
    const rejMgr = new RejectionsManager(join(tmp, 'rejections.yaml'), store, writeQueue)
    await rejMgr.addRejection({
      scope: 'workflow_node',
      workflow_id: 'wf_review',
      node_id: 'n_check',
      title: '勿将过期条目判为丢失',
      reason: '过期条目会自动清理',
    })
    assert.equal(store.matchRejections('wf_review', 'n_check', 'demo').length, 1)

    store.close()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
