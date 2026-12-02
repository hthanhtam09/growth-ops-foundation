// Read-only Google connectors (Search Console, GA4 Data + Admin read).
//
// Auth: a service account key file whose path is in GROWTH_GOOGLE_CREDENTIALS.
// The file lives OUTSIDE the repo (e.g. ~/.config/mosaci-growth/). The owner
// adds the service account's email as a *Restricted* user in Search Console
// and as *Viewer* on the GA4 property. Scopes are read-only. Tokens are kept
// in memory only and never logged.

import { createSign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { GrowthError } from '../util.mjs'

export const SCOPES = {
  gsc: 'https://www.googleapis.com/auth/webmasters.readonly',
  ga4: 'https://www.googleapis.com/auth/analytics.readonly',
}

const b64url = (b) => Buffer.from(b).toString('base64url')

export function loadServiceAccount(env = process.env) {
  const path = env.GROWTH_GOOGLE_CREDENTIALS
  if (!path) throw new GrowthError('missing_credential', 'GROWTH_GOOGLE_CREDENTIALS is not set')
  let key
  try { key = JSON.parse(readFileSync(path, 'utf8')) } catch { throw new GrowthError('missing_credential', 'credential file unreadable') }
  if (key.type !== 'service_account' || !key.client_email || !key.private_key) throw new GrowthError('missing_credential', 'not a service account key file')
  return key
}

export function tokenProvider({ key, scope, fetchImpl = fetch, now = () => Date.now() }) {
  let cached = null
  return async () => {
    if (cached && cached.exp - 60_000 > now()) return cached.token
    const iat = Math.floor(now() / 1000)
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
    const body = b64url(JSON.stringify({ iss: key.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600 }))
    const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(key.private_key).toString('base64url')
    const res = await fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${body}.${sig}` }),
    })
    if (res.status === 400 || res.status === 401) throw new GrowthError('auth', `token exchange refused (${res.status})`)
    if (!res.ok) throw new GrowthError('transient', `token endpoint ${res.status}`)
    const data = await res.json()
    cached = { token: data.access_token, exp: now() + data.expires_in * 1000 }
    return cached.token
  }
}

/** Maps HTTP failures to error classes the runner understands. */
export async function googleJson(fetchImpl, url, { token, body, source }) {
  const res = await fetchImpl(url, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (res.status === 429) {
    const ra = Number(res.headers.get('retry-after'))
    throw new GrowthError('rate_limited', `${source} rate limited`, { retryAfterMs: ra > 0 ? ra * 1000 : 0, source })
  }
  if (res.status === 401) throw new GrowthError('auth', `${source}: credentials rejected (401)`)
  if (res.status === 403) throw new GrowthError('permission', `${source}: no access to this property (403)`)
  if (res.status >= 500) throw new GrowthError('transient', `${source}: ${res.status}`)
  if (!res.ok) throw new GrowthError('permanent', `${source}: ${res.status}`)
  return res.json()
}

/**
 * Search Console Search Analytics, all rows for [startDate, endDate] by the
 * given dimensions, paged at 25k rows. GSC dates are Pacific Time and the
 * API omits anonymized queries and caps rows; both limits are returned so
 * reports can say what they do not cover.
 */
export async function gscQuery({ fetchImpl = fetch, token, siteUrl, startDate, endDate, dimensions, maxRows = 100_000 }) {
  const rows = []
  for (let startRow = 0; startRow < maxRows; startRow += 25_000) {
    const data = await googleJson(fetchImpl,
      `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
      { token, source: 'gsc', body: { startDate, endDate, dimensions, rowLimit: 25_000, startRow, dataState: 'final' } })
    const batch = data.rows ?? []
    rows.push(...batch)
    if (batch.length < 25_000) break
  }
  return { rows, truncated: rows.length >= maxRows, tz: 'America/Los_Angeles', limits: ['anonymized queries omitted', 'row cap per request 25k', 'dataState=final (2-3 day delay)'] }
}

export async function ga4RunReport({ fetchImpl = fetch, token, propertyId, body }) {
  return googleJson(fetchImpl, `https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`, { token, body, source: 'ga4' })
}

/** Confirms the property's web stream is the production one (measurement ID + domain), not dev. */
export async function ga4VerifyStream({ fetchImpl = fetch, token, propertyId, expectedMeasurementId, expectedHost }) {
  const data = await googleJson(fetchImpl, `https://analyticsadmin.googleapis.com/v1beta/properties/${propertyId}/dataStreams`, { token, source: 'ga4-admin' })
  const web = (data.dataStreams ?? []).filter((s) => s.type === 'WEB_DATA_STREAM')
  const match = web.find((s) => s.webStreamData?.measurementId === expectedMeasurementId)
  if (!match) throw new GrowthError('permission', `GA4 property ${propertyId} has no stream with the production measurement ID; refusing to sync (dev/prod mix-up guard)`)
  const host = new URL(match.webStreamData.defaultUri || 'https://invalid').host
  if (host !== expectedHost) throw new GrowthError('permission', `GA4 stream default URI host ${host} ≠ ${expectedHost}`)
  return { streamId: match.name, measurementId: expectedMeasurementId, host }
}
