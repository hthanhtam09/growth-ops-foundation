// Run log, action log and evidence. Everything goes through redact().
// No video, no continuous recording: evidence is captured on purpose, at the
// step that needs proving.

import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getMeta, setMeta } from './db.mjs'
import { redact, redactString } from './redact.mjs'
import { iso, newId, sha256 } from './util.mjs'

export function startRun(ctx, { job, taskId = null, agent = null, attempt = 1, dryRun = false }) {
  const id = newId('R')
  ctx.db.prepare('INSERT INTO runs(id, task_id, job, agent, started_at, status, attempt, dry_run) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, taskId, job, agent, iso(ctx.now()), 'running', attempt, dryRun ? 1 : 0)
  return id
}

export function endRun(ctx, id, { status, error, errorClass, costUsd, tokensIn, tokensOut, toolCalls } = {}) {
  ctx.db.prepare(`UPDATE runs SET ended_at = ?, status = ?, error = ?, error_class = ?, cost_usd = ?, tokens_in = ?, tokens_out = ?, tool_calls = ? WHERE id = ?`)
    .run(iso(ctx.now()), status, error ? redactString(error).slice(0, 2000) : null, errorClass ?? null,
      costUsd ?? null, tokensIn ?? null, tokensOut ?? null, toolCalls ?? null, id)
}

export function logAction(ctx, a) {
  ctx.db.prepare(`INSERT INTO actions(run_id, task_id, agent, at, tool, action, target, mode, level, result, evidence_id, approval_id, error, retry)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(a.runId ?? null, a.taskId ?? null, a.agent ?? null, iso(ctx.now()), a.tool, a.action,
    a.target ? redactString(a.target).slice(0, 500) : null, a.mode ?? 'read', a.level ?? 'L0', a.result,
    a.evidenceId ?? null, a.approvalId ?? null, a.error ? redactString(a.error).slice(0, 1000) : null, a.retry ?? 0)
}

/** Stores an evidence record and, optionally, a redacted JSON/text payload file. */
export function addEvidence(ctx, e) {
  const id = newId('E')
  let path = null
  let digest = null
  if (e.payload !== undefined) {
    const dir = join(ctx.dataDir, 'evidence')
    mkdirSync(dir, { recursive: true })
    const body = typeof e.payload === 'string' ? redactString(e.payload) : JSON.stringify(redact(e.payload), null, 2)
    path = join('evidence', `${id}.${typeof e.payload === 'string' ? 'txt' : 'json'}`)
    writeFileSync(join(ctx.dataDir, path), body)
    digest = sha256(body)
  }
  ctx.db.prepare(`INSERT INTO evidence(id, task_id, run_id, kind, verification, method, summary, path, sha256, source, observed_at, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, e.taskId ?? null, e.runId ?? null, e.kind, e.verification, e.method,
    redactString(e.summary).slice(0, 2000), path, digest, e.source ? redactString(e.source) : null, e.observedAt ?? iso(ctx.now()), iso(ctx.now()))
  return id
}

/**
 * Retention: deletes runs/actions/evidence older than `days`, except rows
 * tied to a task that is still open or to a pending/approved approval.
 */
export function prune(ctx, days) {
  const cutoff = iso(ctx.now().getTime() - days * 86400_000)
  const openTask = "SELECT id FROM tasks WHERE state NOT IN ('closed','failed')"
  const db = ctx.db
  const ev = db.prepare(`SELECT id, path FROM evidence WHERE created_at < ? AND (task_id IS NULL OR task_id NOT IN (${openTask}))`).all(cutoff)
  for (const e of ev) if (e.path && existsSync(join(ctx.dataDir, e.path))) rmSync(join(ctx.dataDir, e.path))
  const r1 = db.prepare(`DELETE FROM evidence WHERE created_at < ? AND (task_id IS NULL OR task_id NOT IN (${openTask}))`).run(cutoff)
  const r2 = db.prepare(`DELETE FROM actions WHERE at < ? AND (task_id IS NULL OR task_id NOT IN (${openTask})) AND (approval_id IS NULL OR approval_id NOT IN (SELECT id FROM approvals WHERE status IN ('pending','approved')))`).run(cutoff)
  const r3 = db.prepare(`DELETE FROM runs WHERE started_at < ? AND status != 'running' AND (task_id IS NULL OR task_id NOT IN (${openTask}))`).run(cutoff)
  // Orphan evidence files (e.g. after a crash between write and insert).
  const dir = join(ctx.dataDir, 'evidence')
  let orphans = 0
  if (existsSync(dir)) {
    const known = new Set(db.prepare('SELECT path FROM evidence WHERE path IS NOT NULL').all().map((r) => r.path))
    for (const f of readdirSync(dir)) {
      const rel = join('evidence', f)
      if (!known.has(rel) && statSync(join(dir, f)).mtimeMs < Date.parse(cutoff)) { rmSync(join(dir, f)); orphans++ }
    }
  }
  return { evidence: Number(r1.changes), actions: Number(r2.changes), runs: Number(r3.changes), orphanFiles: orphans }
}

// ── kill switch: DB flag OR a STOP file (so it works even without the CLI) ──
export function killSwitch(ctx) {
  const flag = getMeta(ctx.db, 'kill_switch')
  if (flag) return { on: true, reason: flag }
  if (existsSync(join(ctx.dataDir, 'STOP'))) return { on: true, reason: 'STOP file present' }
  return { on: false }
}
export function setKillSwitch(ctx, reason) {
  setMeta(ctx.db, 'kill_switch', reason ? redactString(reason) : null)
  if (!reason && existsSync(join(ctx.dataDir, 'STOP'))) rmSync(join(ctx.dataDir, 'STOP'))
}
