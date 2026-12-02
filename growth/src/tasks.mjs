// Task state machine, deduplication, locking and checkpoints.

import { tx } from './db.mjs'
import { GrowthError, iso, j, newId, pj, sha256 } from './util.mjs'
import { redact } from './redact.mjs'

export const STATES = ['proposed', 'ready', 'running', 'blocked', 'review', 'rework', 'approved', 'released', 'measuring', 'closed', 'failed']
export const TERMINAL = new Set(['closed', 'failed'])

// Allowed transitions. Guards below add the conditions.
export const TRANSITIONS = {
  proposed: ['ready', 'closed', 'failed'],
  ready: ['running', 'blocked', 'closed'],
  running: ['review', 'blocked', 'ready', 'failed', 'closed'],
  blocked: ['ready', 'failed', 'closed'],
  review: ['approved', 'rework', 'failed'],
  rework: ['running', 'ready', 'failed', 'blocked'],
  approved: ['released', 'rework', 'closed'],
  released: ['measuring', 'closed'],
  measuring: ['closed'],
  closed: [],
  failed: [],
}

const DEFAULT_LIMITS = { max_runs: 4, max_rework: 2, max_attempts: 3, timeout_s: 900, max_cost_usd: 0 }

export function getTask(db, id) {
  const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id)
  if (!t) throw new GrowthError('permanent', `task ${id} not found`)
  return t
}
export const limitsOf = (t) => ({ ...DEFAULT_LIMITS, ...pj(t.limits_json, {}) })

/**
 * Creates a task unless an equivalent one is live or was created within the
 * cooldown window. Returns { task, created: boolean, reason }.
 */
export function proposeTask(ctx, spec) {
  const { db } = ctx
  const now = iso(ctx.now())
  const required = ['dedupe_key', 'title', 'goal', 'task_type', 'agent']
  for (const k of required) if (!spec[k]) throw new GrowthError('permanent', `task.${k} is required`)
  const cooldownDays = spec.cooldown_days ?? ctx.config.schedule?.task_cooldown_days ?? 7
  return tx(db, () => {
    const live = db.prepare("SELECT * FROM tasks WHERE dedupe_key = ? AND state NOT IN ('closed','failed')").get(spec.dedupe_key)
    if (live) return { task: live, created: false, reason: 'duplicate of live task' }
    const since = iso(ctx.now().getTime() - cooldownDays * 86400_000)
    const recent = db.prepare('SELECT * FROM tasks WHERE dedupe_key = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1').get(spec.dedupe_key, since)
    if (recent) return { task: recent, created: false, reason: `same key created ${recent.created_at} (cooldown ${cooldownDays}d)` }
    const id = spec.id ?? newId('T')
    db.prepare(`INSERT INTO tasks (id, dedupe_key, title, goal, task_type, scope_json, evidence_json, priority, impact, confidence, effort,
      agent, deps_json, permission_level, allowed_actions_json, limits_json, acceptance_json, measurement_json, state, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'proposed', ?, ?, ?)`).run(
      id, spec.dedupe_key, spec.title, spec.goal, spec.task_type, j(spec.scope ?? {}), j(redact(spec.evidence ?? [])),
      spec.priority ?? 3, spec.impact ?? null, spec.confidence ?? null, spec.effort ?? null,
      spec.agent, j(spec.deps ?? []), spec.permission_level ?? 'L0', j(spec.allowed_actions ?? []),
      j({ ...DEFAULT_LIMITS, ...(spec.limits ?? {}) }), j(spec.acceptance ?? []), j(spec.measurement ?? null),
      spec.created_by ?? 'system', now, now)
    logEvent(db, id, null, 'proposed', spec.created_by ?? 'system', 'created', now)
    return { task: getTask(db, id), created: true, reason: 'created' }
  })
}

function logEvent(db, taskId, from, to, actor, reason, at) {
  db.prepare('INSERT INTO task_events(task_id, from_state, to_state, actor, reason, at) VALUES (?,?,?,?,?,?)').run(taskId, from, to, actor, reason ? String(redact(reason)) : null, at)
}

function depsDone(db, t) {
  const deps = pj(t.deps_json, [])
  if (!deps.length) return true
  const rows = db.prepare(`SELECT id, state FROM tasks WHERE id IN (${deps.map(() => '?').join(',')})`).all(...deps)
  return rows.length === deps.length && rows.every((r) => ['approved', 'released', 'measuring', 'closed'].includes(r.state))
}

/** Guards that need more than the transition table. Throws on violation. */
function guard(db, t, to, opts) {
  const limits = limitsOf(t)
  if (to === 'ready') {
    if (!pj(t.acceptance_json, []).length) throw new GrowthError('permanent', 'ready needs acceptance criteria')
  }
  if (to === 'running') {
    if (!depsDone(db, t)) throw new GrowthError('permanent', 'dependencies not done')
    if (t.run_count >= limits.max_runs) throw new GrowthError('permanent', `run limit ${limits.max_runs} reached (loop guard)`)
  }
  if (to === 'rework' && t.rework_count >= limits.max_rework) {
    throw new GrowthError('permanent', `rework limit ${limits.max_rework} reached; needs owner decision`)
  }
  if (to === 'approved') {
    const qa = pj(t.qa_json)
    if (!qa || qa.result !== 'pass') throw new GrowthError('permission', 'approved needs a QA pass')
    if (qa.by === t.agent) throw new GrowthError('permission', 'QA must be independent of the author agent')
    if (qa.artifact_hash !== t.artifact_hash) throw new GrowthError('permission', 'QA was done on a different artifact version')
  }
  if (to === 'released' && !opts.release_ref) throw new GrowthError('permanent', 'released needs a release reference')
  if (to === 'released' && (pj(t.artifact_json)?.kind === 'fixture' || pj(t.artifact_json)?.fixture === true)) {
    throw new GrowthError('permission', 'fixture/test artifacts can never be released')
  }
  if (to === 'measuring' && !pj(t.measurement_json)) throw new GrowthError('permanent', 'measuring needs a measurement plan')
}

export function transition(ctx, id, to, { actor, reason, ...opts } = {}) {
  const { db } = ctx
  const now = iso(ctx.now())
  return tx(db, () => {
    const t = getTask(db, id)
    if (!TRANSITIONS[t.state]?.includes(to)) throw new GrowthError('permanent', `illegal transition ${t.state} → ${to}`)
    guard(db, t, to, opts)
    const sets = ['state = ?', 'updated_at = ?']
    const args = [to, now]
    if (to === 'running') { sets.push('run_count = run_count + 1') }
    if (to === 'rework') { sets.push('rework_count = rework_count + 1') }
    if (to === 'blocked') { sets.push('blocked_reason = ?'); args.push(reason ? String(redact(reason)) : 'blocked') }
    if (to === 'ready') { sets.push('blocked_reason = NULL') }
    if (to === 'released') { sets.push('release_ref = ?'); args.push(opts.release_ref) }
    if (TERMINAL.has(to) || to === 'review' || to === 'blocked') { sets.push('lock_owner = NULL, lock_expires_at = NULL') }
    db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...args, id)
    logEvent(db, id, t.state, to, actor ?? 'system', reason, now)
    return getTask(db, id)
  })
}

/**
 * Atomically takes the task lock. Returns the task or null if another run
 * holds a non-expired lock. An expired lock (crashed run) can be taken over;
 * the new run resumes from the checkpoint.
 */
export function claimTask(ctx, id, owner, ttlMs) {
  const { db } = ctx
  const now = ctx.now().getTime()
  return tx(db, () => {
    const t = getTask(db, id)
    if (t.lock_owner && t.lock_owner !== owner && t.lock_expires_at && Date.parse(t.lock_expires_at) > now) return null
    db.prepare('UPDATE tasks SET lock_owner = ?, lock_expires_at = ? WHERE id = ?').run(owner, iso(now + ttlMs), id)
    return getTask(db, id)
  })
}

export function releaseTask(ctx, id, owner) {
  ctx.db.prepare('UPDATE tasks SET lock_owner = NULL, lock_expires_at = NULL WHERE id = ? AND lock_owner = ?').run(id, owner)
}

export function saveCheckpoint(ctx, id, checkpoint) {
  ctx.db.prepare('UPDATE tasks SET checkpoint_json = ?, updated_at = ? WHERE id = ?').run(j(redact(checkpoint)), iso(ctx.now()), id)
}

/**
 * Records a new artifact version. If the content hash changes, every
 * approval tied to the old version is invalidated and the QA result is
 * cleared; an approved task goes back to rework.
 */
export function setArtifact(ctx, id, artifact, actor) {
  const { db } = ctx
  const hash = sha256(artifact)
  const now = iso(ctx.now())
  return tx(db, () => {
    const t = getTask(db, id)
    if (t.artifact_hash === hash) return { task: t, changed: false }
    db.prepare('UPDATE tasks SET artifact_json = ?, artifact_hash = ?, qa_json = NULL, updated_at = ? WHERE id = ?').run(j(redact(artifact)), hash, now, id)
    const inv = db.prepare("UPDATE approvals SET status = 'invalidated', note = COALESCE(note,'') || ' [artifact changed]' WHERE task_id = ? AND status IN ('pending','approved') AND (artifact_hash IS NULL OR artifact_hash != ?)").run(id, hash)
    if (t.state === 'approved') {
      db.prepare("UPDATE tasks SET state = 'rework', rework_count = rework_count + 1 WHERE id = ?").run(id)
      logEvent(db, id, 'approved', 'rework', actor, 'artifact changed after approval', now)
    }
    return { task: getTask(db, id), changed: true, invalidatedApprovals: Number(inv.changes) }
  })
}

export function recordQa(ctx, id, { by, result, findings, method }) {
  const t = getTask(ctx.db, id)
  if (by === t.agent) throw new GrowthError('permission', 'QA must run as a different agent than the author')
  if (!['pass', 'fail'].includes(result)) throw new GrowthError('permanent', 'QA result must be pass|fail')
  if (!t.artifact_hash) throw new GrowthError('permanent', 'nothing to QA: no artifact')
  const qa = { by, result, findings: redact(findings ?? []), method, artifact_hash: t.artifact_hash, at: iso(ctx.now()) }
  ctx.db.prepare('UPDATE tasks SET qa_json = ?, updated_at = ? WHERE id = ?').run(j(qa), qa.at, id)
  return qa
}

export function listTasks(db, { state } = {}) {
  return state
    ? db.prepare('SELECT * FROM tasks WHERE state = ? ORDER BY priority, created_at').all(state)
    : db.prepare('SELECT * FROM tasks ORDER BY CASE WHEN state IN (\'closed\',\'failed\') THEN 1 ELSE 0 END, priority, created_at').all()
}
