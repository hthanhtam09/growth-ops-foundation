// Permission boundary. Every action an agent or job takes is checked here
// before it runs; the decision is returned, never thrown past the caller
// silently, and the caller logs it.

import { GrowthError } from './util.mjs'

const LEVELS = ['L0', 'L1', 'L2', 'L3']
const rank = (l) => LEVELS.indexOf(l)

/** Minimal glob: ** = any depth, * = one segment part. */
export function globToRegExp(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++ }
    else if (c === '*') re += '[^/]*'
    else if ('.+?^${}()|[]\\'.includes(c)) re += `\\${c}`
    else re += c
  }
  return new RegExp(`^${re}$`)
}
export const matchesAny = (path, globs) => globs.some((g) => globToRegExp(g).test(path))

function normalizePath(p) {
  const clean = p.replace(/\\/g, '/').replace(/^\.\//, '')
  if (clean.startsWith('/') || clean.split('/').includes('..')) {
    throw new GrowthError('permission', `path must be repo-relative without "..": ${p}`)
  }
  return clean
}

/**
 * decide(policy, { agent, action, task, path, approval })
 * → { allowed, level, reason, needsApproval }
 * `approvalValid` must come from approvals.isApprovalValid — never from the agent.
 */
export function decide(policy, req) {
  const def = policy.actions[req.action]
  if (!def) return { allowed: false, reason: `unknown action "${req.action}" (deny by default)` }
  const level = def.level
  const agentCfg = req.agent ? policy.agents[req.agent] : null
  if (req.agent && !agentCfg) return { allowed: false, level, reason: `unknown agent "${req.agent}"` }

  if (policy.read_only && level !== 'L0') return { allowed: false, level, reason: 'read-only mode: only L0 actions' }
  if (policy.read_only && def.write) return { allowed: false, level, reason: 'read-only mode: no writes' }

  if (req.task && rank(level) > rank(req.task.permission_level)) {
    return { allowed: false, level, reason: `task is limited to ${req.task.permission_level}` }
  }
  if (req.task) {
    const allowedActions = JSON.parse(req.task.allowed_actions_json || '[]')
    if (allowedActions.length && !allowedActions.includes(req.action)) {
      return { allowed: false, level, reason: `action not in task's allowed_actions` }
    }
  }

  if (level === 'L3') {
    if (req.viaScheduler) return { allowed: false, level, reason: 'L3 never runs from the scheduler/auto path' }
    if (!req.approvalValid) return { allowed: false, level, needsApproval: true, reason: 'L3 needs a specific owner approval' }
    return { allowed: true, level, reason: 'L3 with valid owner approval' }
  }

  if (agentCfg && rank(level) > rank(agentCfg.max_level) && level !== 'L2') {
    return { allowed: false, level, reason: `${req.agent} max level is ${agentCfg.max_level}` }
  }

  if (level === 'L2') {
    if (policy.mode !== 'bounded') return { allowed: false, level, reason: `L2 disabled in "${policy.mode}" mode` }
    if (!policy.l2_allow.includes(req.action)) return { allowed: false, level, reason: 'action not in owner-approved l2_allow' }
    if (!req.qaPassed) return { allowed: false, level, reason: 'L2 requires an independent QA pass' }
    if (!req.approvalValid) return { allowed: false, level, needsApproval: true, reason: 'L2 requires a valid approval for this artifact' }
    return { allowed: true, level, reason: 'L2 within owner policy' }
  }

  if (def.write && req.path != null) {
    const path = normalizePath(req.path)
    if (matchesAny(path, policy.protected_paths)) return { allowed: false, level, reason: `protected path: ${path}` }
    if (!agentCfg || !matchesAny(path, agentCfg.write_paths)) {
      return { allowed: false, level, reason: `${req.agent ?? 'unknown agent'} does not own ${path}` }
    }
  }
  return { allowed: true, level, reason: 'within policy' }
}

/** Throws a permission error when denied; returns the decision otherwise. */
export function assertAllowed(policy, req) {
  const d = decide(policy, req)
  if (!d.allowed) throw new GrowthError(d.needsApproval ? 'needs_approval' : 'permission', d.reason, { decision: d })
  return d
}

/** Paths in a finished diff that the agent was not allowed to write. */
export function checkChangedPaths(policy, agent, paths) {
  const own = policy.agents[agent]?.write_paths ?? []
  return paths.filter((p) => matchesAny(p, policy.protected_paths) || !matchesAny(p, own))
}
