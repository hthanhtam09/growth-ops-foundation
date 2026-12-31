// Read-only data syncs. Each sync is idempotent per (source, date, dims):
// re-running a day replaces that day's rows instead of duplicating them.
// Missing credentials hand off to the owner ONCE (a deduped blocked task),
// they are never retried in a loop.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tx } from '../db.mjs'
import { breakerOpen, noteResult } from '../budget.mjs'
import { assertAllowed } from '../policy.mjs'
import { addEvidence, endRun, logAction, startRun } from '../log.mjs'
import { proposeTask, transition } from '../tasks.mjs'
import { GrowthError, dateInTz, iso, j, stableJson } from '../util.mjs'
import { SCOPES, ga4RunReport, ga4VerifyStream, gscQuery, loadServiceAccount, tokenProvider } from '../connectors/google.mjs'

const CONNECT_HELP = {
  gsc: 'Owner: add the Growth Ops service account as a Restricted (read-only) user in Search Console for sc-domain:mosacistudio.com, then set GROWTH_GOOGLE_CREDENTIALS on the runner.',
  ga4: 'Owner: add the service account as Viewer on the production GA4 property, put the property id in growth/config/connections.json.',
  bing: 'Owner: create a Bing Webmaster API key (read use only) and store it in the runner keychain/env as BING_WEBMASTER_API_KEY; never in the repo or chat.',
}

export function handoffMissingConnection(ctx, source, reason) {
  const res = proposeTask(ctx, {
    dedupe_key: `connect:${source}`, title: `Connect ${source.toUpperCase()} (read-only)`, task_type: 'owner_handoff',
    goal: CONNECT_HELP[source] ?? `Connect ${source}`, agent: 'growth-lead', permission_level: 'L0',
    acceptance: [`${source} sync runs once successfully and its evidence shows the correct property/domain`],
    evidence: [{ detail: reason }], created_by: `job:sync_${source}`, cooldown_days: 0,
  })
  if (res.created) {
    transition(ctx, res.task.id, 'ready', { actor: 'system', reason: 'handoff' })
    transition(ctx, res.task.id, 'running', { actor: 'system', reason: 'handoff' })
    transition(ctx, res.task.id, 'blocked', { actor: 'system', reason: `needs owner: ${reason}` })
  }
  return res.task.id
}

export function storeMetricRows(ctx, source, tz, rows) {
  const now = iso(ctx.now())
  return tx(ctx.db, () => {
    const st = ctx.db.prepare(`INSERT INTO metrics(source, date, tz, dim_key, dims_json, clicks, impressions, ctr, position, values_json, synced_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source, date, dim_key) DO UPDATE SET clicks=excluded.clicks, impressions=excluded.impressions,
      ctr=excluded.ctr, position=excluded.position, values_json=excluded.values_json, synced_at=excluded.synced_at`)
    for (const r of rows) st.run(source, r.date, tz, stableJson(r.dims), j(r.dims), r.clicks ?? null, r.impressions ?? null, r.ctr ?? null, r.position ?? null, j(r.values ?? null), now)
    return rows.length
  })
}

function connections(ctx) { return ctx.config.connections ?? {} }

export async function syncGsc(ctx, { days = 3, dimensions = ['date', 'query', 'page', 'country', 'device'] } = {}) {
  const conn = connections(ctx).gsc
  if (breakerOpen(ctx, 'gsc')) return { skipped: 'circuit open' }
  if (!conn?.site_url) return { blockedTask: handoffMissingConnection(ctx, 'gsc', 'no site_url in connections.json') }
  assertAllowed(ctx.policy, { action: 'gsc.read' })
  let key
  try { key = (ctx.loadServiceAccount ?? loadServiceAccount)() } catch (err) {
    return { blockedTask: handoffMissingConnection(ctx, 'gsc', err.message) }
  }
  const fetchImpl = ctx.fetch ?? fetch
  const token = ctx.googleToken ?? tokenProvider({ key, scope: SCOPES.gsc, fetchImpl })
  const end = new Date(ctx.now().getTime() - 3 * 86400_000) // final data lags ~2-3 days
  const start = new Date(end.getTime() - (days - 1) * 86400_000)
  const runId = startRun(ctx, { job: 'sync_gsc' })
  try {
    const res = await gscQuery({ fetchImpl, token, siteUrl: conn.site_url, startDate: dateInTz(start, 'America/Los_Angeles'), endDate: dateInTz(end, 'America/Los_Angeles'), dimensions })
    const rows = res.rows.map((r) => {
      const dims = Object.fromEntries(dimensions.map((d, i) => [d, r.keys[i]]))
      return { date: dims.date, dims, clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position }
    })
    const n = storeMetricRows(ctx, 'gsc', res.tz, rows)
    // Any page x (country|device|query) breakdown drops ~80% of impressions on
    // this site (Google privacy filtering; measured 2026-12-30: 33 vs 161 clicks
    // for the generator page). True totals need page without other dimensions:
    // 'gsc_page' = [date, page], 'gsc_site' = [date]. Use these for totals;
    // 'gsc' rows are only for query/country/device shares.
    const range = { startDate: dateInTz(start, 'America/Los_Angeles'), endDate: dateInTz(end, 'America/Los_Angeles') }
    let nPage = 0
    for (const [src, dims] of [['gsc_page', ['date', 'page']], ['gsc_site', ['date']]]) {
      const resP = await gscQuery({ fetchImpl, token, siteUrl: conn.site_url, ...range, dimensions: dims })
      const m = storeMetricRows(ctx, src, resP.tz, resP.rows.map((r) => {
        const d = Object.fromEntries(dims.map((k, i) => [k, r.keys[i]]))
        return { date: d.date, dims: d, clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position }
      }))
      if (src === 'gsc_page') nPage = m
      logAction(ctx, { runId, tool: 'gsc', action: 'gsc.read', target: conn.site_url, result: `${m} ${src} rows` })
    }
    logAction(ctx, { runId, tool: 'gsc', action: 'gsc.read', target: conn.site_url, result: `${n} rows` })
    const ev = addEvidence(ctx, { runId, kind: 'metric_snapshot', method: 'api', verification: 'VERIFIED',
      summary: `GSC ${conn.site_url} ${rows[0]?.date ?? '-'}..: ${n} rows (${res.limits.join('; ')})`, source: 'gsc api' })
    noteResult(ctx, 'gsc', true)
    ctx.db.prepare('UPDATE sync_state SET last_data_date = ? WHERE source = ?').run(dateInTz(end, 'America/Los_Angeles'), 'gsc')
    endRun(ctx, runId, { status: 'ok' })
    return { rows: n, pageRows: nPage, evidence: ev, truncated: res.truncated }
  } catch (err) {
    endRun(ctx, runId, { status: 'error', error: err.message, errorClass: err.errorClass })
    noteResult(ctx, 'gsc', false, err.message)
    if (['auth', 'permission', 'missing_credential'].includes(err.errorClass)) return { blockedTask: handoffMissingConnection(ctx, 'gsc', err.message) }
    throw err
  }
}

export async function syncGa4(ctx, { days = 3 } = {}) {
  const conn = connections(ctx).ga4
  if (breakerOpen(ctx, 'ga4')) return { skipped: 'circuit open' }
  if (!conn?.property_id) return { blockedTask: handoffMissingConnection(ctx, 'ga4', 'no property_id in connections.json') }
  assertAllowed(ctx.policy, { action: 'ga4.read' })
  let key
  try { key = (ctx.loadServiceAccount ?? loadServiceAccount)() } catch (err) {
    return { blockedTask: handoffMissingConnection(ctx, 'ga4', err.message) }
  }
  const fetchImpl = ctx.fetch ?? fetch
  const token = ctx.googleToken ?? tokenProvider({ key, scope: SCOPES.ga4, fetchImpl })
  const expectedId = conn.expected_measurement_id ?? readProdMeasurementId(ctx.targetRepo ?? ctx.repoRoot)
  const runId = startRun(ctx, { job: 'sync_ga4' })
  try {
    const stream = await ga4VerifyStream({ fetchImpl, token, propertyId: conn.property_id, expectedMeasurementId: expectedId, expectedHost: conn.expected_host ?? 'mosacistudio.com' })
    logAction(ctx, { runId, tool: 'ga4-admin', action: 'ga4.read', target: `property ${conn.property_id} stream check`, result: 'ok' })
    const events = ctx.config.connections.ga4.events
    const report = await ga4RunReport({ fetchImpl, token, propertyId: conn.property_id, body: {
      dateRanges: [{ startDate: `${days}daysAgo`, endDate: 'yesterday' }],
      dimensions: [{ name: 'date' }, { name: 'eventName' }, { name: 'sessionDefaultChannelGroup' }, { name: 'deviceCategory' }],
      metrics: [{ name: 'eventCount' }, { name: 'totalUsers' }],
      dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: events } } },
      limit: 100000,
    } })
    const rows = (report.rows ?? []).map((r) => {
      const [date, eventName, channel, device] = r.dimensionValues.map((v) => v.value)
      return { date: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`, dims: { eventName, channel, device },
        values: { eventCount: Number(r.metricValues[0].value), totalUsers: Number(r.metricValues[1].value) } }
    })
    const n = storeMetricRows(ctx, 'ga4', report.metadata?.timeZone ?? 'property', rows)
    // Funnel by acquisition channel: who first came from Organic Search and
    // went on to sign up, export or buy. Consent-mode limited (only users who
    // accepted analytics cookies), so it is a lower bound, never a total.
    const funnelEvents = ['signup_completed', 'export_completed', 'checkout_started', 'purchase'].filter((e) => events.includes(e))
    const fr = await ga4RunReport({ fetchImpl, token, propertyId: conn.property_id, body: {
      dateRanges: [{ startDate: `${days}daysAgo`, endDate: 'yesterday' }],
      dimensions: [{ name: 'date' }, { name: 'eventName' }, { name: 'firstUserDefaultChannelGroup' }],
      metrics: [{ name: 'eventCount' }, { name: 'totalUsers' }, { name: 'purchaseRevenue' }],
      dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: funnelEvents } } },
      limit: 100000,
    } })
    const nFunnel = storeMetricRows(ctx, 'ga4_funnel', fr.metadata?.timeZone ?? 'property', (fr.rows ?? []).map((r) => {
      const [date, eventName, firstChannel] = r.dimensionValues.map((v) => v.value)
      return { date: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`, dims: { eventName, firstChannel },
        values: { eventCount: Number(r.metricValues[0].value), totalUsers: Number(r.metricValues[1].value), purchaseRevenue: Number(r.metricValues[2]?.value ?? 0) } }
    }))
    logAction(ctx, { runId, tool: 'ga4', action: 'ga4.read', target: `property ${conn.property_id}`, result: `${nFunnel} funnel rows` })
    const seen = new Set(rows.map((r) => r.dims.eventName))
    const missing = events.filter((e) => !seen.has(e))
    const ev = addEvidence(ctx, { runId, kind: 'metric_snapshot', method: 'api', verification: 'VERIFIED',
      summary: `GA4 ${stream.host} (${stream.measurementId.slice(0, 5)}…): ${n} rows; events with no data in window: ${missing.join(', ') || 'none'} (no data ≠ broken: may be consent/volume)`, source: 'ga4 data api' })
    noteResult(ctx, 'ga4', true)
    const lastDate = rows.map((r) => r.date).sort().at(-1) ?? null
    ctx.db.prepare('UPDATE sync_state SET last_data_date = ? WHERE source = ?').run(lastDate, 'ga4')
    endRun(ctx, runId, { status: 'ok' })
    return { rows: n, evidence: ev, missingEvents: missing }
  } catch (err) {
    endRun(ctx, runId, { status: 'error', error: err.message, errorClass: err.errorClass })
    noteResult(ctx, 'ga4', false, err.message)
    if (['auth', 'permission', 'missing_credential'].includes(err.errorClass)) return { blockedTask: handoffMissingConnection(ctx, 'ga4', err.message) }
    throw err
  }
}

export function readProdMeasurementId(repoRoot) {
  const env = readFileSync(join(repoRoot, '.env.production'), 'utf8')
  const id = env.match(/^NEXT_PUBLIC_GA_MEASUREMENT_ID=(G-[A-Z0-9]+)/m)?.[1]
  if (!id) throw new GrowthError('permanent', 'no production GA measurement id in .env.production')
  return id
}

export async function syncBing(ctx) {
  const conn = connections(ctx).bing
  if (!conn?.site_url || !process.env.BING_WEBMASTER_API_KEY) {
    return { blockedTask: handoffMissingConnection(ctx, 'bing', 'Bing site_url or BING_WEBMASTER_API_KEY not configured') }
  }
  // Phase 2: implement after the owner confirms which Bing data is reachable.
  throw new GrowthError('permanent', 'Bing sync not implemented yet (Phase 2)')
}
