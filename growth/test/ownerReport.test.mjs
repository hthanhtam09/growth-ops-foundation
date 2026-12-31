import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildOwnerReport } from '../src/jobs/ownerReport.mjs'
import { storeMetricRows } from '../src/jobs/sync.mjs'
import { makeCtx, clock } from './helpers.mjs'
test('owner report uses gsc_site and ga4_funnel', async () => {
  const ctx = makeCtx({ now: clock('2026-12-31T02:00:00Z') })
  const days = Array.from({ length: 14 }, (_, i) => `2026-12-${String(10 + i).padStart(2, '0')}`)
  storeMetricRows(ctx, 'gsc_site', 'LA', days.map((d, i) => ({ date: d, dims: { date: d }, clicks: i < 7 ? 10 : 20, impressions: 100, position: 9 })))
  storeMetricRows(ctx, 'gsc_page', 'LA', [{ date: days[13], dims: { date: days[13], page: 'https://mosacistudio.com/free-printables' }, clicks: 5, impressions: 9, position: 4 }])
  storeMetricRows(ctx, 'gsc', 'LA', [{ date: days[13], dims: { q: 1 }, clicks: 999, impressions: 999, position: 1 }])
  storeMetricRows(ctx, 'ga4_funnel', 'p', [{ date: days[13], dims: { eventName: 'purchase', firstChannel: 'Organic Search' }, values: { eventCount: 1, totalUsers: 1, purchaseRevenue: 9.5 } }])
  const r = buildOwnerReport(ctx, 'daily')
  assert.match(r, /140 click/); assert.match(r, /\+100% click/); assert.match(r, /9\.50 USD/); assert.doesNotMatch(r, /999/)
  assert.match(r, /\/free-printables/)
})
