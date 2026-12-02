import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createContext, loadConfig } from '../src/context.mjs'
import { fixtureExecutor } from '../src/executors.mjs'
import { proposeTask, transition } from '../src/tasks.mjs'

export function clock(start = '2026-12-02T01:00:00Z') {
  let t = Date.parse(start)
  const now = () => new Date(t)
  now.advance = (ms) => { t += ms }
  now.set = (iso) => { t = Date.parse(iso) }
  return now
}

export function makeCtx({ executors, budget, policy, schedule, fetchImpl, now = clock(), dataDir } = {}) {
  const base = loadConfig()
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), 'growth-test-'))
  const ctx = createContext({
    dataDir: dir, now, fetchImpl,
    configOverrides: {
      policy: { ...base.policy, ...(policy ?? {}) },
      budget: { ...base.budget, auth: 'api', confirmed_by_owner: false, limits: { ai: { per_run: 0, per_day: 0, per_month: 0 }, media: { per_run: 0, per_day: 0, per_month: 0 }, other: { per_run: 0, per_day: 0, per_month: 0 } }, ...(budget ?? {}) },
      schedule: { ...base.schedule, ...(schedule ?? {}) },
    },
    executors: executors ?? { analysis: fixtureExecutor(), content_upgrade: fixtureExecutor() },
  })
  ctx.killPollMs = 20
  return ctx
}

let n = 0
export function readyTask(ctx, over = {}) {
  const { task } = proposeTask(ctx, {
    dedupe_key: `k${++n}`, title: 't', goal: 'g', task_type: 'analysis', agent: 'growth-analyst',
    acceptance: ['a'], permission_level: 'L1', ...over,
  })
  return transition(ctx, task.id, 'ready', { actor: 'test' })
}
