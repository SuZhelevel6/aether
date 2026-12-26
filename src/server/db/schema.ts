export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  file_path TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  raw_yaml TEXT NOT NULL,
  parsed_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS baselines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  file_path TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  raw_yaml TEXT NOT NULL DEFAULT '',
  merged_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ui_graph_layouts (
  workflow_id TEXT PRIMARY KEY,
  positions_json TEXT NOT NULL,
  viewport_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kb_documents (
  doc_id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  abs_path TEXT NOT NULL,
  title TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  mtime_ms INTEGER NOT NULL,
  line_count INTEGER NOT NULL,
  synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kb_chunks (
  chunk_id TEXT PRIMARY KEY,
  short_id TEXT UNIQUE NOT NULL,
  doc_id TEXT NOT NULL REFERENCES kb_documents(doc_id) ON DELETE CASCADE,
  level INTEGER NOT NULL,
  heading TEXT NOT NULL,
  trigger_text TEXT NOT NULL,
  content TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  content_fingerprint TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts USING fts5(
  chunk_id UNINDEXED,
  short_id UNINDEXED,
  heading,
  heading_ngrams,
  trigger_text,
  trigger_ngrams,
  tags_text,
  content,
  content_ngrams,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS memory_reviews (
  doc_id TEXT PRIMARY KEY,
  paused INTEGER NOT NULL,
  verified_hash TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  baseline_id TEXT,
  expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS rejections (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  workflow_id TEXT,
  node_id TEXT,
  baseline_id TEXT,
  title TEXT NOT NULL,
  reason TEXT NOT NULL,
  source_proposal_id TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0,
  attempt INTEGER NOT NULL DEFAULT 1,
  pending_json TEXT,
  title TEXT NOT NULL,
  mode TEXT NOT NULL,
  workflow_id TEXT,
  baseline_id TEXT,
  status TEXT NOT NULL,
  wait_reason TEXT,
  policy TEXT NOT NULL DEFAULT 'interactive',
  current_node_id TEXT,
  inputs_json TEXT NOT NULL DEFAULT '{}',
  outputs_json TEXT NOT NULL DEFAULT '{}',
  visit_counts_json TEXT NOT NULL DEFAULT '{}',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- One immutable, deduplicated definition per workflow version. Project
-- credentials and private overlays are never copied into these tables.
CREATE TABLE IF NOT EXISTS workflow_versions (
  hash TEXT PRIMARY KEY,
  definition TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_versions (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  workflow_hash TEXT NOT NULL REFERENCES workflow_versions(hash),
  baseline_hash TEXT
);
CREATE TABLE IF NOT EXISTS task_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  node_id TEXT,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_check_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt INTEGER NOT NULL DEFAULT 0,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  check_id TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL,
  checked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS local_sessions (
  digest TEXT PRIMARY KEY, kind TEXT NOT NULL, expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS review_tickets (
  request_id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  binding TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ticket_expiration ON review_tickets(expires_at);

CREATE TABLE IF NOT EXISTS command_receipts (
  subject TEXT NOT NULL,
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  response_json TEXT,
  owner_pid INTEGER,
  created_at TEXT NOT NULL,
  PRIMARY KEY(subject, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_pending_command ON command_receipts(subject)
  WHERE response_json IS NULL;

CREATE TABLE IF NOT EXISTS writeback_journal (
  proposal_id TEXT PRIMARY KEY REFERENCES memory_proposals(id),
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  vault_id TEXT NOT NULL,
  target_rel_path TEXT NOT NULL,
  target_path TEXT NOT NULL,
  action_type TEXT NOT NULL,
  target_heading TEXT,
  proposed_markdown TEXT NOT NULL,
  before_hash TEXT,
  after_hash TEXT NOT NULL,
  backup TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS git_snapshots (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  ref_name TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  dirty_files_count INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_proposals (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  workflow_id TEXT,
  node_id TEXT,
  baseline_id TEXT,
  title TEXT NOT NULL,
  action_type TEXT NOT NULL,
  vault_id TEXT NOT NULL,
  target_rel_path TEXT NOT NULL,
  target_heading TEXT,
  proposed_markdown TEXT NOT NULL,
  trigger_text TEXT,
  evidence_summary TEXT NOT NULL,
  base_file_hash TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  reviewed_at TEXT
);

-- Keep derived paths and excerpts local to this connection. Ignore old on-disk
-- indexes, which may include directories the user has since excluded.
CREATE TEMP TABLE IF NOT EXISTS asset_logs (
  id TEXT PRIMARY KEY,
  archive_id TEXT NOT NULL,
  dir_name TEXT NOT NULL,
  abs_path TEXT NOT NULL UNIQUE,
  mtime_ms INTEGER NOT NULL,
  has_summary INTEGER NOT NULL DEFAULT 0,
  has_clusters INTEGER NOT NULL DEFAULT 0,
  has_report INTEGER NOT NULL DEFAULT 0,
  app_version TEXT,
  sdk_version TEXT,
  summary_excerpt TEXT NOT NULL DEFAULT '',
  indexed_at TEXT NOT NULL
);

CREATE TEMP TABLE IF NOT EXISTS asset_sessions (
  id TEXT PRIMARY KEY,
  host_type TEXT NOT NULL,
  session_path TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  mtime_ms INTEGER NOT NULL,
  excerpt TEXT NOT NULL,
  indexed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cron_expr TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  allow_overlap INTEGER NOT NULL DEFAULT 0,
  timeout_sec INTEGER NOT NULL DEFAULT 900,
  workflow_id TEXT NOT NULL,
  baseline_id TEXT,
  runner_id TEXT NOT NULL DEFAULT 'claude',
  inputs_json TEXT NOT NULL DEFAULT '{}',
  prompt_override TEXT NOT NULL DEFAULT '',
  policy TEXT NOT NULL DEFAULT 'non_destructive',
  last_run_at TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS automation_consents (
  automation_id TEXT PRIMARY KEY REFERENCES automations(id) ON DELETE CASCADE,
  digest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cron_slots (
  automation_id TEXT NOT NULL,
  minute INTEGER NOT NULL,
  PRIMARY KEY(automation_id, minute)
);

CREATE TABLE IF NOT EXISTS automation_runs (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id),
  status TEXT NOT NULL,
  pid INTEGER,
  exit_code INTEGER,
  log_path TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_memory_source ON memory_proposals(vault_id, target_rel_path, status);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_task_events_task_id ON task_events(task_id, seq);
CREATE INDEX IF NOT EXISTS idx_kb_chunks_doc_id ON kb_chunks(doc_id);
CREATE INDEX IF NOT EXISTS idx_proposals_status ON memory_proposals(status);
CREATE INDEX IF NOT EXISTS idx_auto_runs_status ON automation_runs(automation_id, status);
`
