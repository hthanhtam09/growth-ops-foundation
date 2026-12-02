// Facts, owner decisions and inventories. Memory lives in SQLite, never only in
// chat. Every fact carries source, time, scope and verification status.
// Conflicting values are never silently overwritten: the new value is stored
// with status 'conflict' and surfaces in the digest until the owner resolves it.

import { tx } from './db.mjs'
import { GrowthError, iso, j, newId, pj, stableJson } from './util.mjs'
import { redact } from './redact.mjs'

export const VERIFICATION = ['VERIFIED', 'INDICATION', 'NOT_VERIFIED']

/** Days after which a fact of this kind should be re-verified. null = no expiry. */
export const FRESHNESS_DAYS = { product: 30, decision: null, ops: 1, content: 14, asset: 90, metric_gsc: 4, metric_ga4: 2, metric_bing: 4 }

export function putFact(ctx, { kind, key, value, scope, source, verification, observedAt, actor, ownerConfirmation }) {
  if (!['product', 'decision', 'ops'].includes(kind)) throw new GrowthError('permanent', `bad fact kind ${kind}`)
  if (!source) throw new GrowthError('permanent', 'a fact needs a source')
  if (!VERIFICATION.includes(verification)) throw new GrowthError('permanent', 'verification must be VERIFIED|INDICATION|NOT_VERIFIED')
  if (kind === 'decision') {
    // An agent's inference never becomes an owner decision.
    if (!/^owner(:|$)/.test(actor ?? '')) throw new GrowthError('permission', 'owner decisions can only be recorded by the owner')
    if (!ownerConfirmation) throw new GrowthError('permanent', 'owner decision needs a confirmation reference (message link, date)')
  }
  const now = iso(ctx.now())
  const safeValue = redact(value)
  return tx(ctx.db, () => {
    const current = ctx.db.prepare("SELECT * FROM facts WHERE kind = ? AND key = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1").get(kind, key)
    const id = newId('F')
    let status = 'active'
    if (current && stableJson(pj(current.value_json)) !== stableJson(safeValue)) {
      // Owner decisions supersede; everything else waits for review.
      if (kind === 'decision') {
        ctx.db.prepare("UPDATE facts SET status = 'superseded', superseded_by = ? WHERE id = ?").run(id, current.id)
      } else {
        status = 'conflict'
      }
    } else if (current) {
      // Same value: refresh the observation instead of duplicating.
      ctx.db.prepare('UPDATE facts SET observed_at = ?, verification = ?, source = ? WHERE id = ?').run(observedAt ?? now, verification, source, current.id)
      return { id: current.id, status: 'active', refreshed: true }
    }
    ctx.db.prepare(`INSERT INTO facts(id, kind, key, value_json, scope, source, verification, owner_confirmation, observed_at, created_by, created_at, status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, kind, key, j(safeValue), scope ?? null, source, verification, ownerConfirmation ?? null,
      observedAt ?? now, actor ?? 'system', now, status)
    return { id, status, conflictWith: status === 'conflict' ? current.id : undefined }
  })
}

export function resolveConflict(ctx, factId, { keep, actor }) {
  if (!/^owner(:|$)/.test(actor ?? '')) throw new GrowthError('permission', 'only the owner resolves conflicts')
  const f = ctx.db.prepare("SELECT * FROM facts WHERE id = ? AND status = 'conflict'").get(factId)
  if (!f) throw new GrowthError('permanent', 'no such conflict')
  tx(ctx.db, () => {
    const active = ctx.db.prepare("SELECT id FROM facts WHERE kind = ? AND key = ? AND status = 'active'").get(f.kind, f.key)
    if (keep === 'new') {
      if (active) ctx.db.prepare("UPDATE facts SET status = 'superseded', superseded_by = ? WHERE id = ?").run(f.id, active.id)
      ctx.db.prepare("UPDATE facts SET status = 'active' WHERE id = ?").run(f.id)
    } else {
      ctx.db.prepare("UPDATE facts SET status = 'superseded', superseded_by = ? WHERE id = ?").run(active?.id ?? null, f.id)
    }
  })
}

export function staleFacts(ctx) {
  const now = ctx.now().getTime()
  return ctx.db.prepare("SELECT * FROM facts WHERE status = 'active'").all().filter((f) => {
    const days = FRESHNESS_DAYS[f.kind]
    return days != null && now - Date.parse(f.observed_at) > days * 86400_000
  })
}

export function listFacts(ctx, { kind, status } = {}) {
  return ctx.db.prepare('SELECT * FROM facts WHERE (? IS NULL OR kind = ?) AND (? IS NULL OR status = ?) ORDER BY kind, key, created_at')
    .all(kind ?? null, kind ?? null, status ?? null, status ?? null)
}

export function upsertContent(ctx, row) {
  if (!row.url) throw new GrowthError('permanent', 'content row needs url')
  ctx.db.prepare(`INSERT INTO content_inventory(url, intent, topic, queries_json, related_json, changed_at, publish_state, source, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(url) DO UPDATE SET intent=excluded.intent, topic=excluded.topic, queries_json=excluded.queries_json,
    related_json=excluded.related_json, changed_at=excluded.changed_at, publish_state=excluded.publish_state, source=excluded.source, updated_at=excluded.updated_at`)
    .run(row.url, row.intent ?? null, row.topic ?? null, j(row.queries ?? []), j(row.related ?? []), row.changed_at ?? null,
      row.publish_state ?? 'unknown', row.source, iso(ctx.now()))
}

export function addAsset(ctx, a) {
  for (const k of ['file', 'license', 'output_kind', 'provenance', 'sha256']) if (!a[k]) throw new GrowthError('permanent', `asset.${k} is required`)
  if (!['real_output', 'illustration', 'mockup'].includes(a.output_kind)) throw new GrowthError('permanent', 'output_kind must be real_output|illustration|mockup')
  const dup = ctx.db.prepare('SELECT id, file FROM asset_inventory WHERE sha256 = ?').get(a.sha256)
  if (dup) return { duplicateOf: dup.id }
  const id = newId('AS')
  ctx.db.prepare(`INSERT INTO asset_inventory(id, source_family, file, used_in_json, license, conversion_json, output_kind, sha256, provenance, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, a.source_family ?? null, a.file, j(a.used_in ?? []), a.license, j(a.conversion ?? null), a.output_kind, a.sha256, a.provenance, iso(ctx.now()))
  return { id }
}

export function addExperiment(ctx, e) {
  for (const k of ['hypothesis', 'baseline']) if (!e[k]) throw new GrowthError('permanent', `experiment.${k} is required`)
  const id = newId('X')
  ctx.db.prepare(`INSERT INTO experiments(id, task_id, hypothesis, baseline_json, change_desc, release_ref, released_at, evaluate_after, limitations, state, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, e.task_id ?? null, e.hypothesis, j(e.baseline), e.change ?? null, e.release_ref ?? null,
    e.released_at ?? null, e.evaluate_after ?? null, e.limitations ?? null, e.state ?? 'planned', iso(ctx.now()))
  return { id }
}
