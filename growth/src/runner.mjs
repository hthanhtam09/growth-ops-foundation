// Runs one task through its executor: lock → running → executor (with timeout
// and kill-switch watch) → review / retry / blocked / failed. Retries are
// scheduled for a later tick (next_attempt_at), never by sleeping in-process.

import { breakerOpen, noteResult } from './budget.mjs'
import { endRun, killSwitch, logAction, startRun } from './log.mjs'
import { claimTask, getTask, limitsOf, releaseTask, saveCheckpoint, setArtifact, transition } from './tasks.mjs'
import { GrowthError, iso, pj } from './util.mjs'

export const RETRYABLE = new Set(['transient', 'timeout', 'rate_limited'])

export function backoffMs(attempt, retryAfterMs) {
  if (retryAfterMs > 0) return retryAfterMs
  return Math.min(6 * 3600_000, 60_000 * 2 ** Math.max(0, attempt - 1)) // 1m, 2m, 4m … capped 6h
}

/** Wraps an executor call with a timeout and a kill-switch poll. */
async function guarded(ctx, fn, { timeoutMs, pollMs = 1000 }) {
  const ac = new AbortController()
  let reason = null
  const timer = setTimeout(() => { reason = 'timeout'; ac.abort() }, timeoutMs)
  const poll = setInterval(() => { if (killSwitch(ctx).on) { reason = 'killed'; ac.abort() } }, pollMs)
  try {
    return await Promise.race([
      fn(ac.signal),
      new Promise((_, reject) => ac.signal.addEventListener('abort', () => reject(
        reason === 'timeout' ? new GrowthError('timeout', `timed out after ${timeoutMs} ms`) : new GrowthError('killed', 'kill switch'),
      ), { once: true })),
    ])
  } finally {
    clearTimeout(timer)
    clearInterval(poll)
  }
}

export async function runTask(ctx, taskId, { owner = `runner:${process.pid}`, viaScheduler = true } = {}) {
  if (killSwitch(ctx).on) return { status: 'skipped', reason: 'kill switch' }
  let t = getTask(ctx.db, taskId)
  const limits = limitsOf(t)
  if (t.next_attempt_at && Date.parse(t.next_attempt_at) > ctx.now().getTime()) return { status: 'skipped', reason: 'backoff' }
  const executor = ctx.executors[t.task_type]
  if (!executor) return { status: 'skipped', reason: `no executor for ${t.task_type}` }
  const breakerKey = `exec:${t.task_type}`
  if (breakerOpen(ctx, breakerKey)) return { status: 'skipped', reason: 'circuit open' }

  const claimed = claimTask(ctx, taskId, owner, limits.timeout_s * 1000 + 60_000)
  if (!claimed) return { status: 'skipped', reason: 'locked by another run' }
  t = claimed
  const resuming = t.state === 'running'
  if (!resuming) {
    if (!['ready', 'rework'].includes(t.state)) { releaseTask(ctx, taskId, owner); return { status: 'skipped', reason: `state ${t.state}` } }
    try { t = transition(ctx, taskId, 'running', { actor: owner, reason: 'run start' }) }
    catch (err) {
      releaseTask(ctx, taskId, owner)
      if (/run limit/.test(err.message)) transition(ctx, taskId, 'blocked', { actor: owner, reason: err.message })
      return { status: 'skipped', reason: err.message }
    }
  }
  const attempt = t.attempts + 1
  const runId = startRun(ctx, { job: `task:${t.task_type}`, taskId, agent: t.agent, attempt, dryRun: !!executor.dryRun })
  ctx.db.prepare('UPDATE tasks SET attempts = ? WHERE id = ?').run(attempt, taskId)

  const api = {
    task: t,
    runId,
    checkpoint: pj(t.checkpoint_json),
    viaScheduler,
    saveCheckpoint: (cp) => saveCheckpoint(ctx, taskId, cp),
    logAction: (a) => logAction(ctx, { runId, taskId, agent: t.agent, ...a }),
  }
  try {
    const out = await guarded(ctx, (signal) => executor.run(ctx, { ...api, signal }), { timeoutMs: limits.timeout_s * 1000, pollMs: ctx.killPollMs })
    if (out.artifact !== undefined) setArtifact(ctx, taskId, out.artifact, t.agent)
    const next = out.next ?? 'review'
    transition(ctx, taskId, next, { actor: t.agent, reason: out.summary ?? 'run complete' })
    ctx.db.prepare('UPDATE tasks SET attempts = 0, next_attempt_at = NULL, checkpoint_json = NULL WHERE id = ?').run(taskId)
    endRun(ctx, runId, { status: 'ok', costUsd: out.costUsd, tokensIn: out.tokensIn, tokensOut: out.tokensOut, toolCalls: out.toolCalls })
    noteResult(ctx, breakerKey, true)
    return { status: 'ok', next, runId }
  } catch (err) {
    const cls = err instanceof GrowthError ? err.errorClass : 'transient'
    endRun(ctx, runId, { status: cls === 'timeout' ? 'timeout' : cls === 'killed' ? 'aborted' : 'error', error: err.message, errorClass: cls, costUsd: err.costUsd })
    if (cls !== 'killed') noteResult(ctx, breakerKey, false, `${cls}: ${err.message}`)
    return handleFailure(ctx, taskId, owner, cls, err, attempt, limits)
  } finally {
    releaseTask(ctx, taskId, owner)
  }
}

function handleFailure(ctx, taskId, owner, cls, err, attempt, limits) {
  const reason = `${cls}: ${err.message}`
  if (cls === 'killed') {
    // Not the task's fault: keep checkpoint, do not count the attempt.
    ctx.db.prepare('UPDATE tasks SET attempts = attempts - 1 WHERE id = ?').run(taskId)
    transition(ctx, taskId, 'ready', { actor: owner, reason: 'stopped by kill switch; checkpoint kept' })
    return { status: 'stopped', reason }
  }
  if (RETRYABLE.has(cls) && !err.externalWriteAttempted && attempt < limits.max_attempts) {
    const wait = backoffMs(attempt, err.retryAfterMs)
    ctx.db.prepare('UPDATE tasks SET next_attempt_at = ? WHERE id = ?').run(iso(ctx.now().getTime() + wait), taskId)
    if (cls === 'rate_limited' && err.source) {
      ctx.db.prepare(`INSERT INTO sync_state(source, rate_limited_until) VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET rate_limited_until = excluded.rate_limited_until`)
        .run(err.source, iso(ctx.now().getTime() + wait))
    }
    transition(ctx, taskId, 'ready', { actor: owner, reason: `${reason}; retry ${attempt + 1}/${limits.max_attempts} after ${Math.round(wait / 1000)}s` })
    return { status: 'retry_scheduled', reason, waitMs: wait }
  }
  if (err.externalWriteAttempted || cls === 'unknown_outcome') {
    transition(ctx, taskId, 'blocked', { actor: owner, reason: `outcome unknown after an external write; owner must check before any retry (${err.message})` })
    return { status: 'blocked', reason }
  }
  if (['missing_credential', 'auth', 'budget', 'permission', 'needs_approval', 'needs_owner'].includes(cls)) {
    transition(ctx, taskId, 'blocked', { actor: owner, reason })
    return { status: 'blocked', reason }
  }
  if (RETRYABLE.has(cls)) {
    transition(ctx, taskId, 'blocked', { actor: owner, reason: `${reason}; retries exhausted (${attempt}/${limits.max_attempts})` })
    return { status: 'blocked', reason }
  }
  transition(ctx, taskId, 'failed', { actor: owner, reason })
  return { status: 'failed', reason }
}

/** Tasks the scheduler may pick: ready/rework past backoff, or running with an expired lock (crash resume). */
export function pickRunnable(ctx, limit) {
  const now = iso(ctx.now())
  return ctx.db.prepare(`SELECT id FROM tasks WHERE
      ((state IN ('ready','rework') AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
       OR (state = 'running' AND (lock_expires_at IS NULL OR lock_expires_at <= ?)))
    ORDER BY priority, created_at LIMIT ?`).all(now, now, limit).map((r) => r.id)
}
