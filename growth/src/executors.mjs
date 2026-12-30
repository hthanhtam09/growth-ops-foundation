// Executors turn a task into an artifact. Two kinds:
//  - fixture: deterministic, no network, no cost. Used for dry runs and tests.
//  - claude: runs Claude Code headless as the task's agent, in a git worktree
//    for code/content tasks. Paid → needs an owner-confirmed budget; the
//    worst-case cost is reserved first and enforced by --max-budget-usd.

import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { record, reserve } from './budget.mjs'
import { addEvidence } from './log.mjs'
import { assertAllowed, checkChangedPaths } from './policy.mjs'
import { GrowthError, pj, sha256 } from './util.mjs'

export function fixtureExecutor(script = {}) {
  return {
    dryRun: true,
    async run(ctx, api) {
      const step = api.checkpoint?.step ?? 0
      api.logAction({ tool: 'fixture', action: 'repo.read', target: `task ${api.task.id} step ${step}`, result: 'ok' })
      if (script.failWith) throw script.failWith(api)
      if (script.waitMs) await new Promise((r, rej) => { const t = setTimeout(r, script.waitMs); api.signal.addEventListener('abort', () => { clearTimeout(t); rej(new GrowthError('killed', 'aborted')) }) })
      api.saveCheckpoint({ step: step + 1 })
      if (script.noChange) return { next: 'closed', summary: 'NO CHANGE: nothing worth changing', artifact: { result: 'NO CHANGE' } }
      return { artifact: { kind: 'fixture', task: api.task.id, step: step + 1, body: script.body ?? 'draft' }, summary: 'fixture draft ready for QA' }
    },
  }
}

function buildPrompt(task) {
  return [
    `Growth Ops task ${task.id} (${task.task_type}).`,
    `Goal: ${task.goal}`,
    `Scope: ${task.scope_json}`,
    `Evidence: ${task.evidence_json}`,
    `Acceptance criteria: ${task.acceptance_json}`,
    `Permission level: ${task.permission_level}. Allowed actions: ${task.allowed_actions_json}.`,
    'Follow growth/instructions/GROWTH.md and your agent rules. Work only inside the current worktree.',
    'Do not commit, push, deploy or publish. End with a JSON block {"summary","files_changed","verification","no_change"}.',
  ].join('\n')
}

export function claudeExecutor({ bin = 'claude', model, spawnImpl = spawn } = {}) {
  return {
    dryRun: false,
    async run(ctx, api) {
      const t = api.task
      const limits = pj(t.limits_json, {})
      const cap = limits.max_cost_usd
      assertAllowed(ctx.policy, { agent: t.agent, action: 'ai.call', task: t })
      reserve(ctx, 'ai', cap) // throws budget error when no confirmed budget / over limit
      // L0 (analysis) runs in the growth repo, where growth.db lives; L1 work runs in a worktree of the app repo.
      let cwd = ctx.repoRoot
      if (t.permission_level === 'L1') {
        if (!ctx.targetRepo) throw new GrowthError('missing_credential', 'GROWTH_TARGET_REPO (path to the Mosaci app checkout) is not set')
        cwd = ensureWorktree(ctx, t)
      }
      const agentsFile = writeAgentsJson(ctx)
      const args = ['-p', '--agents', agentsFile, '--agent', t.agent, '--output-format', 'json', ...(ctx.config.budget.auth === 'subscription' ? [] : ['--max-budget-usd', String(cap)]),
        '--permission-mode', 'dontAsk', '--no-session-persistence', '--allowedTools', ...allowedToolsFor(t)]
      if (model) args.push('--model', model)
      // Read access to the app repo (docs/MEASUREMENT.md, code) for analysis and QA.
      if (ctx.targetRepo && cwd === ctx.repoRoot) args.push('--add-dir', ctx.targetRepo)
      api.logAction({ tool: 'claude', action: 'ai.call', target: `agent ${t.agent}`, result: 'started' })
      const out = await new Promise((resolve, reject) => {
        const child = spawnImpl(bin, args, { cwd, env: childEnv(ctx, t), stdio: ['pipe', 'pipe', 'pipe'] })
        let stdout = ''
        child.stdout.on('data', (d) => { stdout += d })
        child.on('error', (e) => reject(new GrowthError('missing_credential', `claude CLI not runnable: ${e.message}`)))
        child.on('close', (code) => code === 0 ? resolve(stdout) : reject(new GrowthError('transient', `claude exited ${code}`)))
        api.signal.addEventListener('abort', () => child.kill('SIGTERM'), { once: true })
        child.stdin.end(buildPrompt(t))
      })
      let parsed
      try { parsed = JSON.parse(out) } catch { throw new GrowthError('transient', 'claude output was not JSON') }
      const cost = Number(parsed.total_cost_usd ?? 0)
      if (ctx.config.budget.auth !== 'subscription') record(ctx, { category: 'ai', amountUsd: cost, runId: api.runId, taskId: t.id, note: `agent ${t.agent}` })
      if (parsed.is_error) throw new GrowthError('transient', `agent error: ${String(parsed.result).slice(0, 200)}`, { costUsd: cost })
      const tail = String(parsed.result ?? '').match(/\{[\s\S]*"summary"[\s\S]*\}\s*$/)?.[0]
      const report = pj(tail, { summary: String(parsed.result ?? '').slice(0, 500) })
      // Keep the agent's full output as evidence; the artifact holds the structured part.
      const reportEvidence = addEvidence(ctx, { taskId: t.id, runId: api.runId, kind: 'note', verification: 'NOT_VERIFIED', method: 'agent_report',
        summary: `full report from ${t.agent} (not yet QA'd)`, payload: String(parsed.result ?? '') })
      if (Array.isArray(parsed.permission_denials) && parsed.permission_denials.length) {
        api.logAction({ tool: 'claude', action: 'permission.denied', target: `agent ${t.agent}`,
          result: JSON.stringify(parsed.permission_denials.map((d) => ({ tool: d.tool_name, input: d.tool_input })) ).slice(0, 2000) })
      }
      let diffStat = ''
      let diffSha = null
      if (cwd !== ctx.repoRoot) {
        execFileSync('git', ['-C', cwd, 'add', '-N', '.'], { stdio: 'pipe' }) // intent-to-add so new files show in the diff (worktree index only)
        const changed = execFileSync('git', ['-C', cwd, 'diff', '--name-only'], { encoding: 'utf8' }).split('\n').filter(Boolean)
        const bad = checkChangedPaths(ctx.policy, t.agent, changed)
        if (bad.length) throw new GrowthError('permission', `agent wrote outside its scope: ${bad.join(', ')}`, { costUsd: cost })
        diffStat = execFileSync('git', ['-C', cwd, 'diff', '--stat'], { encoding: 'utf8' })
        diffSha = sha256(execFileSync('git', ['-C', cwd, 'diff'], { encoding: 'utf8' }))
      }
      return {
        artifact: { report, report_evidence: reportEvidence, worktree: cwd !== ctx.repoRoot ? cwd : null, diffStat, diff_sha256: diffSha },
        next: report.no_change ? 'closed' : 'review',
        summary: report.no_change ? 'NO CHANGE' : report.summary,
        costUsd: cost, tokensIn: parsed.usage?.input_tokens, tokensOut: parsed.usage?.output_tokens,
      }
    },
  }
}

/** One worktree + branch per task, so agents never write the owner's checkout or each other's files. */
export function ensureWorktree(ctx, task) {
  const dir = join(ctx.dataDir, 'worktrees', task.id)
  if (existsSync(dir)) return dir
  mkdirSync(join(ctx.dataDir, 'worktrees'), { recursive: true })
  execFileSync('git', ['-C', ctx.targetRepo, 'worktree', 'add', '-b', `growth/${task.id}`, dir, 'HEAD'], { stdio: 'pipe' })
  return dir
}

/**
 * The app repo does not carry the growth agents, so they are passed to
 * Claude Code with --agents (a JSON file built from .claude/agents/growth-*.md)
 * instead of being copied into the app's worktree.
 */
export function writeAgentsJson(ctx) {
  const dir = join(ctx.repoRoot, '.claude', 'agents')
  const out = {}
  for (const f of readdirSync(dir).filter((x) => /^growth-.*\.md$/.test(x))) {
    const [, fm, body] = readFileSync(join(dir, f), 'utf8').match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)
    const get = (k) => fm.match(new RegExp(`^${k}: (.+)$`, 'm'))?.[1]
    out[get('name')] = { description: get('description'), prompt: body.trim(), tools: get('tools')?.split(/,\s*(?![^(]*\))/), model: get('model') }
  }
  mkdirSync(ctx.dataDir, { recursive: true })
  const file = join(ctx.dataDir, 'agents.json')
  writeFileSync(file, JSON.stringify(out, null, 2))
  return file
}

/** Subscription mode drops API-key variables so Claude Code uses the owner's claude.ai login. */
export function childEnv(ctx, t) {
  const env = { ...process.env, GROWTH_TASK_ID: t.id, GROWTH_AGENT: '1' }
  if (ctx.config.budget.auth === 'subscription') {
    delete env.ANTHROPIC_API_KEY
    delete env.ANTHROPIC_AUTH_TOKEN
  }
  return env
}

/** Pre-approved tools for headless runs (dontAsk denies everything else). L0 = read and query only. */
export function allowedToolsFor(t) {
  const read = ['Read', 'Grep', 'Glob', 'Bash(node --no-warnings growth/cli.mjs status*)', 'Bash(node --no-warnings growth/cli.mjs tasks*)', 'Bash(node --no-warnings growth/cli.mjs facts*)', 'Bash(sqlite3 -readonly *)']
  if (t.permission_level !== 'L1') return read
  return [...read, 'Edit', 'Write', 'Bash(pnpm typecheck*)', 'Bash(pnpm lint*)', 'Bash(pnpm vitest *)', 'Bash(git diff*)', 'Bash(git status*)']
}
