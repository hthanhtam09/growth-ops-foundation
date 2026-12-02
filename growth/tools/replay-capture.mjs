// Replays a captured snapshot (see growth/fixtures/) through the real health
// check job, for runners whose network cannot reach the site. Evidence is
// labelled with the capture's vantage point. Usage:
//   node growth/tools/replay-capture.mjs growth/fixtures/prod-capture-2026-12-02.json
import { readFileSync } from 'node:fs'
import { createContext } from '../src/context.mjs'
import { healthCheck } from '../src/jobs/healthCheck.mjs'

const cap = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const origin = 'https://mosacistudio.com'
const fetchImpl = async (url) => {
  const { pathname } = new URL(url)
  if (pathname === '/robots.txt') return new Response(cap.robots_txt_excerpt)
  if (pathname === '/sitemap.xml') return new Response(`<urlset>${cap.sitemap.key_pages_present.map((p) => `<url><loc>${origin}${p === '/' ? '' : p}</loc></url>`).join('')}</urlset>`)
  const p = cap.pages[pathname]
  if (!p) return new Response('', { status: 404 })
  const head = `<head><title>${p.title}</title>${p.description_present ? '<meta name="description" content="x">' : ''}<link rel="canonical" href="${p.canonical}"></head>`
  return new Response(`<html>${head}<body>${'<h1>x</h1>'.repeat(p.h1)}</body></html>`, { status: p.status, headers: p.x_robots_tag ? { 'x-robots-tag': p.x_robots_tag } : {} })
}
const ctx = createContext({ fetchImpl })
ctx.config.sites = { ...ctx.config.sites, delay_ms: 0, base_url: origin }
const out = await healthCheck(ctx)
ctx.db.prepare("UPDATE evidence SET summary = summary || ? , source = ? WHERE id = ?")
  .run(` [replayed from capture ${cap.captured_at}; vantage: ${cap.vantage}]`, `capture:${process.argv[2]}`, out.evidenceId)
console.log(JSON.stringify(out, null, 2))
