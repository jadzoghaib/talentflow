import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DB_PATH = process.env.TALENTFLOW_DB || join(ROOT, 'data', 'talentflow.db');

const SCHEMA = `
PRAGMA journal_mode = WAL;

-- External candidate moving through the hiring funnel. Idempotent on email.
CREATE TABLE IF NOT EXISTS candidates (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  cv_text TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'form',          -- form | simulated
  status TEXT NOT NULL DEFAULT 'received',      -- received|parsed|scored|in_review|advanced|rejected
  -- extracted profile (talentflow/intake-candidate workflow)
  level TEXT, role_category TEXT, years_experience REAL,
  primary_domain TEXT,
  skills TEXT,                                  -- JSON [{skill, proficiency}] — catalog-validated
  personality TEXT,                             -- JSON Big Five 1..5 (defaults neutral 3)
  education TEXT,                               -- JSON {degree, field, university}
  extraction TEXT,                              -- JSON {model, confidence, dropped_skills[]}
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  intake_workflow TEXT, intake_execution_id TEXT,
  profile_execution_id TEXT,
  score_execution_id TEXT
);

-- Open roles imported from the TeamMatch dataset (pipeline projects).
CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  title TEXT NOT NULL, description TEXT, domain TEXT NOT NULL,
  priority INTEGER, status TEXT NOT NULL,
  required_roles TEXT NOT NULL,                 -- JSON (engine shape)
  required_skills TEXT NOT NULL,                -- JSON (engine shape)
  duration_weeks INTEGER, target_start_date TEXT
);

-- candidate x project score from the vendored TeamMatch engine.
CREATE TABLE IF NOT EXISTS matches (
  id INTEGER PRIMARY KEY,
  candidate_id INTEGER NOT NULL REFERENCES candidates(id),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  score REAL NOT NULL,
  breakdown TEXT NOT NULL,                      -- JSON signal breakdown (engine output)
  segment TEXT NOT NULL,                        -- exploration|balanced|exploitation
  rank INTEGER NOT NULL,
  strong INTEGER NOT NULL DEFAULT 0,            -- score >= threshold
  fit_summary_md TEXT,
  summary_model TEXT,
  summary_execution_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (candidate_id, project_id)
);

-- One review gate per candidate: the recruiter's decision resumes the paused
-- n8n execution via resume_url.
CREATE TABLE IF NOT EXISTS review_tasks (
  id INTEGER PRIMARY KEY,
  candidate_id INTEGER NOT NULL REFERENCES candidates(id),
  status TEXT NOT NULL DEFAULT 'open',          -- open|decided|escalated
  resume_url TEXT,
  sla_hours INTEGER NOT NULL DEFAULT 48,
  decision TEXT,                                -- advance | reject
  chosen_project_id TEXT,
  decided_by TEXT, decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  workflow TEXT, execution_id TEXT
);

-- Structured funnel outcomes — the raw material for weekly calibration.
CREATE TABLE IF NOT EXISTS outcomes (
  id INTEGER PRIMARY KEY,
  candidate_id INTEGER NOT NULL REFERENCES candidates(id),
  kind TEXT NOT NULL,                           -- advanced|rejected|escalated|profile_corrected
  detail TEXT,                                  -- JSON
  actor TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY,
  period TEXT NOT NULL,
  body_md TEXT NOT NULL,
  stats TEXT,                                   -- JSON
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  workflow TEXT, execution_id TEXT
);

CREATE TABLE IF NOT EXISTS dead_letters (
  id INTEGER PRIMARY KEY,
  reason TEXT NOT NULL, raw TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  workflow TEXT, execution_id TEXT
);

-- Append-only audit log; actor is 'n8n', a recruiter handle, or 'app'.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  kind TEXT NOT NULL,
  object_type TEXT NOT NULL, object_id INTEGER,
  actor TEXT NOT NULL,
  detail TEXT,
  workflow TEXT, execution_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_obj ON events(object_type, object_id);
`;

mkdirSync(join(ROOT, 'data'), { recursive: true });
export const db = new DatabaseSync(DB_PATH);
db.exec(SCHEMA);

export function q<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}
export function one<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}
export function run(sql: string, ...params: unknown[]): number {
  const r = db.prepare(sql).run(...params);
  return Number(r.lastInsertRowid);
}

/** All of the changes in `fn`, or none of them. */
export function inTransaction(fn: () => void): void {
  db.exec('BEGIN');
  try { fn(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function logEvent(kind: string, objectType: string, objectId: number | null,
                         actor: string, detail?: unknown, workflow?: string | null,
                         executionId?: string | null): void {
  run('INSERT INTO events (kind, object_type, object_id, actor, detail, workflow, execution_id) VALUES (?,?,?,?,?,?,?)',
      kind, objectType, objectId, actor, detail ? JSON.stringify(detail) : null,
      workflow ?? null, executionId ?? null);
}
