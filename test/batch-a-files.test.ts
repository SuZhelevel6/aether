import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { AetherStore, nowIso } from '../src/server/db/store.js'
import { captureShadowGitSnapshot, diffShadowSnapshots, restoreShadowSnapshot } from '../src/server/graph/git-snapshot.js'
import { SerialWriteQueue } from '../src/server/sync/write-queue.js'
import { stagingPaths } from '../src/server/vault/publish.js'
import * as vaultIO from '../src/server/vault/writeback.js'
import type { ProposalActionType, VaultConfig } from '../src/shared/types.js'

function fixture(t: TestContext, action: ProposalActionType = 'new_doc') {
  const dir = mkdtempSync(join(tmpdir(), 'aether-files-'))
  const db = join(dir, 'data.sqlite')
  const store = new AetherStore(db)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const vault: VaultConfig = { id: 'main', name: 'Test', root_path: join(dir, 'vault'), include_dirs: [], exclude_patterns: ['ignore/**'] }
  mkdirSync(vault.root_path)
  const file = join(vault.root_path, 'entry.md')
  const writeQueue = new SerialWriteQueue()
  const proposal = store.createProposal({
    id: 'prop_first', task_id: null, workflow_id: null, node_id: null, baseline_id: null, title: 'Draft',
    action_type: action, vault_id: vault.id, target_rel_path: 'entry.md', target_heading: null,
    proposed_markdown: 'New observation', trigger_text: null, evidence_summary: 'Synthetic case',
    base_file_hash: null, status: 'pending', created_at: nowIso(), reviewed_at: null,
  })
  const preview = () => vaultIO.previewProposalWriteback(vault, proposal, {}, store)
  const apply = (snapshot: ReturnType<typeof preview>, overrides = {}) => vaultIO.applyProposalWriteback({
    store, vault, writeQueue, proposalId: proposal.id, expectedBaseHash: snapshot.current_hash,
    requestId: snapshot.request_id, overrides,
  })
  return { dir, db, store, vault, file, proposal, writeQueue, preview, apply }
}

test('E9: a file created after preview always wins, including an empty file', async t => {
  const f = fixture(t)
  const snap = f.preview()
  writeFileSync(f.file, 'Human text', { flag: 'wx' })
  await assert.rejects(f.apply(snap), vaultIO.WritebackConflictError)
  assert.equal(readFileSync(f.file, 'utf8'), 'Human text')
  assert.equal(f.store.getProposal(f.proposal.id)?.status, 'pending')
  writeFileSync(f.file, '')
  assert.throws(f.preview, vaultIO.WritebackConflictError)
})

test('E9: stale edits and deletions never replace or recreate the target', async t => {
  const f = fixture(t, 'append_section')
  writeFileSync(f.file, 'original')
  const snap = f.preview()
  writeFileSync(f.file, 'edited')
  await assert.rejects(f.apply(snap), vaultIO.WritebackConflictError)
  assert.equal(readFileSync(f.file, 'utf8'), 'edited')
  rmSync(f.file)
  await assert.rejects(f.apply(snap), vaultIO.WritebackConflictError)
  assert.ok(!existsSync(f.file))
})

test('review binds vault, file, operation, heading and exact content; duplicate requests converge', async t => {
  const f = fixture(t)
  const snap = f.preview()
  for (const edit of [
    { proposed_markdown: 'Changed after review' }, { target_rel_path: 'else.md' },
    { action_type: 'append_section' }, { target_heading: 'Other' },
  ]) await assert.rejects(f.apply(snap, edit))
  assert.ok(!existsSync(f.file))
  assert.ok(!existsSync(join(f.vault.root_path, 'else.md')))
  const secondWindow = f.preview()
  const [a, b] = await Promise.all([f.apply(snap), f.apply(snap)])
  assert.deepEqual(a, b)
  await assert.rejects(f.apply(secondWindow))
  await assert.rejects(f.apply(snap, { proposed_markdown: 'altered retry' }))
  assert.equal(readFileSync(f.file, 'utf8'), snap.after_content)
  assert.throws(() => f.store.updateProposalStatus(f.proposal.id, 'rejected'))
})

test('recheck approval at the front of the queue and reject excluded or linked targets', async t => {
  const f = fixture(t)
  const snap = f.preview()
  const queued = f.apply(snap)
  f.store.updateProposalStatus(f.proposal.id, 'rejected')
  await assert.rejects(queued)
  assert.ok(!existsSync(f.file))
  for (const path of ['../outside.md', '/absolute.md', 'ignore/skip.md', '.private/test.md', 'not-md.txt']) {
    assert.throws(() => vaultIO.previewProposalWriteback(f.vault, f.proposal, { target_rel_path: path }, f.store))
  }
  if (process.platform !== 'win32') {
    symlinkSync(f.dir, join(f.vault.root_path, 'link'), 'dir')
    assert.throws(() => vaultIO.previewProposalWriteback(f.vault, f.proposal, { target_rel_path: 'link/other.md' }, f.store))
  }
})

test('interruption after publication: reopening reconciles the index, preserves the backup and does not append twice', async t => {
  const f = fixture(t, 'append_section')
  writeFileSync(f.file, '# Guide\n\nHuman text\n')
  const snap = f.preview()
  t.mock.method(f.store, 'replaceDocumentAndChunks', () => { throw new Error('simulated failure after publish') })
  await assert.rejects(f.apply(snap))
  assert.equal(readFileSync(f.file, 'utf8'), snap.after_content)
  const reopened = new AetherStore(f.db)
  try {
    vaultIO.reconcileWritebacks(reopened, [f.vault])
    assert.equal(reopened.getProposal(f.proposal.id)?.status, 'approved')
    assert.equal(reopened.listKbDocuments().length, 1)
    const row = reopened.db.prepare('SELECT backup FROM writeback_journal WHERE proposal_id = ?').get(f.proposal.id)
    assert.equal(row?.backup, snap.before_content)
    const replay = await vaultIO.applyProposalWriteback({
      vault: f.vault, store: reopened, writeQueue: f.writeQueue, proposalId: f.proposal.id,
      requestId: snap.request_id, expectedBaseHash: snap.current_hash,
    })
    assert.equal(replay.proposal.status, 'approved')
    assert.equal(readFileSync(f.file, 'utf8'), snap.after_content)
  } finally { reopened.close() }
})

test('snapshot previews preserve HEAD, index, unstaged edits and untracked files', t => {
  const { dir } = fixture(t)
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init', '-q')
  const file = join(repo, 'a.txt')
  writeFileSync(file, 'base')
  git('add', 'a.txt')
  git('-c', 'user.name=Demo', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
  const head = git('rev-parse', 'HEAD')
  const snap = captureShadowGitSnapshot({ repoPath: repo, taskId: 'task', nodeId: 'n', phase: 'before' })!
  writeFileSync(file, 'staged')
  git('add', 'a.txt')
  writeFileSync(file, 'unstaged')
  writeFileSync(join(repo, 'extra.txt'), 'keep me')
  const second = captureShadowGitSnapshot({ repoPath: repo, taskId: 'task', nodeId: 'n', phase: 'before' })!
  assert.notEqual(second.ref_name, snap.ref_name)
  assert.equal(git('rev-parse', snap.ref_name).trim(), snap.commit_sha)
  assert.match(diffShadowSnapshots(repo, snap.commit_sha), /unstaged/)
  assert.throws(() => diffShadowSnapshots(repo, 'f'.repeat(40)), /SNAPSHOT_MISSING/)
  assert.throws(() => restoreShadowSnapshot(repo, snap.commit_sha), /READ_ONLY/)
  assert.equal(git('show', ':a.txt'), 'staged')
  assert.equal(readFileSync(file, 'utf8'), 'unstaged')
  assert.equal(readFileSync(join(repo, 'extra.txt'), 'utf8'), 'keep me')
  assert.equal(git('rev-parse', 'HEAD'), head)
})

test('section edits preserve unrelated CRLFs and blank lines and reject ambiguous replacements', async t => {
  const f = fixture(t, 'replace_section')
  const prefix = '# Document\r\n\r\n\r\n~~~\r\n## Exact\r\n~~~\r\n\r\n## Exact other\r\nUnchanged\r\n'
  const suffix = '# Next\r\n\r\n\r\nTail  \r\n'
  const heading = { target_heading: 'Exact' }
  const preview = () => vaultIO.previewProposalWriteback(f.vault, f.proposal, heading, f.store)
  writeFileSync(f.file, prefix + suffix)
  assert.throws(preview)
  writeFileSync(f.file, prefix + '## Exact\n\n## Exact\n' + suffix)
  assert.throws(preview)
  const original = prefix + '## Exact\r\nOld\r\n' + suffix
  writeFileSync(f.file, original)
  const snap = preview()
  assert.equal(snap.after_content, prefix + '## Exact\r\n\r\nNew observation\r\n\r\n' + suffix)
  await f.apply(snap, heading)
  assert.equal(readFileSync(f.file, 'utf8'), snap.after_content)
  const backup = f.store.db.prepare('SELECT backup FROM writeback_journal WHERE proposal_id = ?').get(f.proposal.id)
  assert.equal(backup?.backup, original)
  f.store.db.exec('UPDATE writeback_journal SET created_at = 0')
  vaultIO.reconcileWritebacks(f.store, [f.vault])
  assert.equal(f.store.db.prepare('SELECT 1 FROM writeback_journal').get(), undefined)
  assert.equal((await f.apply(snap, heading)).proposal.status, 'approved')
})

test('expired previews, wrong vault and changed file in a queued approval do not write', async t => {
  const f = fixture(t, 'append_section')
  writeFileSync(f.file, 'before')
  const snap = f.preview()
  f.store.db.exec('UPDATE review_tickets SET expires_at = 0')
  await assert.rejects(f.apply(snap), /STALE_REVIEW/)
  assert.throws(() => vaultIO.previewProposalWriteback({ ...f.vault, id: 'other' }, f.proposal, {}, f.store), /VAULT_CHANGED/)
  const queued = f.apply(f.preview())
  writeFileSync(f.file, 'after')
  await assert.rejects(queued, vaultIO.WritebackConflictError)
  assert.equal(readFileSync(f.file, 'utf8'), 'after')
})


test('a crash between staging an edit and publishing it can restore only the reviewed original', async t => {
  const f = fixture(t, 'append_section')
  writeFileSync(f.file, 'Review me')
  const snap = f.preview()
  const failIndex = t.mock.method(f.store, 'replaceDocumentAndChunks', () => { throw new Error('interrupted') })
  await assert.rejects(f.apply(snap))
  failIndex.mock.restore()
  // Recreate the two exact staged files from a terminated writer.
  const { dir, staged, original } = stagingPaths(f.file, snap.request_id)
  mkdirSync(dir)
  writeFileSync(original, snap.before_content)
  writeFileSync(staged, snap.after_content)
  rmSync(f.file)
  vaultIO.reconcileWritebacks(f.store, [f.vault])
  assert.equal(readFileSync(f.file, 'utf8'), snap.before_content)
  assert.equal(f.store.getProposal(f.proposal.id)?.status, 'pending')
  assert.equal(existsSync(dir), false)
  await assert.rejects(f.apply(snap))
  await f.apply(f.preview())
  assert.equal(readFileSync(f.file, 'utf8'), snap.after_content)
})
