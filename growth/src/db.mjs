// Persistent storage for Growth Ops: one SQLite file (node:sqlite, built into
// Node >= 22.13, no dependency). Every table the system needs lives here so a
// restart, a new chat or another machine sees the same state.
//
// The file lives in growth/.data/ (gitignored). It holds no credentials and no
// raw customer data: only task state, redacted action logs, aggregated metrics
// and facts with their sources.

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

let DatabaseSync
try {
  ;({ DatabaseSync } = await import('node:sqlite'))
} catch {
  throw new Error(
    `Growth Ops needs node:sqlite (Node >= 22.13; Node 24 recommended). Current: ${process.version}`,
  )
}

export const SCHEMA_VERSION = 1

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  task_type TEXT NOT NULL,
  scope_json TEXT NOT NULL DEFAULT '{}',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  priority INTEGER NOT NULL DEFAULT 3,
  impact INTEGER, confidence INTEGER, effort INTEGER,
  agent TEXT NOT NULL,
  deps_json TEXT NOT NULL DEFAULT '[]',
  permission_level TEXT NOT NULL DEFAULT 'L0',
  allowed_actions_json TEXT NOT NULL DEFAULT '[]',
  limits_json TEXT NOT NULL DEFAULT '{}',
  acceptance_json TEXT NOT NULL DEFAULT '[]',
  artifact_json TEXT,
  artifact_hash TEXT,
  qa_json TEXT,
  release_ref TEXT,
  measurement_json TEXT,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  run_count INTEGER NOT NULL DEFAULT 0,
  rework_count INTEGER NOT NULL DEFAULT 0,
  blocked_reason TEXT,
  next_attempt_at TEXT,
  checkpoint_json TEXT,
  lock_owner TEXT,
  lock_expires_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- One live task per dedupe key.
CREATE UNIQUE INDEX IF NOT EXISTS tasks_live_dedupe ON tasks(dedupe_key)
  WHERE state NOT IN ('closed','failed');
CREATE INDEX IF NOT EXISTS tasks_state ON tasks(state, priority);

CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL, from_state TEXT, to_state TEXT NOT NULL,
  actor TEXT NOT NULL, reason TEXT, at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT, job TEXT NOT NULL, agent TEXT,
  started_at TEXT NOT NULL, ended_at TEXT,
  status TEXT NOT NULL,            -- running | ok | error | timeout | aborted | skipped
  error TEXT, error_class TEXT, attempt INTEGER NOT NULL DEFAULT 1,
  cost_usd REAL, tokens_in INTEGER, tokens_out INTEGER, tool_calls INTEGER,
  dry_run INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT, task_id TEXT, agent TEXT, at TEXT NOT NULL,
  tool TEXT NOT NULL, action TEXT NOT NULL, target TEXT,
  mode TEXT NOT NULL,              -- read | write
  level TEXT NOT NULL, result TEXT NOT NULL,
  evidence_id TEXT, approval_id TEXT, error TEXT, retry INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  task_id TEXT, run_id TEXT,
  kind TEXT NOT NULL,              -- http_check | metric_snapshot | diff | screenshot | test_result | note
  verification TEXT NOT NULL,      -- VERIFIED | INDICATION | NOT_VERIFIED
  method TEXT NOT NULL,            -- code_review | mock_test | browser_e2e | lab | field | http | api
  summary TEXT NOT NULL,
  path TEXT, sha256 TEXT, source TEXT,
  observed_at TEXT NOT NULL, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL, action TEXT NOT NULL, level TEXT NOT NULL,
  scope_json TEXT NOT NULL, artifact_hash TEXT,
  financial_json TEXT,
  status TEXT NOT NULL,            -- pending | approved | rejected | expired | invalidated
  requested_by TEXT NOT NULL, requested_at TEXT NOT NULL,
  decided_by TEXT, decided_at TEXT, expires_at TEXT, note TEXT
);

CREATE TABLE IF NOT EXISTS budget_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL, category TEXT NOT NULL,  -- ai | media | ads | other
  amount_usd REAL NOT NULL, estimated INTEGER NOT NULL DEFAULT 0,
  run_id TEXT, task_id TEXT, note TEXT
);

CREATE TABLE IF NOT EXISTS facts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,              -- product | decision | ops
  key TEXT NOT NULL, value_json TEXT NOT NULL,
  scope TEXT, source TEXT NOT NULL,
  verification TEXT NOT NULL,
  owner_confirmation TEXT,         -- required for kind=decision
  observed_at TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',  -- active | superseded | conflict
  superseded_by TEXT
);
CREATE INDEX IF NOT EXISTS facts_key ON facts(kind, key, status);

CREATE TABLE IF NOT EXISTS content_inventory (
  url TEXT PRIMARY KEY, intent TEXT, topic TEXT, queries_json TEXT,
  related_json TEXT, changed_at TEXT, publish_state TEXT, source TEXT, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS asset_inventory (
  id TEXT PRIMARY KEY, source_family TEXT, file TEXT NOT NULL, used_in_json TEXT,
  license TEXT NOT NULL, conversion_json TEXT,
  output_kind TEXT NOT NULL,       -- real_output | illustration | mockup
  sha256 TEXT UNIQUE, provenance TEXT NOT NULL, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS experiments (
  id TEXT PRIMARY KEY, task_id TEXT, hypothesis TEXT NOT NULL, baseline_json TEXT,
  change_desc TEXT, release_ref TEXT, released_at TEXT, evaluate_after TEXT,
  result_json TEXT, limitations TEXT, state TEXT NOT NULL DEFAULT 'planned', created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS metrics (
  source TEXT NOT NULL, date TEXT NOT NULL, tz TEXT NOT NULL,
  dim_key TEXT NOT NULL, dims_json TEXT NOT NULL,
  clicks REAL, impressions REAL, ctr REAL, position REAL, values_json TEXT,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (source, date, dim_key)
);

CREATE TABLE IF NOT EXISTS sync_state (
  source TEXT PRIMARY KEY, last_success_at TEXT, last_attempt_at TEXT,
  last_error TEXT, rate_limited_until TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0,
  circuit_open_until TEXT, last_data_date TEXT
);

CREATE TABLE IF NOT EXISTS locks (name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at TEXT NOT NULL);
`

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;')
  db.exec(SCHEMA)
  db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION))
  return db
}

/** Runs fn inside BEGIN IMMEDIATE so two processes cannot interleave a read-then-write. */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* already rolled back */ }
    throw err
  }
}

export function getMeta(db, key) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null
}
export function setMeta(db, key, value) {
  if (value === null) db.prepare('DELETE FROM meta WHERE key = ?').run(key)
  else db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value))
}
