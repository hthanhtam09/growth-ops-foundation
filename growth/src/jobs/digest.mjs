// Short owner digest (Vietnamese), written as Markdown + a static HTML page
// under growth/.data/reports/. It reports what needs the owner first, then
// state, spend and data freshness. No PII: everything here is already redacted.

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { costReport } from '../budget.mjs'
import { listApprovals } from '../approvals.mjs'
import { killSwitch } from '../log.mjs'
import { staleFacts } from '../memory.mjs'
import { dateInTz, iso } from '../util.mjs'

export function buildDigest(ctx) {
  const db = ctx.db
  const since = iso(ctx.now().getTime() - 7 * 86400_000)
  const byState = Object.fromEntries(db.prepare('SELECT state, COUNT(*) n FROM tasks GROUP BY state').all().map((r) => [r.state, r.n]))
  const blocked = db.prepare("SELECT id, title, blocked_reason FROM tasks WHERE state = 'blocked' ORDER BY priority").all()
  const review = db.prepare("SELECT id, title FROM tasks WHERE state = 'review' ORDER BY priority").all()
  const approvals = listApprovals(ctx, 'pending')
  const conflicts = db.prepare("SELECT id, kind, key FROM facts WHERE status = 'conflict'").all()
  const runs = db.prepare("SELECT status, COUNT(*) n FROM runs WHERE started_at >= ? GROUP BY status").all(since)
  const sync = db.prepare("SELECT source, last_success_at, last_error, circuit_open_until FROM sync_state WHERE source NOT LIKE 'exec:%' ORDER BY source").all()
  const cost = costReport(ctx)
  const ks = killSwitch(ctx)
  const stale = staleFacts(ctx)

  const L = []
  L.push(`# Growth Ops digest — ${dateInTz(ctx.now(), ctx.config.schedule.timezone)}`, '')
  if (ks.on) L.push(`**⛔ Kill switch đang BẬT:** ${ks.reason}`, '')
  L.push('## Cần owner', '')
  if (!approvals.length && !blocked.length && !conflicts.length && !review.length) L.push('- Không có việc cần owner.')
  for (const a of approvals) L.push(`- Duyệt **${a.action}** (${a.level}) cho task ${a.task_id} — \`growth approve ${a.id}\` / \`growth reject ${a.id}\`, hết hạn ${a.expires_at}`)
  for (const t of review) L.push(`- Review: ${t.title} (${t.id})`)
  for (const t of blocked) L.push(`- Blocked: ${t.title} (${t.id}) — ${t.blocked_reason}`)
  for (const c of conflicts) L.push(`- Dữ liệu mâu thuẫn: ${c.kind}/${c.key} (${c.id})`)
  L.push('', '## Trạng thái task', '', Object.entries(byState).map(([s, n]) => `${s}: ${n}`).join(' · ') || 'chưa có task', '')
  L.push('## Run 7 ngày', '', runs.map((r) => `${r.status}: ${r.n}`).join(' · ') || 'không có run', '')
  L.push('## Chi phí (USD)', '')
  L.push(cost.confirmed_by_owner ? '' : '- Ngân sách **chưa được owner chốt**: mọi thao tác trả phí đang tắt.')
  for (const [c, v] of Object.entries(cost)) if (typeof v === 'object') L.push(`- ${c}: hôm nay ${v.day.toFixed(2)} / ${v.limits.per_day}, tháng ${v.month.toFixed(2)} / ${v.limits.per_month}`)
  L.push('', '## Nguồn dữ liệu', '')
  if (!sync.length) L.push('- Chưa có lần đồng bộ nào.')
  for (const s of sync) L.push(`- ${s.source}: thành công gần nhất ${s.last_success_at ?? 'chưa có'}${s.last_error ? `; lỗi gần nhất: ${s.last_error}` : ''}${s.circuit_open_until ? `; circuit mở tới ${s.circuit_open_until}` : ''}`)
  if (stale.length) L.push('', `Fact cần xác minh lại: ${stale.length}`)
  return L.join('\n')
}

const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])

export function writeDigest(ctx) {
  const md = buildDigest(ctx)
  const dir = join(ctx.dataDir, 'reports')
  mkdirSync(dir, { recursive: true })
  const stamp = dateInTz(ctx.now(), ctx.config.schedule.timezone)
  writeFileSync(join(dir, `digest-${stamp}.md`), md)
  const html = `<!doctype html><meta charset="utf-8"><title>Growth Ops ${stamp}</title><style>body{font:15px/1.5 system-ui;max-width:760px;margin:2rem auto;padding:0 1rem}pre{white-space:pre-wrap}</style><pre>${esc(md)}</pre>`
  writeFileSync(join(dir, 'latest.html'), html)
  return { path: join('reports', `digest-${stamp}.md`) }
}
