/**
 * Standard 5-field Cron parser (minute hour day-of-month month day-of-week).
 * Supports '*', 'a,b', 'a-b', 'star/step', and 'a-b/step'.
 */
function parseCronField(field: string, min: number, max: number): Set<number> {
  const allowed = new Set<number>()
  for (const part of field.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue

    const [rangePart, stepPart] = trimmed.split('/')
    const step = stepPart ? Number(stepPart) : 1
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step "${part}"`)
    }

    let start = min
    let end = max
    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [a, b] = rangePart.split('-').map(Number)
        if (Number.isNaN(a) || Number.isNaN(b) || a > b) {
          throw new Error(`Invalid cron range "${part}"`)
        }
        start = a
        end = b
      } else {
        const val = Number(rangePart)
        if (Number.isNaN(val)) throw new Error(`Invalid cron value "${part}"`)
        start = val
        end = stepPart ? max : val
      }
    }

    for (let v = start; v <= end; v += step) {
      // Normalize Sunday 7 -> 0 for day-of-week
      const normalized = max === 7 && v === 7 ? 0 : v
      if (normalized >= min && normalized <= (max === 7 ? 6 : max)) {
        allowed.add(normalized)
      }
    }
  }
  if (allowed.size === 0) {
    throw new Error(`Empty cron field "${field}"`)
  }
  return allowed
}

export interface ParsedCron {
  minutes: Set<number>
  hours: Set<number>
  daysOfMonth: Set<number>
  months: Set<number>
  daysOfWeek: Set<number>
}

export function parseCronExpression(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) {
    throw new Error(`Cron 表达式需为标准 5 段格式 (分 时 日 月 周)，当前收到: "${expr}"`)
  }
  return {
    minutes: parseCronField(parts[0], 0, 59),
    hours: parseCronField(parts[1], 0, 23),
    daysOfMonth: parseCronField(parts[2], 1, 31),
    months: parseCronField(parts[3], 1, 12),
    daysOfWeek: parseCronField(parts[4], 0, 7),
  }
}

export function matchesCron(parsed: ParsedCron, date: Date): boolean {
  return (
    parsed.minutes.has(date.getMinutes()) &&
    parsed.hours.has(date.getHours()) &&
    parsed.daysOfMonth.has(date.getDate()) &&
    parsed.months.has(date.getMonth() + 1) &&
    parsed.daysOfWeek.has(date.getDay())
  )
}

export function computeNextCronIso(expr: string | null | undefined, fromDate = new Date()): string | null {
  if (!expr?.trim()) return null
  let parsed: ParsedCron
  try {
    parsed = parseCronExpression(expr)
  } catch {
    return null
  }

  const probe = new Date(fromDate.getTime())
  probe.setSeconds(0, 0)
  probe.setMinutes(probe.getMinutes() + 1)

  // Search up to 366 days ahead (minute granularity)
  const maxIterations = 366 * 24 * 60
  for (let i = 0; i < maxIterations; i++) {
    if (matchesCron(parsed, probe)) {
      return probe.toISOString()
    }
    probe.setMinutes(probe.getMinutes() + 1)
  }
  return null
}
