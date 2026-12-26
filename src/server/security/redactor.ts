/**
 * Front-line secret redactor applied before persisting events/proposals,
 * writing run logs, or emitting synthesized briefs to LLM hosts.
 */
export class SecretRedactor {
  private exactSecrets = new Map<string, string>()

  private static readonly GENERIC_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
    { re: /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{18,}\b/g, replacement: '[REDACTED:TOKEN]' },
    { re: /(\b(?:api_key|api_token|access_token|password|passwd|client_secret|private_key)\s*[:=]\s*)(?!["'\[])[^\s,;]+/gi, replacement: '$1[REDACTED:SECRET]' },
    { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED:API_KEY]' },
    { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/gi, replacement: 'Bearer [REDACTED:TOKEN]' },
    { re: /\b(?:LTAI|AKIA|ASIA)[A-Za-z0-9]{12,32}\b/g, replacement: '[REDACTED:ACCESS_KEY]' },
    {
      re: /(["']?(?:access_key_secret|secret_key|app_secret|api_key|api_token|access_token|client_secret|password|passwd|decrypt_key|private_key)["']?\s*[:=]\s*["'])([^"'\r\n]{4,})(["'])/gi,
      replacement: '$1[REDACTED:SECRET]$3',
    },
  ]

  registerSecrets(secrets: Record<string, string | undefined> | undefined, prefix = ''): void {
    if (!secrets) return
    for (const [k, rawVal] of Object.entries(secrets)) {
      const val = rawVal?.trim()
      if (!val || val.length < 4) continue
      const label = prefix ? `${prefix}.${k}` : k
      this.exactSecrets.set(val, `[REDACTED:${label}]`)
    }
  }

  clearExactSecrets(): void {
    this.exactSecrets.clear()
  }

  redact(input: string): string {
    if (!input) return input
    let out = input
    // Replace longer secrets first so prefixes don't partially clobber longer tokens
    const sorted = [...this.exactSecrets.entries()].sort((a, b) => b[0].length - a[0].length)
    for (const [secret, mask] of sorted) {
      if (out.includes(secret)) {
        out = out.split(secret).join(mask)
      }
    }
    for (const { re, replacement } of SecretRedactor.GENERIC_PATTERNS) {
      out = out.replace(re, replacement)
    }
    return out
  }

  redactValue<T>(value: T): T {
    if (typeof value === 'string') {
      return this.redact(value) as unknown as T
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.redactValue(item)) as unknown as T
    }
    if (value && typeof value === 'object') {
      const result: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (/secret|password|passwd|private_key|api_key|access_token|api_token|decrypt_key/i.test(k) && typeof v === 'string' && v.length > 0) {
          result[k] = `[REDACTED:${k}]`
        } else {
          result[k] = this.redactValue(v)
        }
      }
      return result as T
    }
    return value
  }
}
