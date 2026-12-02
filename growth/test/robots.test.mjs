import { test } from 'node:test'
import assert from 'node:assert/strict'
import { robotsBlocksAll } from '../src/jobs/healthCheck.mjs'

test('robots: another bot disallowing / does not count as blocking everyone', () => {
  assert.equal(robotsBlocksAll('User-Agent: *\nAllow: /\nDisallow: /admin\n\nUser-Agent: Bytespider\nDisallow: /\n'), false)
  assert.equal(robotsBlocksAll('User-Agent: Bytespider\nDisallow: /\n\nUser-Agent: *\nAllow: /\n'), false)
  assert.equal(robotsBlocksAll('User-agent: *\nDisallow: /\n'), true)
})
