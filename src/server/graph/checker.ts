import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import type {
  ArtifactCheckDef,
  Permissions,
  BaselineDef,
  CheckStatus,
  SubItemResult,
  WorkflowNodeDef,
} from '../../shared/types.js'
import { interpolateTemplate, resolveFanoutItems } from './synthesizer.js'

export interface EvaluatedCheck {
  checkId: string
  status: CheckStatus
  detail: string
}

function getNestedJsonProp(obj: unknown, dotPath: string): unknown {
  const parts = dotPath.split('.')
  let cur: unknown = obj
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[p]
    } else {
      return undefined
    }
  }
  return cur
}

export function isNonEmptyValue(val: unknown): boolean {
  if (val === null || val === undefined) return false
  if (typeof val === 'string') return val.trim().length > 0
  if (Array.isArray(val)) return val.length > 0
  if (typeof val === 'object') return Object.keys(val as Record<string, unknown>).length > 0
  return true
}

export function inAuthorizedRoot(path: string, roots: string[]) {
  if (!isAbsolute(path)) return false
  return roots.some(root => {
    try {
      const isInside = (base: string, file: string) => {
        const part = relative(base, file)
        return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep)
      }
      if (!isInside(resolve(root), resolve(path))) return false
      let parent = path
      while (!existsSync(parent) && parent !== dirname(parent)) parent = dirname(parent)
      return isInside(realpathSync(root), realpathSync(parent))
    } catch { return false }
  })
}

/**
 * Evaluates deterministic node artifact checks.
 * Strictly distinguishes 'pass', 'fail', and 'not_run' (never masks skipped checks as passed).
 */
export function runNodeArtifactChecks(
  checks: ArtifactCheckDef[],
  ctx: {
    inputs: Record<string, string>
    baseline?: BaselineDef | null
    out: Record<string, Record<string, unknown>>
  },
  permissions?: Permissions,
): EvaluatedCheck[] {
  const results: EvaluatedCheck[] = []
  const failedPaths = new Set<string>()

  for (const chk of checks) {
    const resolvedPath = chk.path ? interpolateTemplate(chk.path, ctx) : undefined

    if (permissions && resolvedPath && !inAuthorizedRoot(resolvedPath, permissions.check_roots)) {
      results.push({ checkId: chk.id, status: 'not_run', detail: '目标不在已授权的 permissions.check_roots 中。' })
      continue
    }
    // Unresolved template variable means upstream output wasn't provided -> mark 'not_run'
    if (resolvedPath && /\{\{.*\}\}/.test(resolvedPath)) {
      results.push({
        checkId: chk.id,
        status: 'not_run',
        detail: `路径包含未解析变量，未执行校验: ${resolvedPath}`,
      })
      continue
    }

    if (resolvedPath && failedPaths.has(resolvedPath) && chk.kind !== 'file_exists') {
      results.push({
        checkId: chk.id,
        status: 'not_run',
        detail: `前置文件不存在或为空，跳过依赖校验: ${resolvedPath}`,
      })
      continue
    }

    if (chk.kind === 'file_exists') {
      if (!resolvedPath) {
        results.push({ checkId: chk.id, status: 'not_run', detail: '未配置校验路径 path' })
        continue
      }
      if (!existsSync(resolvedPath)) {
        failedPaths.add(resolvedPath)
        results.push({ checkId: chk.id, status: 'fail', detail: `文件不存在: ${resolvedPath}` })
        continue
      }
      const st = statSync(resolvedPath)
      if (!st.isFile() || st.size === 0) {
        failedPaths.add(resolvedPath)
        results.push({ checkId: chk.id, status: 'fail', detail: `文件为空 (0 bytes): ${resolvedPath}` })
        continue
      }
      results.push({ checkId: chk.id, status: 'pass', detail: `文件存在 (${st.size} bytes): ${resolvedPath}` })
      continue
    }

    if (chk.kind === 'json_fields') {
      if (!resolvedPath || !existsSync(resolvedPath)) {
        results.push({
          checkId: chk.id,
          status: resolvedPath ? 'fail' : 'not_run',
          detail: resolvedPath ? `JSON 文件不存在: ${resolvedPath}` : '未配置 JSON 路径',
        })
        continue
      }
      try {
        const parsed = JSON.parse(readFileSync(resolvedPath, 'utf8'))
        const missing = (chk.non_empty_paths ?? []).filter((p) => !isNonEmptyValue(getNestedJsonProp(parsed, p)))
        if (missing.length > 0) {
          results.push({
            checkId: chk.id,
            status: 'fail',
            detail: `JSON 字段为空或缺失 [${missing.join(', ')}] in ${resolvedPath}`,
          })
        } else {
          results.push({
            checkId: chk.id,
            status: 'pass',
            detail: `JSON 字段均非空 [${(chk.non_empty_paths ?? []).join(', ')}]`,
          })
        }
      } catch (err) {
        results.push({
          checkId: chk.id,
          status: 'fail',
          detail: `JSON 解析失败: ${(err as Error).message}`,
        })
      }
      continue
    }

    if (chk.kind === 'markdown_headings') {
      if (!resolvedPath || !existsSync(resolvedPath)) {
        results.push({
          checkId: chk.id,
          status: resolvedPath ? 'fail' : 'not_run',
          detail: resolvedPath ? `Markdown 文件不存在: ${resolvedPath}` : '未配置 Markdown 路径',
        })
        continue
      }
      const md = readFileSync(resolvedPath, 'utf8')
      const headingLines = md
        .split(/\r?\n/)
        .filter((l) => /^#{1,6}\s+/.test(l))
        .map((l) => l.replace(/^#{1,6}\s+/, '').trim())

      const missingHeadings = (chk.required_headings ?? []).filter(
        (reqH) => !headingLines.some((h) => h.includes(reqH)),
      )
      if (missingHeadings.length > 0) {
        results.push({
          checkId: chk.id,
          status: 'fail',
          detail: `缺少必需标题 [${missingHeadings.join(', ')}] in ${resolvedPath}`,
        })
      } else {
        results.push({
          checkId: chk.id,
          status: 'pass',
          detail: `包含全部必需标题 [${(chk.required_headings ?? []).join(', ')}]`,
        })
      }
      continue
    }

    if (chk.kind === 'command_exit_zero') {
      if (!chk.command) {
        results.push({ checkId: chk.id, status: 'not_run', detail: '未配置 command 验证命令' })
        continue
      }
      // Workflow and model data may select an ID but never supply shell code,
      // argv, a working directory, or an inherited credential-bearing environment.
      const allowed = permissions?.check_commands
      const spec = allowed && Object.hasOwn(allowed, chk.command) ? allowed[chk.command] : undefined
      if (!spec || !isAbsolute(spec.program) || !isAbsolute(spec.cwd) || !existsSync(spec.cwd)) {
        results.push({ checkId: chk.id, status: 'not_run', detail: '请在本机 check_commands 中授权校验编号及绝对路径。' })
        continue
      }
      const timeoutMs = Math.round((chk.timeout_sec ?? 15) * 1000)
      const proc = spawnSync(spec.program, spec.args, {
        shell: false, cwd: spec.cwd, env: { PATH: process.env.PATH, LANG: process.env.LANG },
        maxBuffer: 256 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutMs,
        encoding: 'utf8',
      })

      if (proc.error) {
        results.push({
          checkId: chk.id,
          status: 'fail',
          detail: `验证命令执行异常或超时: ${proc.error.message}`,
        })
      } else if (proc.status !== 0) {
        const errSnippet = (proc.stderr || proc.stdout || '').trim().slice(0, 240)
        results.push({
          checkId: chk.id,
          status: 'fail',
          detail: `退出码 ${proc.status}: ${errSnippet}`,
        })
      } else {
        results.push({
          checkId: chk.id,
          status: 'pass',
          detail: `确定性断言命令返回 0`,
        })
      }
    }
  }

  return results
}

export interface FanoutValidationResult {
  valid: boolean
  hasFailedItems: boolean
  errorMessage?: string
}

export function validateFanoutSubItems(
  node: WorkflowNodeDef,
  subItems: SubItemResult[] | undefined,
  ctx: {
    inputs: Record<string, string>
    baseline?: BaselineDef | null
    out: Record<string, Record<string, unknown>>
  },
): FanoutValidationResult {
  if (!node.fanout?.enabled && subItems?.length) {
    return { valid: false, hasFailedItems: false, errorMessage: '本节点不支持扇出子项。' }
  }
  if (!node.fanout?.enabled) {
    return { valid: true, hasFailedItems: false }
  }

  const expectedItems = resolveFanoutItems(node, ctx)
  const provided = subItems ?? []

  if (!provided.length && node.fanout.require_all_items !== false) {
    return { valid: false, hasFailedItems: false, errorMessage: '缺少扇出子项。' }
  }
  const ids = provided.map(item => item.item_id)
  const expected = new Set(expectedItems)
  if (node.fanout.items_from && (!expected.size || expected.size !== expectedItems.length)) {
    return { valid: false, hasFailedItems: false, errorMessage: '扇出来源为空或编号重复，请检查上游产出。' }
  }
  if (new Set(ids).size !== ids.length || ids.some(id => !id.trim() || (expected.size && !expected.has(id)))) {
    return { valid: false, hasFailedItems: false, errorMessage: '存在重复、空白或未知的扇出子项。' }
  }

  // Non-done items must carry an explicit reason
  for (const item of provided) {
    if ((item.status === 'skipped' || item.status === 'failed') && !item.reason?.trim()) {
      return {
        valid: false,
        hasFailedItems: item.status === 'failed',
        errorMessage: `并发扇出子项 "${item.item_id}" 状态为 ${item.status}，必须提供非空 reason 说明原因`,
      }
    }
  }

  if (node.fanout.require_all_items !== false && expectedItems.length > 0) {
    const reportedSet = new Set(provided.map((p) => p.item_id))
    const missing = expectedItems.filter((id) => !reportedSet.has(id))
    if (missing.length > 0) {
      return {
        valid: false,
        hasFailedItems: false,
        errorMessage: `并发扇出未覆盖全部预期子项，漏报: [${missing.join(', ')}]`,
      }
    }
  }

  const failed = provided.filter((p) => p.status === 'failed')
  if (failed.length > 0 && !node.fanout.allow_partial_fail) {
    return {
      valid: false,
      hasFailedItems: true,
      errorMessage: `存在失败子项且节点禁止静默放行部分失败 (allow_partial_fail=false): [${failed.map((f) => `${f.item_id}: ${f.reason}`).join('; ')}]`,
    }
  }

  return {
    valid: true,
    hasFailedItems: failed.length > 0,
  }
}
