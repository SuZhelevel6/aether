import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { queryGitWindow } from '../src/server/assets/git-scanner.js'
import { scanLogArchives } from '../src/server/assets/log-scanner.js'
import { scanSessionArchives } from '../src/server/assets/session-scanner.js'
import { AetherStore, nowIso } from '../src/server/db/store.js'
import { SecretRedactor } from '../src/server/security/redactor.js'

test('Module 4: Asset scanners index log directories, query git windows, and index session transcripts', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aether-m4-'))
  try {
    const store = new AetherStore(join(tmp, 'assets.sqlite'), new SecretRedactor())

    // 1. Setup mock log archive
    const logsRoot = join(tmp, 'logs')
    const issueDir = join(logsRoot, '示例缓存失败')
    mkdirSync(issueDir, { recursive: true })
    writeFileSync(
      join(issueDir, 'summary.json'),
      JSON.stringify({ app_version: '1.2.3', description: '缓存刷新超时' }),
      'utf8',
    )
    writeFileSync(join(issueDir, 'report.md'), '# 示例报告\n\nSDK 2.0.1\n', 'utf8')

    // 2. Setup mock git repo
    const repoDir = join(tmp, 'repo')
    mkdirSync(join(repoDir, 'Cache'), { recursive: true })
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, stdio: 'ignore' })
    writeFileSync(join(repoDir, 'Cache', 'Mgr.kt'), 'class Mgr\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'fix(cache): skip ExpiredEntry during refresh'], {
      cwd: repoDir,
      stdio: 'ignore',
    })

    assert.equal(queryGitWindow(store, { repoIdOrPath: repoDir }).repo_path, null)
    store.upsertBaseline({
      id: 'demo',
      name: 'Demo',
      description: '',
      file_path: join(tmp, 'demo.yaml'),
      file_hash: 'h1',
      raw_yaml: '',
      merged: {
        id: 'demo',
        name: 'Demo',
        paths: { code_root: repoDir },
        assets: {
          git_repos: [{ id: 'demo_app', path: repoDir }],
          log_archives: [{ id: 'demo_logs', path: logsRoot }],
        },
      },
      updated_at: nowIso(),
    })

    const indexedLogs = scanLogArchives(store)
    assert.equal(indexedLogs, 1)
    const logHits = store.queryAssetLogs('示例')
    assert.equal(logHits.length, 1)
    assert.equal(logHits[0].app_version, '1.2.3')
    assert.equal(logHits[0].sdk_version, '2.0.1')
    assert.equal(store.queryAssetLogs('2.0.1').length, 1)
    assert.equal(store.queryAssetLogs('缓存刷新超时').length, 1)
    assert.equal(logHits[0].has_report, true)
    if (process.platform !== 'win32') {
      const outside = join(tmp, 'outside.md')
      writeFileSync(outside, 'unrelated document')
      rmSync(join(issueDir, 'report.md'))
      symlinkSync(outside, join(issueDir, 'report.md'))
      scanLogArchives(store)
      assert.equal(store.queryAssetLogs()[0].has_report, false)
      assert.deepEqual(store.queryAssetLogs('unrelated document'), [])
    }

    const gitRes = queryGitWindow(store, { query: 'ExpiredEntry', pathPrefix: 'Cache' })
    assert.equal(gitRes.commits.length, 1)
    assert.ok(gitRes.commits[0].subject.includes('skip ExpiredEntry'))
    assert.ok(gitRes.commits[0].files.includes('Cache/Mgr.kt'))
    assert.equal(queryGitWindow(store, { repoIdOrPath: repoDir }).repo_path, repoDir)

    // 3. Setup mock session transcript
    const sesDir = join(tmp, 'sessions')
    mkdirSync(sesDir, { recursive: true })
    writeFileSync(
      join(sesDir, 'chat1.jsonl'),
      `${JSON.stringify({ message: '请分析示例应用刷新缓存时出现错误 E101 的原因，并给出重试建议。' })}\n`,
      'utf8',
    )
    const indexedSes = scanSessionArchives(store, [{ host: 'cursor', dir: sesDir }])
    assert.equal(indexedSes, 1)
    const sesHits = store.queryAssetSessions('E101')
    assert.equal(sesHits.length, 1)

    // A new scan without consent must not return the previous excerpts.
    assert.equal(scanSessionArchives(store, []), 0)
    assert.deepEqual(store.queryAssetSessions(), [])
    assert.equal(scanLogArchives(store, []), 0)
    assert.deepEqual(store.queryAssetLogs(), [])

    store.close()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
