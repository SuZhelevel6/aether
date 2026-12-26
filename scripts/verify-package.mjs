// Verifies the real npm tarballs without publishing or touching personal configuration.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'

const root = resolve(import.meta.dirname, '..')
const scratch = mkdtempSync(join(tmpdir(), 'aether-package-'))
const env = {
  HOME: scratch, AETHER_HOME: join(scratch, 'must-not-be-created'),
  PATH: process.env.PATH, TMPDIR: scratch, LANG: 'en_US.UTF-8',
  NPM_CONFIG_OFFLINE: 'true', NPM_CONFIG_UPDATE_NOTIFIER: 'false',
}

function pack(project, dir) {
  const dest = join(scratch, dir)
  mkdirSync(dest)
  const [info] = JSON.parse(execFileSync('npm', [
    'pack', '--ignore-scripts', '--json', '--pack-destination', dest,
  ], { cwd: project, encoding: 'utf8', env }))
  for (const { path } of info.files) {
    assert.doesNotMatch(path, /(^|\/)(node_modules|test|src|\.env|\.access-|\.aether)|\.local\.|\.sqlite|\.log$|\.map$/)
  }
  execFileSync('tar', ['-xzf', join(dest, info.filename)], { cwd: dest })
  const extracted = join(dest, 'package')
  symlinkSync(join(root, 'node_modules'), join(extracted, 'node_modules'), 'dir')
  console.log(info.name + ' · ' + info.files.length + ' files')
  return extracted
}

let demo
try {
  const path = pack(root, 'app')
  const plugin = pack(join(root, 'plugins/dsh-plugin'), 'bridge')
  const entry = join(path, 'dist/server/cli.js')
  const cli = (...args) => execFileSync(process.execPath, [entry, ...args], { cwd: scratch, env, encoding: 'utf8' })
  assert.equal(JSON.parse(cli('doctor')).fts5, true)
  assert.match(cli('help'), /demo/)
  for (const f of ['LICENSE', 'README.md', 'SECURITY.md', 'docs/quickstart.md', 'docs/hosts.md', 'docs/workflows.md', 'docs/evaluation.md',
    'plugins/dsh-plugin/dist/index.js', 'seeds/baselines/demo.yaml']) assert.ok(existsSync(join(path, f)), f)
  const bridge = await import(pathToFileURL(join(plugin, 'dist/index.js')).href)
  assert.equal(typeof bridge.apply, 'function')
  assert.equal(typeof bridge.aggregateFanoutResults, 'function')
  const timer = setTimeout(() => demo?.kill('SIGTERM'), 15000)
  timer.unref()
  demo = spawn(process.execPath, [entry, 'demo'], { cwd: scratch, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const stopped = once(demo, 'exit')
  let text = ''
  let url
  for await (const chunk of demo.stdout) {
    text += chunk
    const match = text.match(/http:\/\/127\.0\.0\.1:\d+\/#pair=[\w-]{43}/)
    if (match) { url = new URL(match[0]); break }
  }
  assert.ok(url, 'No demo entry URL received')
  const res = await fetch(url.origin)
  assert.equal(res.status, 200)
  const page = await res.text()
  const assets = [...page.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)]
  assert.ok(assets.length >= 2)
  for (const [, asset] of assets) assert.equal((await fetch(url.origin + asset)).status, 200)
  const paired = await fetch(url.origin + '/api/session', {
    method: 'POST', body: JSON.stringify({ code: url.hash.slice(6) }),
  })
  const cookie = paired.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)
  const headers = { cookie, 'x-aether-web': '1' }
  const overview = await fetch(url.origin + '/api/overview', { headers }).then(r => r.json())
  assert.equal(overview.counts.workflows, 2)
  const test = await fetch(url.origin + '/api/demo', { method: 'POST', headers }).then(r => r.json())
  assert.equal(test.step, 0)
  demo.kill('SIGTERM')
  await stopped
  clearTimeout(timer)
  assert.equal(existsSync(env.AETHER_HOME), false)
  assert.equal(existsSync(overview.aether_home), false)
  console.log('Verified packaged CLI, dashboard, pairing, demo, cleanup and standalone plugin.')
} finally {
  if (demo?.exitCode === null) demo?.kill('SIGTERM')
  rmSync(scratch, { recursive: true, force: true })
}
