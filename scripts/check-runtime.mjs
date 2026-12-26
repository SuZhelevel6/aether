// Run before installing dependencies. No project data or on-disk database is opened.
import { readFileSync } from 'node:fs'

const { engines } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const runtime = `Node ${process.versions.node} (${process.platform}/${process.arch})`
const minimum = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(engines.node)
const version = process.versions.node.split('.').map(Number)
const difference = minimum?.slice(1).map((part, i) => version[i] - Number(part)).find(delta => delta !== 0)

let db
try {
  if (difference < 0) throw new Error(`项目要求 Node ${engines.node}`)
  const { DatabaseSync } = await import('node:sqlite')
  db = new DatabaseSync(':memory:')
  db.exec("CREATE VIRTUAL TABLE probe USING fts5(content, tokenize='unicode61')")
  db.prepare('INSERT INTO probe(content) VALUES (?)').run('aether')
  const match = db.prepare('SELECT rowid FROM probe WHERE probe MATCH ?').get('aether')
  if (!match) throw new Error('FTS5 查询未返回预期结果')
  console.log(`通过 · ${runtime} · SQLite ${db.prepare('SELECT sqlite_version() AS v').get().v} · FTS5 可用`)
} catch (error) {
  console.error(`未通过 · ${runtime} · ${error.message}`)
  console.error(`请切换到符合 ${engines.node} 且内置 node:sqlite 和 FTS5 的 Node 构建后重试。`)
  process.exitCode = 1
} finally {
  db?.close()
}
