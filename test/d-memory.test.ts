import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { isolatedDaemon } from './bcd-fixture.js'

test('D: FTS and substring fallback both respect exact tags and vault permissions', async t => {
  const f = await isolatedDaemon(t, root => {
    mkdirSync(join(root, 'vault'))
    writeFileSync(join(root, 'vault', 'guide.md'), '---\ntags: [guide]\n---\n# Guide\n## 缓存\n错误码 E101')
  })
  const hits = async (query: string, tag: string) => (await f.tool('kb_search', { query, tags: [tag] })).items
  assert.ok((await hits('缓存', 'guide')).length)
  assert.ok((await hits('缓', 'guide')).length)
  assert.deepEqual(await hits('缓', 'other'), [])
  assert.deepEqual(await hits('缓存', '%'), [])
  const id = (await hits('E101', 'guide'))[0].id
  await f.close()
  writeFileSync(join(f.root, 'config.yaml'), 'vaults: []\n')
  await f.restart()
  assert.deepEqual(await hits('缓存', 'guide'), [])
  await f.tool('kb_read', { id }, true)
  assert.equal(f.daemon().store.listKbDocuments().length, 0)
})

test('D: approved sources are scoped, live-checked, reviewable, revocable and expire', async t => {
  const f = await isolatedDaemon(t)
  const { task_id } = await f.tool('start', { title: 'guide', baseline_id: 'demo' })
  const { proposal_id } = await f.tool('propose_memory', {
    title: 'Guide', task_id, action_type: 'new_doc', target_rel_path: 'guide.md',
    proposed_markdown: '## 缓存重试\n\nExample E103', evidence_summary: 'sample proof',
  })
  const target = 'proposals/' + proposal_id
  const { preview } = await f.api(target + '/preview', {})
  await f.api(target + '/approve', { request_id: preview.request_id, base_file_hash: null })
  const file = join(f.root, 'vault', 'guide.md')
  const search = async () => (await f.tool('kb_search', { task_id, query: 'E103' })).items
  const item = (await search())[0]
  assert.ok(item)
  assert.deepEqual((await f.tool('kb_search', { query: 'E103' })).items, [])
  await f.tool('kb_read', { id: item.id }, true)
  const original = readFileSync(file, 'utf8')
  const { items } = await f.api('memory')
  const doc_id = items[0].doc_id
  assert.equal(items[0].sources[0].task_id, task_id)
  const review = () => f.api('memory/review', { doc_id })
  const old = await review()
  writeFileSync(file, original + '\nChanged')
  await f.tool('kb_read', { task_id, id: item.id }, true)
  await f.api('memory', { doc_id, request_id: old.request_id }, 'PUT', 409)
  await f.api('vault/reindex', {})
  assert.equal((await f.api('memory')).items[0].state, 'stale')
  assert.deepEqual(await search(), [])
  const decide = async (paused: boolean) => f.api('memory', {
    doc_id, paused, request_id: (await review()).request_id, days: 5, baseline_id: 'demo',
  }, 'PUT')
  await decide(false)
  assert.equal((await search()).length, 1)
  await decide(true)
  await f.restart()
  assert.deepEqual(await search(), [])
  await f.tool('kb_read', { task_id, id: item.id }, true)
  assert.match(readFileSync(file, 'utf8'), /Changed/)
  await decide(false)
  f.daemon().store.db.exec('UPDATE memory_reviews SET expires_at=1')
  assert.deepEqual(await search(), [])
})

test('D: asset responses do not expose local file paths to the host', async t => {
  const f = await isolatedDaemon(t)
  f.daemon().store.replaceAssetSessions([{
    id: 'ses_demo', host_type: 'cursor', session_path: join(f.root, 'private.jsonl'),
    title: 'example', mtime_ms: 0, excerpt: 'test', indexed_at: new Date().toISOString(),
  }])
  const result = await f.tool('asset_query', { asset_type: 'session_archive' })
  assert.equal(result.count, 1)
  assert.ok(!JSON.stringify(result).includes(f.root))
})
