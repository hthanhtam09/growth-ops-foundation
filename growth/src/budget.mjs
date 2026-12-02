// Spend limits and circuit breakers. A paid step asks reserve() first with its
// worst-case cost; the real cost is recorded afterwards with record().

import { GrowthError, dateInTz, iso } from './util.mjs'

function spent(ctx, category, sinceIso) {
  return ctx.db.prepare('SELECT COALESCE(SUM(amount_usd),0) s FROM budget_ledger WHERE category = ? AND at >= ?').get(category, sinceIso).s
}

function windowStarts(ctx) {
  const tz = ctx.config.schedule?.timezone ?? 'UTC'
  const today = dateInTz(ctx.now(), tz)
  // Approximation: windows start at UTC midnight of the local date. Conservative
  // enough for a cap (never under-counts by more than the tz offset).
  return { day: `${today}T00:00:00.000Z`, month: `${today.slice(0, 7)}-01T00:00:00.000Z` }
}

export function usage(ctx, category) {
  const w = windowStarts(ctx)
  return { day: spent(ctx, category, w.day), month: spent(ctx, category, w.month) }
}

/**
 * Throws GrowthError('budget') unless the worst-case cost fits every limit.
 * Returns { warn } when spend would cross the soft-warning ratio.
 */
export function reserve(ctx, category, maxCostUsd) {
  const b = ctx.config.budget
  if (!b.confirmed_by_owner) throw new GrowthError('budget', 'no owner-confirmed budget: paid actions are off')
  if (b.auth === 'subscription' && category === 'ai') {
    // No money is spent: guard the plan's quota by counting agent runs today.
    const sl = b.subscription_limits ?? { agent_runs_per_day: 3 }
    const since = windowStarts(ctx).day
    const n = ctx.db.prepare("SELECT COUNT(*) n FROM runs WHERE job LIKE 'task:%' AND dry_run = 0 AND started_at >= ?").get(since).n
    if (n > sl.agent_runs_per_day) throw new GrowthError('budget', `daily agent run cap ${sl.agent_runs_per_day} reached (Pro quota guard)`)
    return { warn: n >= sl.agent_runs_per_day, usage: usage(ctx, 'ai') }
  }
  const lim = b.limits[category]
  if (!lim) throw new GrowthError('budget', `no budget category "${category}"`)
  if (!(maxCostUsd > 0)) throw new GrowthError('budget', 'a paid step must declare a positive worst-case cost')
  if (maxCostUsd > lim.per_run) throw new GrowthError('budget', `run cap ${lim.per_run} < requested ${maxCostUsd}`)
  const u = usage(ctx, category)
  if (u.day + maxCostUsd > lim.per_day) throw new GrowthError('budget', `daily ${category} limit reached (${u.day.toFixed(2)}/${lim.per_day})`)
  if (u.month + maxCostUsd > lim.per_month) throw new GrowthError('budget', `monthly ${category} limit reached (${u.month.toFixed(2)}/${lim.per_month})`)
  const warn = u.month + maxCostUsd >= lim.per_month * b.soft_warn_ratio
  return { warn, usage: u }
}

export function record(ctx, { category, amountUsd, estimated = false, runId, taskId, note }) {
  ctx.db.prepare('INSERT INTO budget_ledger(at, category, amount_usd, estimated, run_id, task_id, note) VALUES (?,?,?,?,?,?,?)')
    .run(iso(ctx.now()), category, amountUsd, estimated ? 1 : 0, runId ?? null, taskId ?? null, note ?? null)
  const lim = ctx.config.budget.limits[category]
  const mult = ctx.config.budget.circuit_breaker.cost_anomaly_multiplier
  if (lim && lim.per_run > 0 && amountUsd > lim.per_run * mult) {
    tripBreaker(ctx, `cost:${category}`, `run cost ${amountUsd} > ${mult}× cap`)
    return { anomaly: true }
  }
  return { anomaly: false }
}

// ── circuit breakers (stored in sync_state, one row per breaker key) ──
export function breakerOpen(ctx, key) {
  const r = ctx.db.prepare('SELECT circuit_open_until FROM sync_state WHERE source = ?').get(key)
  return !!(r?.circuit_open_until && Date.parse(r.circuit_open_until) > ctx.now().getTime())
}
export function tripBreaker(ctx, key, reason) {
  const until = iso(ctx.now().getTime() + ctx.config.budget.circuit_breaker.open_minutes * 60_000)
  ctx.db.prepare(`INSERT INTO sync_state(source, circuit_open_until, last_error) VALUES (?,?,?)
    ON CONFLICT(source) DO UPDATE SET circuit_open_until = excluded.circuit_open_until, last_error = excluded.last_error`).run(key, until, reason)
}
export function noteResult(ctx, key, ok, error) {
  const now = iso(ctx.now())
  if (ok) {
    ctx.db.prepare(`INSERT INTO sync_state(source, last_success_at, last_attempt_at, consecutive_failures) VALUES (?,?,?,0)
      ON CONFLICT(source) DO UPDATE SET last_success_at = excluded.last_success_at, last_attempt_at = excluded.last_attempt_at, consecutive_failures = 0, last_error = NULL`).run(key, now, now)
    return
  }
  ctx.db.prepare(`INSERT INTO sync_state(source, last_attempt_at, consecutive_failures, last_error) VALUES (?,?,1,?)
    ON CONFLICT(source) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, consecutive_failures = consecutive_failures + 1, last_error = excluded.last_error`).run(key, now, error ?? null)
  const n = ctx.db.prepare('SELECT consecutive_failures n FROM sync_state WHERE source = ?').get(key).n
  if (n >= ctx.config.budget.circuit_breaker.consecutive_failures) tripBreaker(ctx, key, `${n} consecutive failures`)
}

export function costReport(ctx) {
  const out = {}
  for (const c of Object.keys(ctx.config.budget.limits)) out[c] = { ...usage(ctx, c), limits: ctx.config.budget.limits[c] }
  out.confirmed_by_owner = ctx.config.budget.confirmed_by_owner
  return out
}
