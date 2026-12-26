import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { AetherStore } from '../db/store.js'
import { CommandError } from '../db/requests.js'
import { sha256Text } from '../sync/write-queue.js'

function token() { return randomBytes(32).toString('base64url') }

export function localKey(home: string, role: 'cli' | 'mcp'): string {
  const path = join(home, '.access-' + role)
  try { writeFileSync(path, token(), { mode: 0o600, flag: 'wx' }) }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('访问凭据必须是本机独立文件。')
  if (stat.mode & 0o077) chmodSync(path, 0o600)
  const value = readFileSync(path, 'utf8').trim()
  if (!/^[\w-]{43}$/.test(value)) throw new Error('本地访问凭据格式无效。')
  return value
}

export function assertLoopback(host: string) {
  if (!['127.0.0.1', 'localhost'].includes(host)) throw new Error('Aether 仅允许监听 127.0.0.1 或 localhost。')
}

export class LocalAccess {
  private cli: string
  private mcp: string
  constructor(home: string, private store: AetherStore) {
    this.cli = localKey(home, 'cli')
    this.mcp = localKey(home, 'mcp')
    store.redactor.registerSecrets({ cli: this.cli, mcp: this.mcp }, 'access')
  }

  issuePairing(): string {
    const code = token()
    this.store.db.prepare('DELETE FROM local_sessions WHERE expires_at <= ?').run(Date.now())
    this.store.db.prepare("INSERT INTO local_sessions VALUES (?, 'pair', ?)").run(sha256Text(code), Date.now() + 120_000)
    return code
  }

  private webCookie(req: IncomingMessage) {
    const name = 'aether_' + req.socket.localPort
    const value = req.headers.cookie?.split(/;\s*/).find(c => c.startsWith(name + '='))?.slice(name.length + 1)
    return { name, hash: sha256Text(value ?? '') }
  }

  pair(req: IncomingMessage, res: ServerResponse, code: string) {
    const hash = sha256Text(code)
    const value = token()
    this.store.tx(() => {
      const result = this.store.db.prepare("DELETE FROM local_sessions WHERE digest=? AND kind='pair' AND expires_at>?")
        .run(hash, Date.now())
      if (!result.changes) throw new CommandError('PAIRING_EXPIRED', '配对码已过期或使用过，请重新运行 aether pair。', 403)
      this.store.db.prepare("INSERT INTO local_sessions VALUES (?, 'web', ?)").run(sha256Text(value), Date.now() + 28_800_000)
    })
    res.setHeader('Set-Cookie', this.webCookie(req).name + '=' + value + '; Path=/api; HttpOnly; SameSite=Strict; Max-Age=28800')
  }

  logout(req: IncomingMessage, res: ServerResponse) {
    const { name, hash } = this.webCookie(req)
    this.store.db.prepare("DELETE FROM local_sessions WHERE digest=? AND kind='web'").run(hash)
    res.setHeader('Set-Cookie', name + '=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0')
  }

  checkOrigin(req: IncomingMessage) {
    const { host, origin } = req.headers
    if (!host || !/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host) ||
        (origin && origin !== 'http://' + host) || req.headers['sec-fetch-site'] === 'cross-site') {
      throw new CommandError('LOCAL_ONLY', '只接受来自本机工作台的浏览器请求。', 403)
    }
  }

  authorize(req: IncomingMessage, path: string) {
    if (path === '/mcp' || path.startsWith('/api/anchor/')) {
      if (req.headers.authorization !== 'Bearer ' + this.mcp) {
        throw new CommandError('MCP_ACCESS_REQUIRED', '请使用 aether mcp 连接本机服务。', 401)
      }
      return
    }
    if (req.headers.authorization === 'Bearer ' + this.cli && req.headers['x-aether-cli'] === '1') {
      delete req.headers['x-aether-web']
      return
    }
    if (path !== '/api/events' && req.headers['x-aether-web'] !== '1') {
      throw new CommandError('HUMAN_ONLY', '请通过已配对的工作台或本机 CLI 操作。', 403)
    }
    const session = this.store.db.prepare("SELECT 1 FROM local_sessions WHERE digest=? AND kind='web' AND expires_at>?")
      .get(this.webCookie(req).hash, Date.now())
    if (!session) throw new CommandError('PAIRING_REQUIRED', '请先使用 aether pair 配对工作台。', 401)
    delete req.headers['x-aether-cli']
  }
}
