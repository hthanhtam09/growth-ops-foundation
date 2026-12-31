#!/usr/bin/env node
// Growth Ops CLI. `node growth/cli.mjs help` (or `pnpm growth help`).
// Owner-only commands (approve, reject, decide, resume, start, resolve) need an
// interactive terminal and refuse to run inside an agent process.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createContext } from './src/context.mjs'
import { listTasks, getTask, proposeTask, transition, recordQa } from './src/tasks.mjs'
import { decideApproval, listApprovals, requestApproval } from './src/approvals.mjs'
import { costReport } from './src/budget.mjs'
import { killSwitch, prune, setKillSwitch } from './src/log.mjs'
import { listFacts, putFact, resolveConflict, upsertContent } from './src/memory.mjs'
import { tick } from './src/scheduler.mjs'
import { syncGsc, syncGa4 } from './src/jobs/sync.mjs'
import { buildOwnerReport } from './src/jobs/ownerReport.mjs'
import { runTask } from './src/runner.mjs'
import { buildDigest, writeDigest } from './src/jobs/digest.mjs'
import { pj } from './src/util.mjs'

const [cmd = 'help', ...rest] = process.argv.slice(2)
const flags = Object.fromEntries(rest.filter((a) => a.startsWith('--')).map((a) => { const [k, ...v] = a.slice(2).split('='); return [k, v.length ? v.join('=') : true] }))
const args = rest.filter((a) => !a.startsWith('--'))

function ownerOnly() {
  if (process.env.GROWTH_AGENT || process.env.GROWTH_TASK_ID) fail('owner-only command refused inside an agent run')
  if (!process.stdin.isTTY && !flags['i-am-owner']) fail('owner-only command needs an interactive terminal')
}
function fail(msg) { console.error(`✗ ${msg}`); process.exit(2) }
const show = (v) => console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2))

const ctx = createContext({ dryRun: !!flags['dry-run'] })
const OWNER = 'owner:cli'

const commands = {
  help: () => show(`Growth Ops — lệnh chính
  status                         tổng quan: kill switch, task theo trạng thái, approval chờ, chi phí
  tick [--dry-run] [--only=JOB]  chạy một vòng scheduler (job đến hạn). --dry-run: agent dùng fixture, không tốn phí
  tasks [--state=S]              danh sách task
  task ID                        chi tiết task + lịch sử trạng thái + evidence
  propose FILE.json              tạo task (có dedupe)
  run-task ID [--dry-run]        chạy một task ngay (vẫn qua lock/budget/policy)
  qa ID --by=growth-qa --result=pass|fail [--findings=...]
  move ID STATE [--reason=..] [--release=REF]
  approvals [--status=pending]   approval đang chờ
  request-approval ID ACTION [--scope=..] [--renew]
  approve ID [--note=..]         (owner) duyệt
  reject ID [--note=..]          (owner) từ chối
  resume ID                      (owner) đưa task blocked về ready
  stop [--reason=..]             BẬT kill switch: không job mới, job đang chạy dừng an toàn
  start                          (owner) TẮT kill switch
  cost                           chi phí theo hạng mục / ngày / tháng
  digest [--print]               viết digest vào growth/.data/reports/
  facts [--kind=..] [--status=..]
  decide KEY --value=.. --ref=.. (owner) ghi quyết định owner (có nguồn xác nhận)
  resolve FACT_ID --keep=new|old (owner) xử lý dữ liệu mâu thuẫn
  import-content FILE.csv        nạp content inventory từ CSV (url,intent,topic,...)
  report ID                      báo cáo đầy đủ mới nhất của agent cho task
  prune [--days=90]              dọn log/evidence cũ theo retention
  owner-report [--period=daily|weekly|monthly]  in báo cáo owner
  backfill-ga4 [--days=30]       kéo lại GA4 (sự kiện + phễu theo kênh)
  backfill-gsc [--days=30]       kéo lại GSC (cả query-level và page-level) cho N ngày`),

  status: () => {
    const byState = Object.fromEntries(ctx.db.prepare('SELECT state, COUNT(*) n FROM tasks GROUP BY state').all().map((r) => [r.state, r.n]))
    show({ kill_switch: killSwitch(ctx), mode: ctx.policy.mode, read_only: ctx.policy.read_only, tasks: byState,
      pending_approvals: listApprovals(ctx, 'pending').length, budget_confirmed: ctx.config.budget.confirmed_by_owner,
      sync: ctx.db.prepare('SELECT source, last_success_at, last_error FROM sync_state').all() })
  },
  tick: async () => show(await tick(ctx, { only: flags.only ?? null })),
  tasks: () => show(listTasks(ctx.db, { state: flags.state }).map((t) => ({ id: t.id, state: t.state, p: t.priority, agent: t.agent, title: t.title, blocked: t.blocked_reason ?? undefined }))),
  task: () => {
    const t = getTask(ctx.db, args[0])
    show({ ...t, events: ctx.db.prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY id').all(t.id),
      evidence: ctx.db.prepare('SELECT id, kind, verification, method, summary, path FROM evidence WHERE task_id = ?').all(t.id),
      approvals: ctx.db.prepare('SELECT id, action, status, expires_at FROM approvals WHERE task_id = ?').all(t.id) })
  },
  propose: () => show(proposeTask(ctx, { created_by: 'owner:cli', ...JSON.parse(readFileSync(args[0], 'utf8')) })),
  'run-task': async () => show(await runTask(ctx, args[0], { viaScheduler: false })),
  qa: () => show(recordQa(ctx, args[0], { by: flags.by, result: flags.result, findings: flags.findings ? [flags.findings] : [], method: flags.method ?? 'manual' })),
  move: () => {
    if (['approved', 'released', 'closed'].includes(args[1])) ownerOnly()
    show(transition(ctx, args[0], args[1], { actor: OWNER, reason: flags.reason, release_ref: flags.release }))
  },
  approvals: () => show(listApprovals(ctx, flags.status === 'all' ? null : (flags.status ?? 'pending'))),
  'request-approval': () => {
    if (flags.renew) ownerOnly()
    show(requestApproval(ctx, { taskId: args[0], action: args[1], scope: flags.scope ? { text: flags.scope } : {}, requestedBy: 'owner:cli', renew: !!flags.renew, financial: flags.financial ? JSON.parse(readFileSync(flags.financial, 'utf8')) : null }))
  },
  approve: () => { ownerOnly(); show(decideApproval(ctx, args[0], { actor: OWNER, decision: 'approved', note: flags.note })) },
  reject: () => { ownerOnly(); show(decideApproval(ctx, args[0], { actor: OWNER, decision: 'rejected', note: flags.note })) },
  resume: () => { ownerOnly(); show(transition(ctx, args[0], 'ready', { actor: OWNER, reason: flags.reason ?? 'owner resumed' })) },
  stop: () => { setKillSwitch(ctx, typeof flags.reason === 'string' ? flags.reason : 'stopped by owner'); show(killSwitch(ctx)) },
  start: () => { ownerOnly(); setKillSwitch(ctx, null); show(killSwitch(ctx)) },
  cost: () => show(costReport(ctx)),
  digest: () => { const r = writeDigest(ctx); if (flags.print) show(buildDigest(ctx)); else show(r) },
  facts: () => show(listFacts(ctx, { kind: flags.kind, status: flags.status }).map((f) => ({ ...f, value: pj(f.value_json) }))),
  decide: () => { ownerOnly(); show(putFact(ctx, { kind: 'decision', key: args[0], value: flags.value, scope: flags.scope, source: 'owner via CLI', verification: 'VERIFIED', actor: OWNER, ownerConfirmation: flags.ref })) },
  resolve: () => { ownerOnly(); resolveConflict(ctx, args[0], { keep: flags.keep, actor: OWNER }); show('ok') },
  'import-content': () => {
    const [head, ...lines] = readFileSync(args[0], 'utf8').trim().split(/\r?\n/)
    const cols = head.split(',')
    let n = 0
    for (const line of lines) {
      const cells = line.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((c) => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'))
      const row = Object.fromEntries(cols.map((c, i) => [c, cells[i]]))
      if (!row.url) continue
      upsertContent(ctx, {
        url: row.url, intent: row.intent, topic: row.topic ?? row.topic_cluster, changed_at: row.changed_at ?? row.modified,
        publish_state: row.publish_state ?? (row.live_http ? `http ${row.live_http} at inventory date` : 'unknown'),
        related: row.cta_tools ? row.cta_tools.split(/\s+/) : [], source: args[0],
      })
      n++
    }
    show({ imported: n })
  },
  report: () => {
    const e = ctx.db.prepare("SELECT path FROM evidence WHERE task_id = ? AND method = 'agent_report' ORDER BY created_at DESC LIMIT 1").get(args[0])
    if (!e) fail('no agent report stored for this task')
    show(readFileSync(join(ctx.dataDir, e.path), 'utf8'))
  },
  'owner-report': () => console.log(buildOwnerReport(ctx, flags.period ?? 'daily')),
  'backfill-ga4': async () => show(await syncGa4(ctx, { days: Math.min(400, Number(flags.days ?? 30)) })),
  'backfill-gsc': async () => show(await syncGsc(ctx, { days: Math.min(480, Number(flags.days ?? 30)) })),
  prune: () => show(prune(ctx, Number(flags.days ?? ctx.config.schedule.retention_days))),
}

const fn = commands[cmd]
if (!fn) fail(`unknown command ${cmd} (try: help)`)
try {
  await fn()
} catch (err) {
  fail(`${err.errorClass ? `[${err.errorClass}] ` : ''}${err.message}`)
} finally {
  mkdirSync(ctx.dataDir, { recursive: true })
  writeFileSync(join(ctx.dataDir, '.last-cli'), `${new Date().toISOString()} ${cmd}\n`)
}
