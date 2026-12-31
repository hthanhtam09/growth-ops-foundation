// Owner report (Vietnamese): daily, weekly (Monday) and monthly (1st). Built
// only from synced data and the task/run log, so every number has a source.
// Totals come from gsc_site / gsc_page (never from query-level 'gsc' rows).

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dateInTz } from '../util.mjs'

const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10)
const pct = (a, b) => (b ? `${a >= b ? '+' : ''}${(((a - b) / b) * 100).toFixed(0)}%` : 'n/a')
const fmt = (n) => Math.round(n).toLocaleString('vi-VN')

function gscTotals(db, from, to) {
  const r = db.prepare(`SELECT SUM(clicks) c, SUM(impressions) i, SUM(position*impressions)/NULLIF(SUM(impressions),0) p, COUNT(DISTINCT date) d
    FROM metrics WHERE source='gsc_site' AND date BETWEEN ? AND ?`).get(from, to)
  return { clicks: r.c ?? 0, impr: r.i ?? 0, pos: r.p, days: r.d }
}
function topPages(db, from, to, n = 5) {
  return db.prepare(`SELECT json_extract(dims_json,'$.page') page, SUM(clicks) c, SUM(impressions) i
    FROM metrics WHERE source='gsc_page' AND date BETWEEN ? AND ? GROUP BY page ORDER BY c DESC, i DESC LIMIT ?`).all(from, to, n)
}
function funnel(db, from, to) {
  const rows = db.prepare(`SELECT json_extract(dims_json,'$.eventName') e, json_extract(dims_json,'$.firstChannel') ch,
    SUM(json_extract(values_json,'$.totalUsers')) u, SUM(json_extract(values_json,'$.purchaseRevenue')) rev
    FROM metrics WHERE source='ga4_funnel' AND date BETWEEN ? AND ? GROUP BY e, ch`).all(from, to)
  const out = {}
  for (const r of rows) {
    const o = (out[r.e] ??= { all: 0, organic: 0, rev: 0, revOrganic: 0 })
    o.all += r.u ?? 0; o.rev += r.rev ?? 0
    if (r.ch === 'Organic Search') { o.organic += r.u ?? 0; o.revOrganic += r.rev ?? 0 }
  }
  return out
}

export function buildOwnerReport(ctx, period = 'daily') {
  const db = ctx.db
  const tz = ctx.config.schedule.timezone
  const today = dateInTz(ctx.now(), tz)
  const gscLast = db.prepare("SELECT MAX(date) d FROM metrics WHERE source='gsc_site'").get().d
  const gaLast = db.prepare("SELECT MAX(date) d FROM metrics WHERE source='ga4_funnel'").get().d
  const span = { daily: 7, weekly: 7, monthly: 28 }[period]
  const title = { daily: 'Báo cáo ngày', weekly: 'Báo cáo tuần', monthly: 'Báo cáo tháng' }[period]
  const L = [`# ${title} — ${today}`, '']

  L.push('## Search (Google Search Console, dữ liệu final)', '')
  if (!gscLast) L.push('- Chưa có dữ liệu GSC tổng site (gsc_site). Cần chạy backfill-gsc.')
  else {
    const to = gscLast, from = addDays(to, -(span - 1)), pTo = addDays(from, -1), pFrom = addDays(pTo, -(span - 1))
    const cur = gscTotals(db, from, to), prev = gscTotals(db, pFrom, pTo)
    // Compare per-day averages so a partial earlier period can't inflate growth.
    const avg = (t) => (t.days ? { c: t.clicks / t.days, i: t.impr / t.days } : { c: 0, i: 0 })
    const a = avg(cur), b = avg(prev)
    const cmp = prev.days >= Math.ceil(span / 2)
      ? `TB/ngày ${pct(a.c, b.c)} click, ${pct(a.i, b.i)} hiển thị so với ${span} ngày trước${prev.days < span ? ` (kỳ trước chỉ có ${prev.days}/${span} ngày)` : ''}`
      : `chưa đủ dữ liệu kỳ trước để so sánh (${prev.days}/${span} ngày)`
    L.push(`- ${span} ngày ${from}…${to} (giờ Los Angeles): **${fmt(cur.clicks)} click**, ${fmt(cur.impr)} lượt hiển thị, vị trí TB ${cur.pos?.toFixed(1) ?? '–'}; ${cmp}.`)
    if (period === 'daily') { const d = gscTotals(db, to, to); L.push(`- Ngày gần nhất có số (${to}): ${fmt(d.clicks)} click, ${fmt(d.impr)} hiển thị.`) }
    if (cur.days < span) L.push(`- Lưu ý: chỉ có ${cur.days}/${span} ngày dữ liệu.`)
    L.push('', 'Trang nhiều click nhất:')
    for (const p of topPages(db, from, to)) L.push(`- ${p.page.replace(/^https:\/\/mosacistudio\.com/, '') || '/'}: ${fmt(p.c)} click / ${fmt(p.i)} hiển thị`)
  }

  L.push('', '## Phễu sản phẩm (GA4, chỉ người đồng ý cookie: con số tối thiểu, không phải tổng)', '')
  if (!gaLast) L.push('- Chưa có dữ liệu phễu GA4 (ga4_funnel).')
  else {
    const to = gaLast, from = addDays(to, -(span - 1))
    const f = funnel(db, from, to)
    const row = (k, label) => { const v = f[k] ?? { all: 0, organic: 0 }; return `- ${label}: ${fmt(v.all)} người-ngày (từ Organic Search: ${fmt(v.organic)})` }
    L.push(`Khoảng ${from}…${to} (người-ngày: cộng số người từng ngày, một người quay lại ngày khác bị đếm lại):`)
    L.push(row('signup_completed', 'Đăng ký xong'), row('export_completed', 'Export thành công'), row('checkout_started', 'Bắt đầu checkout'), row('purchase', 'Mua credit'))
    const p = f.purchase ?? { rev: 0, revOrganic: 0 }
    L.push(`- Doanh thu ghi nhận qua GA4: ${p.rev.toFixed(2)} USD (kênh đầu tiên Organic Search: ${p.revOrganic.toFixed(2)} USD). Đây là số GA4 thấy, không phải số Paddle.`)
  }

  const since = addDays(today, -span)
  L.push('', '## Việc đã làm và vướng mắc', '')
  const done = db.prepare("SELECT title, state FROM tasks WHERE updated_at >= ? AND state IN ('released','measuring','closed') ORDER BY updated_at DESC LIMIT 10").all(since)
  const blocked = db.prepare("SELECT title, blocked_reason FROM tasks WHERE state='blocked' ORDER BY priority LIMIT 10").all()
  const failed = db.prepare("SELECT job, error FROM runs WHERE started_at >= ? AND status='error' ORDER BY started_at DESC LIMIT 5").all(since)
  L.push(done.length ? done.map((t) => `- Xong (${t.state}): ${t.title}`).join('\n') : '- Không có task nào hoàn tất trong kỳ.')
  for (const t of blocked) L.push(`- Bị chặn: ${t.title}: ${t.blocked_reason}`)
  for (const r of failed) L.push(`- Lỗi job ${r.job}: ${String(r.error).slice(0, 160)}`)
  const sync = db.prepare("SELECT source, last_success_at, last_error FROM sync_state WHERE source IN ('gsc','ga4','bing')").all()
  for (const s of sync) if (s.last_error) L.push(`- Đồng bộ ${s.source} lỗi gần nhất: ${s.last_error}`)
  L.push('', `_Nguồn: growth.db (gsc_site, gsc_page, ga4_funnel, tasks, runs). GSC trễ ~3 ngày. Chưa có số Paddle/Supabase._`)
  return L.join('\n')
}

export function writeOwnerReport(ctx, { period } = {}) {
  const tz = ctx.config.schedule.timezone
  const today = dateInTz(ctx.now(), tz)
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay()
  const periods = period ? [period] : ['daily', ...(dow === 1 ? ['weekly'] : []), ...(today.endsWith('-01') ? ['monthly'] : [])]
  const dir = join(ctx.dataDir, 'reports')
  mkdirSync(dir, { recursive: true })
  const paths = []
  for (const p of periods) {
    const md = buildOwnerReport(ctx, p)
    const f = join(dir, `${p}-${today}.md`)
    writeFileSync(f, md)
    writeFileSync(join(dir, `latest-${p}.md`), md)
    paths.push(f)
  }
  return { paths }
}
