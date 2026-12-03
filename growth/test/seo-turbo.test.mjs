import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, existsSync } from 'node:fs'
const D = new URL('../skills/seo-turbo/', import.meta.url)
test('only adopted seo-turbo playbooks are vendored', () => {
  const dirs = readdirSync(D, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()
  assert.deepEqual(dirs, ['audit', 'keywords', 'outline', 'plan', 'refresh', 'report', 'striking', 'write'])
  for (const d of ['publish', 'social', 'setup', 'backlinks']) assert.ok(!existsSync(new URL(d, D)))
})
test('no Wriai connection/credit files or MCP config are vendored', () => {
  for (const d of readdirSync(D, { withFileTypes: true }).filter(d => d.isDirectory())) {
    const r = new URL(`${d.name}/references/`, D)
    if (existsSync(r)) for (const f of readdirSync(r)) assert.ok(!/wriai-connection|credit-costs/.test(f), f)
  }
  assert.ok(!existsSync(new URL('../../.mcp.json', D)))
})
test('override rule forbids wriai and publishing', () => {
  const r = readFileSync(new URL('../../rules/seo-turbo.md', D), 'utf8')
  assert.match(r, /Free tier only/); assert.match(r, /Never publish/)
})
