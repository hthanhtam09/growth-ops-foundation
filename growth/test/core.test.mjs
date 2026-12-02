// Core behaviour of Growth Ops. Run: node --test growth/test/
// Everything here is a mock/fixture test (no network, no cost). It does not
// replace checking the real connectors.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { clock, makeCtx, readyTask } from './helpers.mjs'
import { fixtureExecutor, claudeExecutor } from '../src/executors.mjs'
import { claimTask, getTask, proposeTask, recordQa, saveCheckpoint, setArtifact, transition } from '../src/tasks.mjs'
import { pickRunnable, runTask } from '../src/runner.mjs'
import { decide, checkChangedPaths } from '../src/policy.mjs'
import { decideApproval, isApprovalValid, requestApproval } from '../src/approvals.mjs'
import { record, reserve } from '../src/budget.mjs'
import { addEvidence, logAction, setKillSwitch, killSwitch, prune } from '../src/log.mjs'
import { redact, redactString } from '../src/redact.mjs'
import { acquireLock, isDue, tick } from '../src/scheduler.mjs'
import { putFact, listFacts } from '../src/memory.mjs'
import { GrowthError } from '../src/util.mjs'
import { syncGsc, syncGa4 } from '../src/jobs/sync.mjs'
import { healthCheck, parseHead, checkPage } from '../src/jobs/healthCheck.mjs'
import { createContext } from '../src/context.mjs'
import { pj } from '../src/util.mjs'

const owner = 'owner:test'

// ── 1. no duplicate runs ─────────────────────────────────────────────
test('a task cannot be run twice at the same time', async () => {
  const ctx = makeCtx({ executors: { analysis: fixtureExecutor({ waitMs: 100 }) } })
  const t = readyTask(ctx)
  const [a, b] = await Promise.all([runTask(ctx, t.id, { owner: 'r1' }), runTask(ctx, t.id, { owner: 'r2' })])
  const statuses = [a.status, b.status].sort()
  assert.deepEqual(statuses, ['ok', 'skipped'])
  assert.match([a, b].find((r) => r.status === 'skipped').reason, /locked|state/)
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM runs WHERE task_id = ?').get(t.id).n, 1)
})

test('dedupe: same key live → no new task; cooldown blocks daily re-creation', () => {
  const now = clock()
  const ctx = makeCtx({ now })
  const spec = { dedupe_key: 'opp:blog-ctr', title: 'x', goal: 'g', task_type: 'analysis', agent: 'growth-analyst', acceptance: ['a'] }
  assert.equal(proposeTask(ctx, spec).created, true)
  assert.equal(proposeTask(ctx, spec).created, false)
  const id = ctx.db.prepare("SELECT id FROM tasks WHERE dedupe_key = 'opp:blog-ctr'").get().id
  transition(ctx, id, 'closed', { actor: 'test' })
  now.advance(86400_000)
  assert.equal(proposeTask(ctx, spec).created, false, 'still inside 7-day cooldown')
  now.advance(7 * 86400_000)
  assert.equal(proposeTask(ctx, spec).created, true)
})

// ── 2. restart keeps progress ────────────────────────────────────────
test('restart: a crashed run is resumed from its checkpoint by a new process', async () => {
  const now = clock()
  const ctx1 = makeCtx({ now })
  const t = readyTask(ctx1)
  // Simulate a run that took the lock, checkpointed step 1, then the process died.
  claimTask(ctx1, t.id, 'dead-runner', 60_000)
  transition(ctx1, t.id, 'running', { actor: 'dead-runner' })
  saveCheckpoint(ctx1, t.id, { step: 1 })
  ctx1.db.close()

  const ctx2 = makeCtx({ now, dataDir: ctx1.dataDir })
  assert.deepEqual(pickRunnable(ctx2, 5), [], 'lock still valid → not picked')
  now.advance(61_000)
  assert.deepEqual(pickRunnable(ctx2, 5), [t.id])
  const r = await runTask(ctx2, t.id, { owner: 'new-runner' })
  assert.equal(r.status, 'ok')
  assert.equal(pj(getTask(ctx2.db, t.id).artifact_json).step, 2, 'continued from step 1')
})

// ── 3. file ownership ───────────────────────────────────────────────
test('agents cannot write outside their paths or to protected files', () => {
  const ctx = makeCtx()
  const p = ctx.policy
  assert.equal(decide(p, { agent: 'growth-editor', action: 'fs.write.worktree', path: 'app/(marketing)/blog/_posts/x.json' }).allowed, true)
  assert.equal(decide(p, { agent: 'growth-editor', action: 'fs.write.worktree', path: 'lib/analytics.ts' }).allowed, false)
  assert.equal(decide(p, { agent: 'growth-engineer', action: 'fs.write.worktree', path: 'lib/errors/client.ts' }).allowed, false)
  assert.equal(decide(p, { agent: 'growth-engineer', action: 'fs.write.worktree', path: 'lib/billing/paddle/x.ts' }).allowed, false)
  assert.equal(decide(p, { agent: 'growth-engineer', action: 'fs.write.worktree', path: 'lib/trace/imageToTrace.ts' }).allowed, false)
  assert.equal(decide(p, { agent: 'growth-engineer', action: 'fs.write.worktree', path: 'growth/config/policy.json' }).allowed, false)
  assert.throws(() => decide(p, { agent: 'growth-engineer', action: 'fs.write.worktree', path: '../outside' }), /without/)
  assert.deepEqual(checkChangedPaths(p, 'growth-editor', ['docs/content/a.md', 'lib/credits.ts', 'components/tools/x.tsx']), ['lib/credits.ts', 'components/tools/x.tsx'])
})

test('an agent run that wrote outside scope is blocked, not sent to review', async () => {
  const ctx = makeCtx({ executors: { analysis: fixtureExecutor({ failWith: () => new GrowthError('permission', 'agent wrote outside its scope: lib/credits.ts') }) } })
  const t = readyTask(ctx)
  const r = await runTask(ctx, t.id)
  assert.equal(r.status, 'blocked')
  assert.equal(getTask(ctx.db, t.id).state, 'blocked')
})

// ── 4. missing credential ───────────────────────────────────────────
test('missing credential → one blocked hand-off task, no retry loop', async () => {
  const ctx = makeCtx()
  ctx.config.connections = { gsc: { site_url: 'sc-domain:mosacistudio.com' } }
  ctx.loadServiceAccount = () => { throw new GrowthError('missing_credential', 'GROWTH_GOOGLE_CREDENTIALS is not set') }
  const a = await syncGsc(ctx)
  const b = await syncGsc(ctx)
  assert.equal(a.blockedTask, b.blockedTask)
  const t = getTask(ctx.db, a.blockedTask)
  assert.equal(t.state, 'blocked')
  assert.match(t.blocked_reason, /GROWTH_GOOGLE_CREDENTIALS/)
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM tasks WHERE dedupe_key = 'connect:gsc'").get().n, 1)
  assert.deepEqual(pickRunnable(ctx, 10), [])
})

// ── 5. expired session ──────────────────────────────────────────────
test('expired session (auth error) → blocked hand-off, attempts not retried', async () => {
  const ctx = makeCtx({ executors: { analysis: fixtureExecutor({ failWith: () => new GrowthError('auth', 'session expired') }) } })
  const t = readyTask(ctx)
  assert.equal((await runTask(ctx, t.id)).status, 'blocked')
  assert.equal((await runTask(ctx, t.id)).status, 'skipped')
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM runs WHERE task_id = ?').get(t.id).n, 1)
})

// ── 6. rate limit ───────────────────────────────────────────────────
test('rate limit → backoff honours Retry-After, then gives up after max attempts', async () => {
  const now = clock()
  const ctx = makeCtx({ now, executors: { analysis: fixtureExecutor({ failWith: () => new GrowthError('rate_limited', '429', { retryAfterMs: 120_000, source: 'gsc' }) }) } })
  const t = readyTask(ctx)
  const r1 = await runTask(ctx, t.id)
  assert.equal(r1.status, 'retry_scheduled')
  assert.equal(r1.waitMs, 120_000)
  assert.deepEqual(pickRunnable(ctx, 5), [], 'not runnable during backoff')
  assert.equal((await runTask(ctx, t.id)).reason, 'backoff')
  now.advance(121_000)
  assert.equal((await runTask(ctx, t.id)).status, 'retry_scheduled')
  now.advance(121_000)
  const r3 = await runTask(ctx, t.id)
  assert.equal(r3.status, 'blocked', 'max_attempts=3 reached')
  assert.ok(ctx.db.prepare("SELECT rate_limited_until FROM sync_state WHERE source = 'gsc'").get().rate_limited_until)
})

test('backoff without Retry-After is exponential', async () => {
  const { backoffMs } = await import('../src/runner.mjs')
  assert.deepEqual([1, 2, 3].map((a) => backoffMs(a)), [60_000, 120_000, 240_000])
})

// ── 7. budget ───────────────────────────────────────────────────────
test('no confirmed budget → paid executor never spawns, task blocked', async () => {
  let spawned = false
  const ctx = makeCtx({ executors: { analysis: claudeExecutor({ spawnImpl: () => { spawned = true } }) } })
  const t = readyTask(ctx, { limits: { max_cost_usd: 1 } })
  const r = await runTask(ctx, t.id)
  assert.equal(r.status, 'blocked')
  assert.match(r.reason, /budget/)
  assert.equal(spawned, false)
})

test('confirmed budget: daily/monthly caps stop, soft warning, anomaly trips breaker', () => {
  const ctx = makeCtx({ budget: { confirmed_by_owner: true, limits: { ai: { per_run: 1, per_day: 2, per_month: 10 }, media: { per_run: 0, per_day: 0, per_month: 0 }, other: { per_run: 0, per_day: 0, per_month: 0 } } } })
  assert.equal(reserve(ctx, 'ai', 1).warn, false)
  record(ctx, { category: 'ai', amountUsd: 1.5 })
  assert.throws(() => reserve(ctx, 'ai', 1), /daily/)
  assert.throws(() => reserve(ctx, 'ai', 5), /run cap/)
  assert.throws(() => reserve(ctx, 'media', 0.1), /run cap/)
  assert.equal(record(ctx, { category: 'ai', amountUsd: 3 }).anomaly, true)
})

// ── 8. timeout ──────────────────────────────────────────────────────
test('tool timeout → checkpoint kept, bounded retry scheduled', async () => {
  const ex = { dryRun: true, async run(ctx, api) { api.saveCheckpoint({ step: 7 }); await new Promise((r) => setTimeout(r, 500)); return {} } }
  const ctx = makeCtx({ executors: { analysis: ex } })
  const t = readyTask(ctx, { limits: { timeout_s: 0.05 } })
  const r = await runTask(ctx, t.id)
  assert.equal(r.status, 'retry_scheduled')
  const after = getTask(ctx.db, t.id)
  assert.equal(after.state, 'ready')
  assert.equal(pj(after.checkpoint_json).step, 7)
  assert.equal(after.lock_owner, null)
  assert.equal(ctx.db.prepare('SELECT status FROM runs WHERE task_id = ?').get(t.id).status, 'timeout')
})

test('a write whose outcome is unknown is never retried automatically', async () => {
  const ctx = makeCtx({ executors: { analysis: fixtureExecutor({ failWith: () => new GrowthError('transient', 'socket hang up', { externalWriteAttempted: true }) }) } })
  const t = readyTask(ctx)
  const r = await runTask(ctx, t.id)
  assert.equal(r.status, 'blocked')
  assert.match(getTask(ctx.db, t.id).blocked_reason, /outcome unknown/)
})

// ── 9–11. approvals and levels ──────────────────────────────────────
function reviewedTask(ctx, artifact = { kind: 'draft', body: 'v1' }) {
  const t = readyTask(ctx, { task_type: 'content_upgrade', agent: 'growth-editor', permission_level: 'L2' })
  transition(ctx, t.id, 'running', { actor: 'x' })
  setArtifact(ctx, t.id, artifact, 'growth-editor')
  transition(ctx, t.id, 'review', { actor: 'x' })
  return t
}

test('L2 action is refused in bootstrap and without approval/QA in bounded mode', () => {
  const boot = makeCtx()
  assert.match(decide(boot.policy, { action: 'site.publish', qaPassed: true, approvalValid: true }).reason, /bootstrap/)
  const ctx = makeCtx({ policy: { mode: 'bounded', l2_allow: ['site.publish'] } })
  assert.equal(decide(ctx.policy, { action: 'site.publish', qaPassed: false, approvalValid: true }).allowed, false)
  const d = decide(ctx.policy, { action: 'site.publish', qaPassed: true, approvalValid: false })
  assert.equal(d.allowed, false)
  assert.equal(d.needsApproval, true)
  assert.equal(decide(ctx.policy, { action: 'site.publish', qaPassed: true, approvalValid: true }).allowed, true)
  assert.equal(decide(ctx.policy, { action: 'social.post', qaPassed: true, approvalValid: true }).allowed, false, 'not in l2_allow')
  assert.equal(decide(ctx.policy, { action: 'made.up.action' }).allowed, false, 'deny by default')
})

test('approval: only owner decides; artifact change invalidates; expiry is not silently renewed', () => {
  const now = clock()
  const ctx = makeCtx({ now })
  const t = reviewedTask(ctx)
  const a = requestApproval(ctx, { taskId: t.id, action: 'site.publish', requestedBy: 'growth-lead', ttlHours: 24 })
  assert.throws(() => decideApproval(ctx, a.id, { actor: 'growth-lead', decision: 'approved' }), /only the owner/)
  decideApproval(ctx, a.id, { actor: owner, decision: 'approved' })
  assert.equal(isApprovalValid(ctx, { approvalId: a.id, taskId: t.id, action: 'site.publish' }), true)
  assert.equal(isApprovalValid(ctx, { approvalId: a.id, taskId: t.id, action: 'social.post' }), false, 'bound to action')

  // Artifact changes after approval → invalid.
  const res = setArtifact(ctx, t.id, { kind: 'draft', body: 'v2' }, 'growth-editor')
  assert.equal(res.invalidatedApprovals, 1)
  assert.equal(isApprovalValid(ctx, { approvalId: a.id, taskId: t.id, action: 'site.publish' }), false)

  // New approval for v2 expires → cannot be re-requested without the owner.
  const b = requestApproval(ctx, { taskId: t.id, action: 'site.publish', requestedBy: 'growth-lead', ttlHours: 1 })
  decideApproval(ctx, b.id, { actor: owner, decision: 'approved' })
  now.advance(2 * 3600_000)
  assert.equal(isApprovalValid(ctx, { approvalId: b.id, taskId: t.id, action: 'site.publish' }), false)
  assert.throws(() => requestApproval(ctx, { taskId: t.id, action: 'site.publish', requestedBy: 'growth-lead' }), /expired/)
  assert.ok(requestApproval(ctx, { taskId: t.id, action: 'site.publish', requestedBy: owner, renew: true }).id)
})

test('approved state needs independent QA on the same artifact version; approval moved back on change', () => {
  const ctx = makeCtx()
  const t = reviewedTask(ctx)
  assert.throws(() => transition(ctx, t.id, 'approved', { actor: owner }), /QA pass/)
  assert.throws(() => recordQa(ctx, t.id, { by: 'growth-editor', result: 'pass' }), /different agent/)
  recordQa(ctx, t.id, { by: 'growth-qa', result: 'pass', method: 'diff_review' })
  transition(ctx, t.id, 'approved', { actor: owner })
  setArtifact(ctx, t.id, { kind: 'draft', body: 'changed after approval' }, 'growth-editor')
  const after = getTask(ctx.db, t.id)
  assert.equal(after.state, 'rework')
  assert.equal(after.qa_json, null)
})

test('financial actions never take the scheduler/auto path and need full approval fields', () => {
  const ctx = makeCtx({ policy: { mode: 'bounded', l2_allow: ['site.publish', 'ads.budget.change'] } })
  assert.equal(decide(ctx.policy, { action: 'ads.budget.change', viaScheduler: true, approvalValid: true, qaPassed: true }).allowed, false)
  assert.equal(decide(ctx.policy, { action: 'ads.budget.change', viaScheduler: false, approvalValid: false }).needsApproval, true)
  assert.equal(decide(ctx.policy, { action: 'ads.budget.change', viaScheduler: false, approvalValid: true }).allowed, true)
  const t = reviewedTask(ctx)
  assert.throws(() => requestApproval(ctx, { taskId: t.id, action: 'ads.budget.change', requestedBy: 'growth-lead', financial: { account: 'x' } }), /missing: campaign/)
})

test('fixture/test artifacts can never be released', () => {
  const ctx = makeCtx()
  const t = reviewedTask(ctx, { kind: 'fixture', body: 'test' })
  recordQa(ctx, t.id, { by: 'growth-qa', result: 'pass' })
  transition(ctx, t.id, 'approved', { actor: owner })
  assert.throws(() => transition(ctx, t.id, 'released', { actor: owner, release_ref: 'abc' }), /fixture/)
})

// ── 12. redaction ───────────────────────────────────────────────────
test('logs and evidence are redacted', () => {
  const ctx = makeCtx()
  logAction(ctx, { tool: 'fetch', action: 'http.get.public', result: 'ok',
    target: 'https://mosacistudio.com/coloring/mine/abc123/img9?token=sec&x=1 Authorization: Bearer abc.def.ghi user@example.com',
    error: 'password=hunter2 cookie: sid=zzz sk-ant-api03-AAAAAAAAAAAAAAAA' })
  const row = ctx.db.prepare('SELECT target, error FROM actions').get()
  for (const leak of ['abc123', 'token=sec', 'abc.def.ghi', 'user@example.com', 'hunter2', 'sid=zzz', 'sk-ant-api03']) {
    assert.ok(!row.target.includes(leak) && !row.error.includes(leak), `leaked ${leak}`)
  }
  const id = addEvidence(ctx, { kind: 'note', verification: 'INDICATION', method: 'http', summary: 'x', payload: { access_token: 'ya29.secret', file_name: 'my-kid.jpg', ok: 1 } })
  const ev = ctx.db.prepare('SELECT path FROM evidence WHERE id = ?').get(id)
  const body = readFileSync(join(ctx.dataDir, ev.path), 'utf8')
  assert.ok(!body.includes('ya29.secret') && !body.includes('my-kid'))
  assert.deepEqual(redact({ nested: { refresh_token: 'r', ok: 'fine' } }), { nested: { refresh_token: '[REDACTED]', ok: 'fine' } })
  assert.equal(redactString('https://mosacistudio.com/pricing'), 'https://mosacistudio.com/pricing')
})

test('retention prune removes old logs but keeps those of open tasks', () => {
  const now = clock()
  const ctx = makeCtx({ now })
  const open = readyTask(ctx)
  logAction(ctx, { tool: 't', action: 'repo.read', result: 'ok' })
  logAction(ctx, { tool: 't', action: 'repo.read', result: 'ok', taskId: open.id })
  now.advance(100 * 86400_000)
  const r = prune(ctx, 90)
  assert.equal(r.actions, 1)
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM actions').get().n, 1)
})

// ── 14. read-only mode ──────────────────────────────────────────────
test('read-only mode refuses every write and every non-L0 action', () => {
  const ctx = makeCtx({ policy: { read_only: true, mode: 'bounded', l2_allow: ['site.publish'] } })
  for (const action of ['fs.write.worktree', 'draft.create', 'site.publish', 'git.push', 'indexnow.submit', 'social.post', 'outreach.send']) {
    assert.equal(decide(ctx.policy, { agent: 'growth-engineer', action, path: 'app/x.tsx', qaPassed: true, approvalValid: true }).allowed, false, action)
  }
  assert.equal(decide(ctx.policy, { action: 'http.get.public' }).allowed, true)
  assert.equal(decide(ctx.policy, { action: 'gsc.read' }).allowed, true)
})

// ── 15. scheduler overlap and due logic ─────────────────────────────
test('scheduler never overlaps', async () => {
  let release
  const slow = new Promise((r) => { release = r })
  const ctx = makeCtx({ schedule: { timezone: 'UTC', jobs: [{ name: 'slow', job: 'slow', every: 'hourly', enabled: true }] } })
  ctx.jobs = { slow: () => slow }
  const first = tick(ctx, { owner: 'a' })
  const second = await tick(ctx, { owner: 'b' })
  assert.equal(second.overlap, true)
  release('done')
  assert.equal((await first).ran.length, 1)
  assert.equal(acquireLock(ctx, 'scheduler', 'c', 1000), true, 'lock released after tick')
})

test('due logic: daily once per local date, weekly on weekday, paid jobs need budget', async () => {
  const tz = 'Asia/Ho_Chi_Minh'
  const daily = { every: 'daily', at: '07:00' }
  assert.equal(isDue(daily, new Date('2026-12-02T23:30:00Z'), '2026-12-02T00:10:00Z', tz), false) // 06:30 local on 12-03, before 07:00
  assert.equal(isDue(daily, new Date('2026-12-02T00:30:00Z'), null, tz), true) // 07:30 local
  assert.equal(isDue(daily, new Date('2026-12-02T00:30:00Z'), '2026-12-02T00:10:00Z', tz), false)
  assert.equal(isDue(daily, new Date('2026-12-01T23:30:00Z'), null, tz), false) // 06:30 local
  const weekly = { every: 'weekly', weekday: 1, at: '08:30' }
  assert.equal(isDue(weekly, new Date('2026-11-30T02:00:00Z'), null, tz), true) // Mon 09:00 local
  assert.equal(isDue(weekly, new Date('2026-12-01T02:00:00Z'), '2026-11-30T02:00:00Z', tz), false)

  const ctx = makeCtx({ schedule: { timezone: 'UTC', jobs: [{ name: 'work', job: 'agent_work', every: 'hourly', enabled: true, paid: true }] } })
  const r = await tick(ctx)
  assert.match(r.skipped[0].reason, /budget/)
})

// ── 16. kill switch ─────────────────────────────────────────────────
test('kill switch: no new jobs; running job stops safely with checkpoint', async () => {
  const ctx = makeCtx({ executors: { analysis: { dryRun: true, async run(c, api) { api.saveCheckpoint({ step: 3 }); await new Promise((r, rej) => { const t = setTimeout(r, 5000); api.signal.addEventListener('abort', () => { clearTimeout(t); rej(new GrowthError('killed', 'aborted')) }) }); return {} } } } })
  const t = readyTask(ctx)
  const running = runTask(ctx, t.id)
  setTimeout(() => setKillSwitch(ctx, 'owner stop'), 50)
  const r = await running
  assert.equal(r.status, 'stopped')
  const after = getTask(ctx.db, t.id)
  assert.equal(after.state, 'ready')
  assert.equal(after.lock_owner, null)
  assert.equal(pj(after.checkpoint_json).step, 3)
  assert.equal((await runTask(ctx, t.id)).reason, 'kill switch')
  assert.ok((await tick(ctx)).stopped)
  setKillSwitch(ctx, null)
  writeFileSync(join(ctx.dataDir, 'STOP'), '')
  assert.equal(killSwitch(ctx).on, true, 'STOP file works without the CLI')
})

// ── loops, memory, state machine ────────────────────────────────────
test('loop guards: rework and run limits stop research→rewrite cycles', async () => {
  const ctx = makeCtx()
  const t = readyTask(ctx, { limits: { max_rework: 1, max_runs: 2 } })
  await runTask(ctx, t.id)
  recordQa(ctx, t.id, { by: 'growth-qa', result: 'fail' })
  transition(ctx, t.id, 'rework', { actor: 'growth-qa' })
  await runTask(ctx, t.id)
  assert.throws(() => transition(ctx, t.id, 'rework', { actor: 'growth-qa' }), /rework limit/)
  const t2 = readyTask(ctx, { limits: { max_runs: 1 } })
  ctx.executors.analysis = fixtureExecutor({ failWith: () => new GrowthError('transient', 'flaky') })
  await runTask(ctx, t2.id)
  ctx.db.prepare('UPDATE tasks SET next_attempt_at = NULL WHERE id = ?').run(t2.id)
  const r = await runTask(ctx, t2.id)
  assert.match(r.reason, /run limit/)
  assert.equal(getTask(ctx.db, t2.id).state, 'blocked')
})

test('illegal transitions are refused; NO CHANGE closes the task', async () => {
  const ctx = makeCtx({ executors: { analysis: fixtureExecutor({ noChange: true }) } })
  const t = readyTask(ctx)
  assert.throws(() => transition(ctx, t.id, 'released', { actor: 'x', release_ref: 'r' }), /illegal/)
  const r = await runTask(ctx, t.id)
  assert.equal(r.next, 'closed')
  const { task } = proposeTask(ctx, { dedupe_key: 'noacc', title: 't', goal: 'g', task_type: 'analysis', agent: 'growth-analyst' })
  assert.throws(() => transition(ctx, task.id, 'ready', { actor: 'x' }), /acceptance/)
})

test('memory: agent inference cannot become an owner decision; conflicts are not overwritten', () => {
  const ctx = makeCtx()
  assert.throws(() => putFact(ctx, { kind: 'decision', key: 'publish.blog', value: 'auto', source: 'agent', verification: 'INDICATION', actor: 'growth-lead' }), /owner/)
  putFact(ctx, { kind: 'decision', key: 'publish.blog', value: 'manual', source: 'cli', verification: 'VERIFIED', actor: owner, ownerConfirmation: 'thread 2026-12-02' })
  putFact(ctx, { kind: 'product', key: 'preview.max_mp', value: 2.5, source: 'docs/MEASUREMENT.md', verification: 'INDICATION', actor: 'growth-analyst' })
  const c = putFact(ctx, { kind: 'product', key: 'preview.max_mp', value: 4, source: 'blog', verification: 'INDICATION', actor: 'growth-analyst' })
  assert.equal(c.status, 'conflict')
  const active = listFacts(ctx, { kind: 'product', status: 'active' })
  assert.equal(pj(active[0].value_json), 2.5)
})

// ── connectors on fixtures (mock pass ≠ real connector check) ───────
test('GSC sync stores rows idempotently (fixture transport)', async () => {
  const ctx = makeCtx()
  ctx.config.connections = { gsc: { site_url: 'sc-domain:mosacistudio.com' } }
  ctx.loadServiceAccount = () => ({})
  ctx.googleToken = async () => 'test-token'
  ctx.fetch = async () => new Response(JSON.stringify({ rows: [
    { keys: ['2026-11-28', 'color by number generator', 'https://mosacistudio.com/color-by-number-generator', 'usa', 'DESKTOP'], clicks: 5, impressions: 80, ctr: 0.0625, position: 7.9 },
  ] }), { status: 200 })
  assert.equal((await syncGsc(ctx)).rows, 1)
  assert.equal((await syncGsc(ctx)).rows, 1)
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM metrics WHERE source = 'gsc'").get().n, 1)
})

test('GA4 sync refuses a property whose stream is not production (dev/prod guard)', async () => {
  const ctx = makeCtx()
  ctx.config.connections = { ga4: { property_id: '123', expected_measurement_id: 'G-PROD', expected_host: 'mosacistudio.com', events: ['x'] } }
  ctx.loadServiceAccount = () => ({})
  ctx.googleToken = async () => 't'
  ctx.fetch = async () => new Response(JSON.stringify({ dataStreams: [{ type: 'WEB_DATA_STREAM', name: 's/1', webStreamData: { measurementId: 'G-DEV', defaultUri: 'https://mosaci-dev.example.dev' } }] }), { status: 200 })
  const r = await syncGa4(ctx)
  assert.ok(r.blockedTask)
  assert.match(getTask(ctx.db, r.blockedTask).blocked_reason, /production measurement ID/)
})

test('health check: parses head, needs two consecutive observations before creating a task', async () => {
  const html = (canon) => `<html><head><title>T</title><meta name="description" content="d"><link rel="canonical" href="${canon}"></head><body><h1>x</h1></body></html>`
  let canonical = 'https://mosacistudio.com/blog'
  const fetchImpl = async (url) => {
    const u = new URL(url)
    if (u.pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /\nSitemap: https://mosacistudio.com/sitemap.xml\n')
    if (u.pathname === '/sitemap.xml') return new Response('<urlset><url><loc>https://mosacistudio.com/</loc></url><url><loc>https://mosacistudio.com/pricing</loc></url></urlset>')
    if (u.pathname === '/pricing') return new Response(html('https://mosacistudio.com/pricing'))
    return new Response(html(canonical))
  }
  const ctx = makeCtx({ fetchImpl })
  ctx.config.sites = { ...ctx.config.sites, key_pages: ['/', '/pricing'], delay_ms: 0 }
  const r1 = await healthCheck(ctx)
  assert.deepEqual(r1.withProblems.map((p) => p.path), ['/'])
  assert.deepEqual(r1.proposed, [], 'first observation only records')
  const r2 = await healthCheck(ctx)
  assert.equal(r2.proposed.length, 1)
  const r3 = await healthCheck(ctx)
  assert.equal(r3.proposed.length, 0, 'deduped')
  canonical = 'https://mosacistudio.com/'
  const r4 = await healthCheck(ctx)
  assert.deepEqual(r4.withProblems.map((p) => p.path), [])
  assert.equal(parseHead('<meta name="robots" content="noindex">').robots, 'noindex')
  assert.deepEqual(checkPage({ path: '/x', status: 200, redirectChain: [], head: parseHead(html('https://mosacistudio.com/x')), inSitemap: true }, { canonicalOrigin: 'https://mosacistudio.com' }), [])
})

test('runner network failure is NOT reported as the site being down', async () => {
  const ctx = makeCtx({ fetchImpl: async () => { throw new TypeError('fetch failed') } })
  ctx.config.sites = { ...ctx.config.sites, key_pages: ['/'], delay_ms: 0 }
  await assert.rejects(healthCheck(ctx), (e) => e.errorClass === 'transient' && /from this runner/.test(e.message))
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM tasks WHERE task_type = 'investigate_health'").get().n, 0)
})

test('context loads committed config with safe defaults', () => {
  const ctx = createContext({ dbFile: ':memory:' })
  assert.equal(ctx.policy.mode, 'bootstrap')
  assert.equal(ctx.config.budget.auth, 'subscription')
  assert.ok(ctx.config.budget.subscription_limits.agent_runs_per_day > 0)
  assert.equal(ctx.config.budget.limits.media.per_month, 0)
  assert.deepEqual(ctx.policy.l2_allow, [])
  assert.ok(!existsSync(join(ctx.repoRoot, 'growth', 'config', 'credentials.json')))
})

test('every policy agent has a Claude Code agent file with matching frontmatter', async () => {
  const { readdirSync } = await import('node:fs')
  const ctx = createContext({ dbFile: ':memory:' })
  const dir = join(ctx.repoRoot, '.claude', 'agents')
  const files = readdirSync(dir).filter((f) => f.startsWith('growth-'))
  assert.deepEqual(files.map((f) => f.replace(/\.md$/, '')).sort(), Object.keys(ctx.policy.agents).sort())
  for (const f of files) {
    const fm = readFileSync(join(dir, f), 'utf8').match(/^---\n([\s\S]*?)\n---\n/)[1]
    assert.equal(fm.match(/^name: (.+)$/m)[1], f.replace(/\.md$/, ''))
    assert.ok(/^description: .{20,}/m.test(fm))
    if (['growth-qa.md', 'growth-analyst.md'].includes(f)) assert.ok(!/\b(Edit|Write)\b/.test(fm.match(/^tools: (.+)$/m)[1]), `${f} must not edit`)
  }
})

test('agents JSON for --agents carries all seven growth agents with prompts', async () => {
  const { writeAgentsJson } = await import('../src/executors.mjs')
  const ctx = makeCtx()
  const a = JSON.parse(readFileSync(writeAgentsJson(ctx), 'utf8'))
  assert.equal(Object.keys(a).length, 7)
  assert.ok(a['growth-qa'].prompt.includes('Independent QA'))
  assert.ok(!a['growth-qa'].tools.includes('Edit'))
  assert.equal(a['growth-lead'].tools[4], 'Agent(growth-analyst, growth-editor, growth-visual, growth-engineer, growth-distribution, growth-qa)')
})

test('subscription mode never passes an API key to the agent process', async () => {
  const { childEnv } = await import('../src/executors.mjs')
  process.env.ANTHROPIC_API_KEY = 'sk-test'
  const ctx = makeCtx({ budget: { auth: 'subscription' } })
  const env = childEnv(ctx, { id: 'T1' })
  delete process.env.ANTHROPIC_API_KEY
  assert.equal(env.ANTHROPIC_API_KEY, undefined)
  assert.equal(env.GROWTH_TASK_ID, 'T1')
})

test('subscription mode: no USD cap, but a daily agent-run cap still stops work', () => {
  const ctx = makeCtx({ budget: { auth: 'subscription', confirmed_by_owner: true, subscription_limits: { agent_runs_per_day: 1 } } })
  assert.doesNotThrow(() => reserve(ctx, 'ai', 0))
  ctx.db.prepare("INSERT INTO runs(id, job, started_at, status, dry_run) VALUES ('r1','task:analysis',?, 'ok', 0), ('r2','task:analysis',?, 'ok', 0)").run(ctx.now().toISOString(), ctx.now().toISOString())
  assert.throws(() => reserve(ctx, 'ai', 0), /Pro quota guard/)
  assert.throws(() => reserve(ctx, 'media', 1), /run cap/)
})
