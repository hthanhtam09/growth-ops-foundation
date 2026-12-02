// Redaction applied to everything that reaches the action log, run errors,
// evidence summaries and digests. It is a backstop: callers should already
// avoid passing private data, but nothing written to disk skips this.

const SECRET_KEY = /(pass(word)?|passwd|secret|token|cookie|authorization|auth_header|api[-_]?key|otp|session|storage_?state|private[-_]?key|credential|client_secret|refresh)/i
// Keys whose values describe a user's own content: dropped, not masked.
const USER_CONTENT_KEY = /^(file_?name|filename|project_?name|email|user_?id|account_?id|form_?data|body|content|prompt_?text)$/i

const PATTERNS = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]'],
  [/\b(sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|gh[ousr]_[A-Za-z0-9]{20,}|xox[abp]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})/g, '[REDACTED_KEY]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED_JWT]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  [/\b(set-cookie|cookie)\s*:\s*[^\n]+/gi, '$1: [REDACTED]'],
  [/\b(password|passwd|otp|token|secret|api[_-]?key)\s*[=:]\s*\S+/gi, '$1=[REDACTED]'],
]

// Private app paths carry project/image ids: keep the shape, drop the ids.
const PRIVATE_PATH = /\/(coloring\/mine|studio\/projects|account|admin|affiliate\/dashboard|welcome)(\/[^\s?#"']*)?/g

/** Strip query and fragment from URLs; mask ids in private paths. */
export function redactUrl(text) {
  return text
    .replace(/(https?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/g, '$1?[q]')
    .replace(PRIVATE_PATH, (_m, base, rest) => `/${base}${rest ? '/[private]' : ''}`)
}

export function redactString(s) {
  let out = String(s)
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep)
  return redactUrl(out)
}

export function redact(value, depth = 0) {
  if (value == null) return value
  if (depth > 8) return '[DEPTH]'
  if (typeof value === 'string') return redactString(value)
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1))
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (USER_CONTENT_KEY.test(k)) continue
    out[k] = SECRET_KEY.test(k) ? '[REDACTED]' : redact(v, depth + 1)
  }
  return out
}

/** True if a string still looks like it carries a secret after redaction. */
export function looksSensitive(s) {
  const r = redactString(s)
  return r !== String(s)
}
