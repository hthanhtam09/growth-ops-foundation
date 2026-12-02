// One scheduler "tick". Something external (launchd on the owner's Mac, a
// scheduled GitHub Actions workflow, or a cloud routine) calls `growth tick`
// every N minutes; the tick decides which configured jobs are due and runs
// them. A tick never overlaps another tick (DB lock), and a tick with nothing
// due does nothing.

import { tx } from './db.mjs'
import { killSwitch } from './log.mjs'
import { dateInTz, iso, wallClock } from './util.mjs'

export function acquireLock(ctx, name, owner, ttlMs) {
  const now = ctx.now().getTime()
  return tx(ctx.db, () => {
    const cur = ctx.db.prepare('SELECT * FROM locks WHERE name = ?').get(name)
    if (cur && cur.owner !== owner && Date.parse(cur.expires_at) > now) return false
    ctx.db.prepare('INSERT INTO locks(name, owner, expires_at) VALUES (?,?,?) ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at')
      .run(name, owner, iso(now + ttlMs))
    return true
  })
}
export function releaseLock(ctx, name, owner) {
  ctx.db.prepare('DELETE FROM locks WHERE name = ? AND owner = ?').run(name, owner)
}

function lastRun(ctx, job) {
  return ctx.db.prepare('SELECT last_attempt_at FROM sync_state WHERE source = ?').get(`job:${job}`)?.last_attempt_at ?? null
}
function markRun(ctx, job, ok, error) {
  const now = iso(ctx.now())
  ctx.db.prepare(`INSERT INTO sync_state(source, last_attempt_at, last_success_at, last_error) VALUES (?,?,?,?)
    ON CONFLICT(source) DO UPDATE SET last_attempt_at = excluded.last_attempt_at,
      last_success_at = COALESCE(excluded.last_success_at, sync_state.last_success_at), last_error = excluded.last_error`)
    .run(`job:${job}`, now, ok ? now : null, error ?? null)
}

/** Is a schedule entry due now? Daily: once per local date after `at`. Weekly: on `weekday` after `at`, or catch-up after 7 days. */
export function isDue(entry, nowDate, last, tz) {
  const [h, m] = (entry.at ?? '00:00').split(':').map(Number)
  const wc = wallClock(nowDate, tz)
  const afterTime = wc.hour > h || (wc.hour === h && wc.minute >= m)
  const today = dateInTz(nowDate, tz)
  const lastDate = last ? dateInTz(last, tz) : null
  if (entry.every === 'hourly') return !last || nowDate.getTime() - Date.parse(last) >= 3600_000 - 60_000
  if (entry.every === 'daily') return afterTime && lastDate !== today
  if (entry.every === 'weekly') {
    if (last && nowDate.getTime() - Date.parse(last) >= 7 * 86400_000 + 3600_000) return afterTime
    return wc.weekday === (entry.weekday ?? 1) && afterTime && lastDate !== today
  }
  return false
}

export async function tick(ctx, { owner = `tick:${process.pid}`, only = null } = {}) {
  const report = { started_at: iso(ctx.now()), ran: [], skipped: [] }
  const ks = killSwitch(ctx)
  if (ks.on) return { ...report, stopped: ks.reason }
  const ttl = (ctx.config.schedule.tick_lock_minutes ?? 60) * 60_000
  if (!acquireLock(ctx, 'scheduler', owner, ttl)) return { ...report, overlap: true }
  try {
    const tz = ctx.config.schedule.timezone
    for (const entry of ctx.config.schedule.jobs) {
      if (only && entry.name !== only && entry.job !== only) continue
      if (!only && (!entry.enabled || !isDue(entry, ctx.now(), lastRun(ctx, entry.name), tz))) continue
      if (killSwitch(ctx).on) { report.skipped.push({ job: entry.name, reason: 'kill switch' }); break }
      if (entry.paid && !ctx.config.budget.confirmed_by_owner) {
        report.skipped.push({ job: entry.name, reason: 'paid job; no owner-confirmed budget' })
        continue
      }
      const fn = ctx.jobs[entry.job]
      if (!fn) { report.skipped.push({ job: entry.name, reason: `unknown job ${entry.job}` }); continue }
      try {
        const out = await fn(ctx, entry.options ?? {})
        markRun(ctx, entry.name, true)
        report.ran.push({ job: entry.name, ok: true, out })
      } catch (err) {
        markRun(ctx, entry.name, false, err.message)
        report.ran.push({ job: entry.name, ok: false, error: err.message })
      }
    }
  } finally {
    releaseLock(ctx, 'scheduler', owner)
  }
  return report
}
