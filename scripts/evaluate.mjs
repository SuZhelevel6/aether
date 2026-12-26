// A reproducible, network-free product check, using actual regression cases.
// Emit only case names and aggregate results, never transcripts or task payloads.
import { readdirSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const groups = {
  '跨会话接手': ['A second MCP client', 'E4:', 'E5:', 'E8:'],
  '依赖与分支': ['E2:', 'E3:', 'E6:', 'fanout rejects'],
  '重试与并发': ['E1:', 'two MCP sessions', 'a bounded backtrack', 'interrupted shell check'],
  '文件与冲突': ['E9: a file', 'E9: stale', 'interruption after publication', 'snapshot previews'],
  '记忆与时效': ['E7:', 'D: approved sources', 'D: FTS', 'Module 2: H2'],
  '权限与撤回': ['C: browser pairing', 'C: artifact reads', 'HTTP and MCP only expose', 'changing a write step'],
}
const root = resolve(import.meta.dirname, '..')
const cases = []
for (const file of readdirSync(resolve(root, 'test')).filter(f => f.endsWith('.test.ts'))) {
  const content = readFileSync(resolve(root, 'test', file), 'utf8')
  for (const m of content.matchAll(/^test\('([^']+)'/gm)) cases.push({ file: 'test/' + file, name: m[1] })
}
const selected = Object.entries(groups).flatMap(([group, names]) => names.map(prefix => {
  const matches = cases.filter(c => c.name.startsWith(prefix))
  if (matches.length !== 1) throw new Error('评估项必须对应唯一测试 · ' + prefix)
  return { ...matches[0], group, prefix }
}))
const pattern = '^(' + selected.map(s => s.prefix).join('|') + ')'
const run = spawnSync(process.execPath, [
  '--import', 'tsx', '--test', '--test-reporter=tap', '--test-name-pattern', pattern,
  ...new Set(selected.map(c => c.file)),
], { cwd: root, encoding: 'utf8', timeout: 120000 })
if (run.error) throw run.error
const passed = new Set([...run.stdout.matchAll(/^ok \d+ - (.+)$/gm)].map(m => m[1]))
let errors = 0
for (const [group, names] of Object.entries(groups)) {
  const failed = selected.filter(c => c.group === group && !passed.has(c.name))
  console.log(group, names.length - failed.length, '/', names.length)
  errors += failed.length
  for (const item of failed) console.error('需复核', item.file, item.name)
}
console.log('合成场景', selected.length - errors, '/', selected.length)
if (errors || run.status !== 0) process.exitCode = 1
