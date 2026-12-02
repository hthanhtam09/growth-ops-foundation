// Approval records. An approval is bound to one task, one action and one
// artifact hash, and expires. Only the owner (via the CLI or a future admin
// adapter calling decideApproval with actor 'owner:*') can approve.

import { getTask } from './tasks.mjs'
import { GrowthError, iso, j, newId, pj } from './util.mjs'
import { redact } from './redact.mjs'

const FINANCIAL_FIELDS = ['account', 'campaign', 'action', 'old_value', 'new_value', 'currency', 'limit', 'effective_window', 'risk', 'rollback']

export function requestApproval(ctx, { taskId, action, scope, requestedBy, ttlHours = 72, financial = null, renew = false }) {
  const { db, policy } = ctx
  const def = policy.actions[action]
  if (!def) throw new GrowthError('permanent', `unknown action ${action}`)
  const t = getTask(db, taskId)
  if (def.financial) {
    const missing = FINANCIAL_FIELDS.filter((f) => financial?.[f] == null || financial[f] === '')
    if (missing.length) throw new GrowthError('permanent', `financial approval missing: ${missing.join(', ')}`)
  }
  // An expired approval for the same artifact is not silently re-requested.
  const expired = db.prepare("SELECT id FROM approvals WHERE task_id = ? AND action = ? AND status = 'expired' AND IFNULL(artifact_hash,'') = IFNULL(?, '')").get(taskId, action, t.artifact_hash)
  if (expired && !renew) {
    throw new GrowthError('needs_owner', `approval ${expired.id} expired; owner must renew it explicitly (approvals renew)`)
  }
  const pending = db.prepare("SELECT * FROM approvals WHERE task_id = ? AND action = ? AND status = 'pending' AND IFNULL(artifact_hash,'') = IFNULL(?, '')").get(taskId, action, t.artifact_hash)
  if (pending) return pending
  const id = newId('A')
  const now = ctx.now().getTime()
  db.prepare(`INSERT INTO approvals (id, task_id, action, level, scope_json, artifact_hash, financial_json, status, requested_by, requested_at, expires_at)
    VALUES (?,?,?,?,?,?,?, 'pending', ?, ?, ?)`).run(id, taskId, action, def.level, j(redact(scope ?? {})), t.artifact_hash,
    financial ? j(redact(financial)) : null, requestedBy, iso(now), iso(now + ttlHours * 3600_000))
  return db.prepare('SELECT * FROM approvals WHERE id = ?').get(id)
}

export function decideApproval(ctx, id, { actor, decision, note }) {
  if (!/^owner(:|$)/.test(actor ?? '')) throw new GrowthError('permission', 'only the owner can decide approvals')
  if (!['approved', 'rejected'].includes(decision)) throw new GrowthError('permanent', 'decision must be approved|rejected')
  const a = ctx.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id)
  if (!a) throw new GrowthError('permanent', `approval ${id} not found`)
  expireStale(ctx)
  const cur = ctx.db.prepare('SELECT status FROM approvals WHERE id = ?').get(id).status
  if (cur !== 'pending') throw new GrowthError('permanent', `approval is ${cur}, not pending`)
  const t = getTask(ctx.db, a.task_id)
  if ((t.artifact_hash ?? null) !== (a.artifact_hash ?? null)) {
    ctx.db.prepare("UPDATE approvals SET status = 'invalidated' WHERE id = ?").run(id)
    throw new GrowthError('permanent', 'artifact changed since the request; approval invalidated')
  }
  ctx.db.prepare('UPDATE approvals SET status = ?, decided_by = ?, decided_at = ?, note = ? WHERE id = ?')
    .run(decision, actor, iso(ctx.now()), note ? String(redact(note)) : null, id)
  return ctx.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id)
}

export function expireStale(ctx) {
  return Number(ctx.db.prepare("UPDATE approvals SET status = 'expired' WHERE status IN ('pending','approved') AND expires_at <= ?").run(iso(ctx.now())).changes)
}

/** The only function that may tell the policy an approval is valid. */
export function isApprovalValid(ctx, { approvalId, taskId, action }) {
  expireStale(ctx)
  const a = ctx.db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId)
  if (!a || a.status !== 'approved' || a.task_id !== taskId || a.action !== action) return false
  const t = getTask(ctx.db, taskId)
  return (t.artifact_hash ?? null) === (a.artifact_hash ?? null)
}

export function listApprovals(ctx, status = 'pending') {
  expireStale(ctx)
  return ctx.db.prepare('SELECT * FROM approvals WHERE (? IS NULL OR status = ?) ORDER BY requested_at').all(status, status)
    .map((a) => ({ ...a, scope: pj(a.scope_json, {}), financial: pj(a.financial_json) }))
}
