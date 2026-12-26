import type { BaselineDef } from './types.js'

export type BaselineCategory = 'conventions' | 'paths' | 'modules' | 'vars'

export interface BaselineEntryItem {
  keyPath: string
  shortKey: string
  category: BaselineCategory
  categoryLabel: string
  label: string
  value: string
}

export const BUILTIN_BASELINE_LABELS: Record<string, string> = {
  modules: '源码模块目录表',
  paths: '本地路径表',
  conventions: '项目约束与规范表',
  'paths.code_root': '代码根目录',
}

export const CATEGORY_META: Record<
  BaselineCategory,
  { label: string; badge: string; placeholderTitle: string; placeholderValue: string }
> = {
  conventions: {
    label: '约束与规范',
    badge: '约束',
    placeholderTitle: '例如：提交检查（或直接输入“提交检查：提交时需检查高内聚低耦合...”）',
    placeholderValue: '例如：提交时需要检查代码设计是否满足高内聚/低耦合/易扩展的架构要求',
  },
  paths: {
    label: '本地路径',
    badge: '路径',
    placeholderTitle: '例如：代码根目录 / 测试脚本路径',
    placeholderValue: '例如：/path/to/project',
  },
  modules: {
    label: '源码模块',
    badge: '模块',
    placeholderTitle: '例如：首页模块',
    placeholderValue: '例如：src/home',
  },
  vars: {
    label: '项目参数',
    badge: '参数',
    placeholderTitle: '例如：默认超时秒数 / 目标分支',
    placeholderValue: '例如：release/v2.8',
  },
}

export function resolveBaselineCategory(keyPath: string): BaselineCategory {
  if (keyPath.startsWith('conventions.')) return 'conventions'
  if (keyPath.startsWith('paths.')) return 'paths'
  if (keyPath.startsWith('modules.')) return 'modules'
  return 'vars'
}

export function resolveBaselineKeyLabel(
  baseline: Pick<BaselineDef, 'labels'> | null | undefined,
  keyPath: string,
): string {
  const custom = baseline?.labels?.[keyPath]?.trim()
  if (custom) return custom
  const builtin = BUILTIN_BASELINE_LABELS[keyPath]
  if (builtin) return builtin
  const dotIdx = keyPath.indexOf('.')
  return dotIdx >= 0 ? keyPath.slice(dotIdx + 1) : keyPath
}

export function resolveBaselineValue(
  baseline: BaselineDef | null | undefined,
  keyPath: string,
): string | undefined {
  if (!baseline) return undefined
  if (!keyPath.includes('.')) {
    const top = (baseline as unknown as Record<string, unknown>)[keyPath]
    return top !== undefined ? (typeof top === 'string' ? top : JSON.stringify(top, null, 2)) : undefined
  }
  const [group, ...rest] = keyPath.split('.')
  const subKey = rest.join('.')
  if (!subKey) return undefined
  const bucket = (baseline as unknown as Record<string, Record<string, unknown> | undefined>)[group]
  if (!bucket || !(subKey in bucket)) return undefined
  const raw = bucket[subKey]
  return typeof raw === 'string' ? raw : JSON.stringify(raw)
}

export function listAllBaselineEntries(baseline: BaselineDef | null | undefined): BaselineEntryItem[] {
  if (!baseline) return []
  const items: BaselineEntryItem[] = []
  const groups: BaselineCategory[] = ['conventions', 'paths', 'modules', 'vars']

  for (const cat of groups) {
    const record = baseline[cat] as Record<string, unknown> | undefined
    if (!record) continue
    for (const [shortKey, rawVal] of Object.entries(record)) {
      const keyPath = `${cat}.${shortKey}`
      items.push({
        keyPath,
        shortKey,
        category: cat,
        categoryLabel: CATEGORY_META[cat].label,
        label: resolveBaselineKeyLabel(baseline, keyPath),
        value: typeof rawVal === 'string' ? rawVal : JSON.stringify(rawVal),
      })
    }
  }
  return items
}

/**
 * Supports natural one-line Chinese input such as:
 * "提交检查：提交时需要检查代码设计是否满足高内聚/低耦合/易扩展的架构要求"
 */
export function parseSmartEntryInput(
  rawTitle: string,
  rawValue: string,
): { label: string; value: string } {
  const t = rawTitle.trim()
  const v = rawValue.trim()
  if (t && !v) {
    const colonMatch = t.match(/^([^：:]{1,24})[：:]\s*(.+)$/s)
    if (colonMatch) {
      return {
        label: colonMatch[1].trim(),
        value: colonMatch[2].trim(),
      }
    }
  }
  return { label: t, value: v }
}

export function generateBaselineShortKey(category: BaselineCategory, label: string, existingKeys: string[]): string {
  const asciiSlug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  const prefix = category === 'conventions' ? 'rule' : category === 'paths' ? 'path' : category === 'modules' ? 'mod' : 'var'
  let candidate = asciiSlug.length >= 3 ? asciiSlug : `${prefix}_${Math.random().toString(36).slice(2, 6)}`
  let seq = 2
  while (existingKeys.includes(`${category}.${candidate}`) || existingKeys.includes(candidate)) {
    candidate = `${asciiSlug || prefix}_${seq++}`
  }
  return candidate
}
