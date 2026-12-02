// Light, read-only health check of key public URLs (L0). A fixed list, one
// request per URL, a pause between requests, no crawling, no auth routes, no
// form posts. What it cannot see (JS/hydration errors, mobile overflow, the
// free tool working) needs the browser QA path and is reported as NOT_VERIFIED.

import { assertAllowed } from '../policy.mjs'
import { addEvidence, logAction, startRun, endRun } from '../log.mjs'
import { putFact } from '../memory.mjs'
import { proposeTask } from '../tasks.mjs'
import { GrowthError, sleep } from '../util.mjs'

const attr = (tag, name) => tag.match(new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, 'i'))?.[1]

export function parseHead(html) {
  const head = html.slice(0, 200_000)
  const links = [...head.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0])
  const metas = [...head.matchAll(/<meta\b[^>]*>/gi)].map((m) => m[0])
  const canonical = links.find((l) => /rel\s*=\s*["']canonical["']/i.test(l))
  const robots = metas.find((m) => /name\s*=\s*["']robots["']/i.test(m))
  const desc = metas.find((m) => /name\s*=\s*["']description["']/i.test(m))
  return {
    canonical: canonical ? attr(canonical, 'href') : null,
    robots: robots ? attr(robots, 'content') : null,
    title: head.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim() ?? null,
    description: desc ? attr(desc, 'content') : null,
    h1: (head.match(/<h1[\s>]/gi) ?? []).length,
  }
}

/** True only when the group for "User-agent: *" disallows the whole site (other bots' groups are ignored). */
export function robotsBlocksAll(text) {
  const groups = text.replace(/#.*$/gm, '').split(/\n\s*\n/)
  return groups.some((g) => /^\s*user-agent:\s*\*\s*$/im.test(g) && /^\s*disallow:\s*\/\s*$/im.test(g))
}

const norm = (u) => { const x = new URL(u); return `${x.origin}${x.pathname === '/' ? '' : x.pathname.replace(/\/$/, '')}` }

/** Pure checks on one fetched page. Returns a list of { code, detail, severity }. */
export function checkPage(page, { canonicalOrigin }) {
  const p = []
  if (page.status >= 500) p.push({ code: 'http_5xx', detail: `status ${page.status}`, severity: 'high' })
  else if (page.status >= 400) p.push({ code: 'http_4xx', detail: `status ${page.status}`, severity: 'high' })
  if (page.redirectChain.length > 1) p.push({ code: 'redirect_chain', detail: page.redirectChain.join(' → '), severity: 'medium' })
  if (page.status === 200) {
    const want = norm(canonicalOrigin + page.path)
    if (!page.head.canonical) p.push({ code: 'canonical_missing', detail: 'no rel=canonical', severity: 'high' })
    else if (norm(new URL(page.head.canonical, canonicalOrigin).href) !== want) p.push({ code: 'canonical_mismatch', detail: `${page.head.canonical} ≠ ${want}`, severity: 'high' })
    if (/noindex/i.test(page.head.robots ?? '') || /noindex/i.test(page.xRobots ?? '')) p.push({ code: 'noindex', detail: page.head.robots ?? page.xRobots, severity: 'high' })
    if (!page.head.title) p.push({ code: 'title_missing', detail: '', severity: 'medium' })
    if (!page.head.description) p.push({ code: 'description_missing', detail: '', severity: 'low' })
    if (page.head.h1 !== 1) p.push({ code: 'h1_count', detail: `${page.head.h1} <h1>`, severity: 'low' })
  }
  if (page.inSitemap === false) p.push({ code: 'not_in_sitemap', detail: '', severity: 'medium' })
  return p
}

async function fetchManual(fetchImpl, url, { signal, userAgent, timeoutMs }) {
  const chain = []
  let cur = url
  for (let i = 0; i < 4; i++) {
    const ac = AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(timeoutMs)])
    const res = await fetchImpl(cur, { redirect: 'manual', signal: ac, headers: { 'user-agent': userAgent, accept: 'text/html,application/xml,text/plain' } })
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      chain.push(`${res.status} ${new URL(cur).pathname}`)
      cur = new URL(res.headers.get('location'), cur).href
      continue
    }
    const text = await res.text()
    return { status: res.status, text, headers: res.headers, chain, finalUrl: cur }
  }
  return { status: 310, text: '', headers: new Headers(), chain, finalUrl: cur }
}

export async function healthCheck(ctx, options = {}) {
  const site = { ...ctx.config.sites, ...options }
  const fetchImpl = ctx.fetch ?? fetch
  assertAllowed(ctx.policy, { action: 'http.get.public' })
  const runId = startRun(ctx, { job: 'health_check' })
  const results = []
  let networkErrors = 0
  try {
    // robots + sitemap first; sitemap membership is checked, not crawled.
    let sitemapUrls = null
    const robots = await fetchManual(fetchImpl, `${site.base_url}/robots.txt`, { userAgent: site.user_agent, timeoutMs: site.timeout_ms })
    logAction(ctx, { runId, tool: 'fetch', action: 'http.get.public', target: '/robots.txt', result: String(robots.status) })
    const robotsProblems = []
    if (robots.status !== 200) robotsProblems.push({ code: 'robots_status', detail: String(robots.status), severity: 'high' })
    else if (robotsBlocksAll(robots.text)) robotsProblems.push({ code: 'robots_blocks_all', detail: 'User-agent: * disallows /', severity: 'high' })
    await sleep(site.delay_ms)
    const sm = await fetchManual(fetchImpl, `${site.base_url}/sitemap.xml`, { userAgent: site.user_agent, timeoutMs: site.timeout_ms })
    logAction(ctx, { runId, tool: 'fetch', action: 'http.get.public', target: '/sitemap.xml', result: String(sm.status) })
    if (sm.status === 200) sitemapUrls = new Set([...sm.text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => norm(m[1])))
    else robotsProblems.push({ code: 'sitemap_status', detail: String(sm.status), severity: 'high' })
    results.push({ path: '/robots.txt+/sitemap.xml', problems: robotsProblems, sitemap_count: sitemapUrls?.size ?? null })

    for (const path of site.key_pages.slice(0, site.max_pages)) {
      await sleep(site.delay_ms)
      try {
        const r = await fetchManual(fetchImpl, site.base_url + path, { userAgent: site.user_agent, timeoutMs: site.timeout_ms })
        const page = {
          path, status: r.status, redirectChain: r.chain, head: parseHead(r.text), xRobots: r.headers.get('x-robots-tag'),
          inSitemap: sitemapUrls ? sitemapUrls.has(norm(site.canonical_origin + path)) : null,
        }
        const problems = checkPage(page, { canonicalOrigin: site.canonical_origin })
        results.push({ path, status: r.status, problems, title: page.head.title })
        logAction(ctx, { runId, tool: 'fetch', action: 'http.get.public', target: path, result: String(r.status) })
      } catch (err) {
        networkErrors++
        results.push({ path, status: null, problems: [{ code: 'fetch_error', detail: err.name, severity: 'unknown' }] })
        logAction(ctx, { runId, tool: 'fetch', action: 'http.get.public', target: path, result: 'error', error: err.message })
      }
    }
  } catch (err) {
    endRun(ctx, runId, { status: 'error', error: err.message, errorClass: 'transient' })
    throw new GrowthError('transient', `health check could not reach the site from this runner: ${err.message}`)
  }

  const allFailed = networkErrors === site.key_pages.slice(0, site.max_pages).length
  const evidenceId = addEvidence(ctx, {
    runId, kind: 'http_check', method: 'http',
    // Seen from this runner only. A runner-side network failure is not proof the site is down for users.
    verification: allFailed ? 'NOT_VERIFIED' : 'VERIFIED',
    summary: `health check ${site.base_url}: ${results.filter((r) => r.problems.length).length}/${results.length} with problems; runner network errors ${networkErrors}. Not checked here: JS/hydration errors, mobile overflow, free tool.`,
    source: site.base_url, payload: results,
  })

  const proposed = []
  const seenKeys = new Set()
  for (const r of results) {
    for (const pr of r.problems) {
      if (pr.code === 'fetch_error') continue // tool-side; tracked in ops memory, never a product task by itself
      const key = `health:${r.path}:${pr.code}`
      // Require the same problem on two consecutive runs before creating work.
      const prev = ctx.db.prepare("SELECT value_json FROM facts WHERE kind = 'ops' AND key = ? AND status = 'active'").get(key)
      putFact(ctx, { kind: 'ops', key, value: { seen: true }, source: `evidence:${evidenceId}`, verification: 'VERIFIED', actor: 'job:health_check' })
      seenKeys.add(key)
      if (!prev) continue
      const res = proposeTask(ctx, {
        dedupe_key: key, title: `Health: ${pr.code} on ${r.path}`, task_type: 'investigate_health',
        goal: `Reproduce and scope "${pr.code}" on ${r.path}; fix only if it reproduces outside this runner.`,
        agent: 'growth-engineer', permission_level: 'L1', priority: pr.severity === 'high' ? 1 : 3,
        evidence: [{ evidence_id: evidenceId, detail: pr.detail, verification: 'VERIFIED (runner)' }],
        acceptance: ['Reproduced from a second vantage point (browser or curl from owner machine) or closed as NO CHANGE', 'If fixed: test added, QA pass, diff ready for owner'],
        created_by: 'job:health_check',
      })
      if (res.created) proposed.push(res.task.id)
    }
  }
  // A problem that is gone resets its two-run counter (unless the run itself failed).
  if (!allFailed) {
    for (const f of ctx.db.prepare("SELECT id, key FROM facts WHERE kind = 'ops' AND key LIKE 'health:%' AND status = 'active'").all()) {
      if (!seenKeys.has(f.key)) ctx.db.prepare("UPDATE facts SET status = 'superseded' WHERE id = ?").run(f.id)
    }
  }
  if (allFailed) {
    putFact(ctx, { kind: 'ops', key: 'tool:health_check:network', value: { allFailed: true }, source: `run:${runId}`, verification: 'INDICATION', actor: 'job:health_check' })
  }
  endRun(ctx, runId, { status: allFailed ? 'error' : 'ok', error: allFailed ? 'all fetches failed from runner' : null })
  return { evidenceId, pages: results.length, withProblems: results.filter((r) => r.problems.length).map((r) => ({ path: r.path, problems: r.problems.map((p) => p.code) })), proposed, networkErrors }
}
