import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDb } from './db.mjs'
import { claudeExecutor, fixtureExecutor } from './executors.mjs'
import { healthCheck } from './jobs/healthCheck.mjs'
import { syncBing, syncGa4, syncGsc } from './jobs/sync.mjs'
import { writeDigest } from './jobs/digest.mjs'
import { writeOwnerReport } from './jobs/ownerReport.mjs'
import { prune } from './log.mjs'
import { pickRunnable, runTask } from './runner.mjs'

export const GROWTH_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const REPO_ROOT = resolve(GROWTH_DIR, '..')

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))

export function loadConfig(configDir = join(GROWTH_DIR, 'config')) {
  return {
    policy: readJson(join(configDir, 'policy.json')),
    budget: readJson(join(configDir, 'budget.json')),
    schedule: readJson(join(configDir, 'schedule.json')),
    sites: readJson(join(configDir, 'sites.json')),
    connections: readJson(join(configDir, 'connections.json')),
  }
}

// Task types an agent can work on. Everything else (owner_handoff…) has no executor on purpose.
export const AGENT_TASK_TYPES = ['investigate_health', 'content_upgrade', 'content_new', 'demo_asset', 'conversion_fix', 'tracking_fix', 'distribution_draft', 'analysis']

export const JOBS = {
  health_check: (ctx, o) => healthCheck(ctx, o),
  sync_gsc: (ctx, o) => syncGsc(ctx, o),
  sync_ga4: (ctx, o) => syncGa4(ctx, o),
  sync_bing: (ctx, o) => syncBing(ctx, o),
  digest: (ctx) => writeDigest(ctx),
  owner_report: (ctx, o) => writeOwnerReport(ctx, o),
  prune: (ctx) => prune(ctx, ctx.config.schedule.retention_days),
  agent_work: async (ctx) => {
    const live = ctx.db.prepare("SELECT COUNT(*) n FROM tasks WHERE lock_owner IS NOT NULL AND lock_expires_at > ?").get(ctx.now().toISOString()).n
    const slots = Math.max(0, Math.min(ctx.config.schedule.max_tasks_per_tick, ctx.config.budget.max_concurrency - live))
    const out = []
    for (const id of pickRunnable(ctx, slots)) out.push({ id, ...(await runTask(ctx, id)) })
    return out
  },
}

/**
 * Builds the shared context. `dryRun` swaps every agent executor for the
 * fixture executor (no network, no cost) — the default for `growth tick` until
 * the owner confirms a budget.
 */
export function createContext({ dataDir = process.env.GROWTH_DATA_DIR ?? join(GROWTH_DIR, '.data'), dbFile, now = () => new Date(), fetchImpl, configOverrides = {}, dryRun = false, executors } = {}) {
  const base = loadConfig()
  const config = { ...base, ...configOverrides }
  const db = openDb(dbFile ?? join(dataDir, 'growth.db'))
  const exec = executors ?? Object.fromEntries(AGENT_TASK_TYPES.map((t) => [t, dryRun ? fixtureExecutor() : claudeExecutor()]))
  return { db, config, policy: config.policy, now, fetch: fetchImpl, dataDir, repoRoot: REPO_ROOT, targetRepo: process.env.GROWTH_TARGET_REPO ?? null, executors: exec, jobs: JOBS, killPollMs: 1000, dryRun }
}
