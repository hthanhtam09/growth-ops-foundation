import { createHash, randomBytes } from 'node:crypto'

export const iso = (d) => new Date(d).toISOString()
export const sha256 = (s) => createHash('sha256').update(typeof s === 'string' ? s : stableJson(s)).digest('hex')
export const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${randomBytes(4).toString('hex')}`
export const j = (v) => JSON.stringify(v ?? null)
export const pj = (s, fallback = null) => {
  if (s == null) return fallback
  try { return JSON.parse(s) } catch { return fallback }
}

/** JSON with sorted keys, so the same artifact always hashes the same. */
export function stableJson(v) {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(',')}}`
  }
  return JSON.stringify(v ?? null)
}

/** Date (YYYY-MM-DD) of an instant in a given IANA time zone. */
export function dateInTz(instant, tz) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(instant))
  const get = (t) => parts.find((p) => p.type === t).value
  return `${get('year')}-${get('month')}-${get('day')}`
}

/** Local wall-clock {weekday 0-6, hour, minute} of an instant in a time zone. */
export function wallClock(instant, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(instant))
  const get = (t) => parts.find((p) => p.type === t).value
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'))
  return { weekday, hour: Number(get('hour')), minute: Number(get('minute')) }
}

export class GrowthError extends Error {
  /** errorClass: transient | rate_limited | auth | missing_credential | permission | budget | unknown_outcome | permanent | killed */
  constructor(errorClass, message, extra = {}) {
    super(message)
    this.errorClass = errorClass
    Object.assign(this, extra)
  }
}

export const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new GrowthError('killed', 'aborted'))
  const t = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new GrowthError('killed', 'aborted')) }, { once: true })
})
