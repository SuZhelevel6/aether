import { existsSync, type FSWatcher, readdirSync, readFileSync, statSync, watch } from 'node:fs'
import { dirname, join } from 'node:path'
import YAML from 'yaml'
import { BaselineSchema, WorkflowSchema } from '../../shared/schemas.js'
import type { BaselineDef, BaselineRecord, WorkflowDef, WorkflowRecord } from '../../shared/types.js'
import type { AetherPaths } from '../config.js'
import type { AetherStore } from '../db/store.js'
import { nowIso } from '../db/store.js'
import { assertExecutableWorkflow } from './validation.js'
import { SerialWriteQueue, sha256Text } from '../sync/write-queue.js'

function deepMergeObjects<T extends Record<string, unknown>>(base: T, override: Record<string, unknown>): T {
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(override)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMergeObjects(out[k] as Record<string, unknown>, v as Record<string, unknown>)
    } else {
      out[k] = v
    }
  }
  return out as T
}

function readLocalOverrides(publicPath: string): string {
  const base = publicPath.replace(/\.ya?ml$/, '')
  for (const ext of ['yaml', 'yml']) {
    const path = `${base}.local.${ext}`
    if (existsSync(path)) return readFileSync(path, 'utf8')
  }
  return ''
}

// The editor submits a merged baseline. Restore the public value at every
// overridden key, including whole arrays, before serializing it for sharing.
function restorePublicFields(
  edited: Record<string, unknown>,
  original: Record<string, unknown>,
  overrides: Record<string, unknown>,
): void {
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
  for (const [key, local] of Object.entries(overrides)) {
    const current = edited[key]
    const previous = original[key]
    if (isRecord(local) && Object.hasOwn(edited, key) && isRecord(current)) {
      restorePublicFields(current, isRecord(previous) ? previous : {}, local)
      if (Object.keys(current).length > 0) continue
    }
    if (Object.hasOwn(original, key)) edited[key] = previous
    else delete edited[key]
  }
}

export class GraphConfigLoader {
  private watchers: FSWatcher[] = []
  private timers = new Map<string, NodeJS.Timeout>()

  constructor(
    private readonly paths: AetherPaths,
    private readonly store: AetherStore,
    private readonly writeQueue: SerialWriteQueue,
    private readonly onGraphEvent?: (payload: Record<string, unknown>) => void,
  ) {}

  syncAllFromDisk(): { workflows: number; baselines: number } {
    const wfCount = this.syncWorkflowsDir()
    const blCount = this.syncBaselinesDir()
    return { workflows: wfCount, baselines: blCount }
  }

  syncWorkflowsDir(): number {
    if (!existsSync(this.paths.workflowsDir)) return 0
    const files = readdirSync(this.paths.workflowsDir).filter(
      (f) => (f.endsWith('.yaml') || f.endsWith('.yml')) && !f.startsWith('.'),
    )
    const seenIds = new Set<string>()

    for (const f of files) {
      const fullPath = join(this.paths.workflowsDir, f)
      const st = statSync(fullPath)
      const raw = readFileSync(fullPath, 'utf8')
      const hash = sha256Text(raw)
      if (this.writeQueue.shouldSuppressWatchEvent(fullPath, st.mtimeMs, hash)) {
        const parsedQuick = YAML.parse(raw) as { id?: string } | null
        if (parsedQuick?.id) seenIds.add(parsedQuick.id)
        continue
      }
      const parsedObj = YAML.parse(raw)
      const validated: WorkflowDef = WorkflowSchema.parse(parsedObj)
      seenIds.add(validated.id)

      const existing = this.store.getWorkflow(validated.id)
      if (!existing || existing.file_hash !== hash) {
        this.store.upsertWorkflow({
          id: validated.id,
          name: validated.name,
          summary: validated.summary,
          file_path: fullPath,
          file_hash: hash,
          raw_yaml: raw,
          parsed: validated,
          updated_at: nowIso(),
        })
      }
    }

    for (const existing of this.store.listWorkflows()) {
      if (!seenIds.has(existing.id) && !existsSync(existing.file_path)) {
        this.store.deleteWorkflow(existing.id)
      }
    }
    return seenIds.size
  }

  syncBaselinesDir(): number {
    if (!existsSync(this.paths.baselinesDir)) return 0
    const files = readdirSync(this.paths.baselinesDir).filter(
      (f) =>
        (f.endsWith('.yaml') || f.endsWith('.yml')) &&
        !f.endsWith('.local.yaml') &&
        !f.endsWith('.local.yml') &&
        !f.startsWith('.'),
    )
    const seenIds = new Set<string>()

    for (const f of files) {
      const fullPath = join(this.paths.baselinesDir, f)
      const rawPublic = readFileSync(fullPath, 'utf8')
      const rawLocal = readLocalOverrides(fullPath)
      const combinedHash = sha256Text(`${rawPublic}\n---LOCAL---\n${rawLocal}`)

      const publicObj = (YAML.parse(rawPublic) ?? {}) as Record<string, unknown>
      const localObj = rawLocal ? ((YAML.parse(rawLocal) ?? {}) as Record<string, unknown>) : {}
      const mergedRaw = deepMergeObjects(publicObj, localObj)
      const validated: BaselineDef = BaselineSchema.parse(mergedRaw)
      seenIds.add(validated.id)

      // Register local secrets into front-line SecretRedactor immediately
      if (validated.secrets) {
        this.store.redactor.registerSecrets(validated.secrets, validated.id)
      }

      const existing = this.store.getBaseline(validated.id)
      if (!existing || existing.file_hash !== combinedHash || existing.merged.secrets) {
        const { secrets: _private, ...mergedFields } = validated
        const { secrets: publicSecrets, ...publicFields } = publicObj
        this.store.upsertBaseline({
          id: validated.id,
          name: validated.name,
          description: validated.description || '',
          file_path: fullPath,
          file_hash: combinedHash,
          raw_yaml: publicSecrets ? YAML.stringify(publicFields) : rawPublic,
          merged: mergedFields,
          updated_at: nowIso(),
        })
      }
    }

    for (const existing of this.store.listBaselines()) {
      if (!seenIds.has(existing.id) && !existsSync(existing.file_path)) {
        this.store.deleteBaseline(existing.id)
      }
    }
    return seenIds.size
  }

  async saveWorkflowYaml(idOrDef: string | WorkflowDef, rawYaml?: string): Promise<WorkflowRecord> {
    let parsed: WorkflowDef
    let cleanYaml: string

    if (typeof idOrDef === 'string') {
      if (!rawYaml) throw new Error('rawYaml is required when saving by workflow id')
      parsed = WorkflowSchema.parse(YAML.parse(rawYaml))
      if (parsed.id !== idOrDef) {
        throw new Error(`YAML id "${parsed.id}" does not match target workflow id "${idOrDef}"`)
      }
      cleanYaml = rawYaml.endsWith('\n') ? rawYaml : `${rawYaml}\n`
    } else {
      parsed = WorkflowSchema.parse(idOrDef)
      cleanYaml = YAML.stringify(parsed)
    }

    if (!/^[\p{L}\p{N}_-]+$/u.test(parsed.id)) throw new Error('流程名称只能使用文字、数字、下划线或短横线。')
    assertExecutableWorkflow(parsed)
    const filePath = join(this.paths.workflowsDir, `${parsed.id}.yaml`)
    const { sha256 } = await this.writeQueue.atomicWriteFile(filePath, cleanYaml)
    const rec: WorkflowRecord = {
      id: parsed.id,
      name: parsed.name,
      summary: parsed.summary,
      file_path: filePath,
      file_hash: sha256,
      raw_yaml: cleanYaml,
      parsed,
      updated_at: nowIso(),
    }
    this.store.upsertWorkflow(rec)
    this.onGraphEvent?.({ kind: 'workflow', id: parsed.id })
    return this.store.getWorkflow(parsed.id)!
  }

  async saveBaselineYaml(idOrDef: string | BaselineDef, rawYaml?: string): Promise<BaselineRecord> {
    const targetId = typeof idOrDef === 'string' ? idOrDef : idOrDef.id
    const existing = this.store.getBaseline(targetId)
    const filePath = existing && dirname(existing.file_path) === this.paths.baselinesDir
      ? existing.file_path
      : join(this.paths.baselinesDir, `${targetId}.yaml`)
    if (dirname(filePath) !== this.paths.baselinesDir || /\.local\.ya?ml$/i.test(filePath)) {
      throw new Error('公开基线只能保存在 baselines 目录中，文件名不能使用 .local 后缀。')
    }
    let cleanYaml: string

    if (typeof idOrDef === 'string') {
      if (!rawYaml) throw new Error('rawYaml is required when saving baseline by id')
      const parsedPublic = BaselineSchema.parse(YAML.parse(rawYaml))
      if (parsedPublic.secrets) {
        throw new Error('请将 secrets 放在本机的 .local.yaml 文件中，不能保存到公开基线。')
      }
      if (parsedPublic.id !== idOrDef) {
        throw new Error(`YAML id "${parsedPublic.id}" does not match target baseline id "${idOrDef}"`)
      }
      cleanYaml = rawYaml.endsWith('\n') ? rawYaml : `${rawYaml}\n`
    } else {
      const validated = BaselineSchema.parse(idOrDef)
      // Never write private .local.yaml secrets into the public baseline YAML
      const { secrets: _omitSecrets, ...publicDef } = validated
      const localYaml = readLocalOverrides(filePath)
      if (localYaml) {
        restorePublicFields(publicDef, YAML.parse(existing?.raw_yaml || '{}') ?? {}, YAML.parse(localYaml) ?? {})
      }
      cleanYaml = YAML.stringify(publicDef)
    }

    await this.writeQueue.atomicWriteFile(filePath, cleanYaml)
    this.syncBaselinesDir()
    this.onGraphEvent?.({ kind: 'baseline', id: targetId })
    return this.store.getBaseline(targetId)!
  }

  startWatching(): void {
    this.stopWatching()
    const watchDir = (dir: string, kind: 'workflow' | 'baseline') => {
      if (!existsSync(dir)) return
      try {
        const w = watch(dir, (_ev, filename) => {
          if (!filename || String(filename).startsWith('.')) return
          const key = `${kind}:${filename}`
          const prev = this.timers.get(key)
          if (prev) clearTimeout(prev)
          const timer = setTimeout(() => {
            this.timers.delete(key)
            try {
              if (kind === 'workflow') this.syncWorkflowsDir()
              else this.syncBaselinesDir()
              this.onGraphEvent?.({ kind, filename: String(filename) })
            } catch (err) {
              console.error('[aether] 无法同步配置，请检查本机 YAML 与流程约束。')
            }
          }, 150)
          this.timers.set(key, timer)
        })
        this.watchers.push(w)
      } catch (err) {
        console.error('[aether] 无法监听配置目录。')
      }
    }

    watchDir(this.paths.workflowsDir, 'workflow')
    watchDir(this.paths.baselinesDir, 'baseline')
  }

  stopWatching(): void {
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
    for (const w of this.watchers) w.close()
    this.watchers = []
  }
}
