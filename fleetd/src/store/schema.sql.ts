// SCHEMA_V1: the DDL for every table and index of STEP-1-PLAN.md §2.3 (sub-item 3a).
// Columns and CHECKs follow §2.3 verbatim, plus two additions: tasks.state is
// CHECKed against domain.ts's TASK_STATES (§2.3 lists no CHECK there), and approvals.attempt
// (5c review: a replacement approval is the attempt's, so an n+1 retry does not inherit it). Times are INTEGER ms since epoch;
// JSON columns are TEXT; `id PK` becomes `id INTEGER PRIMARY KEY` (attachments.id TEXT).

import { TASK_STATES } from '../domain.ts';

/** `CHECK(state IN (...))` list built from domain.ts's TASK_STATES. */
const TASK_STATE_LIST = TASK_STATES.map((s) => `'${s}'`).join(', ');

export const SCHEMA_V1: string = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE accounts (
  name TEXT PRIMARY KEY,
  wait_class TEXT,
  engineer INTEGER,
  unix_user TEXT,
  uid INTEGER,
  updated_at INTEGER
);

CREATE TABLE projects (
  key TEXT PRIMARY KEY,
  account TEXT,
  forge_remote TEXT,
  checkout TEXT,
  updated_at INTEGER
);

CREATE TABLE tasks (
  id INTEGER PRIMARY KEY,
  project TEXT,
  template TEXT,
  node TEXT,
  function TEXT,
  root INTEGER REFERENCES tasks(id) DEFERRABLE INITIALLY DEFERRED,
  parent INTEGER,
  seq INTEGER,
  performer TEXT,
  agent_type TEXT,
  model TEXT,
  judge TEXT CHECK(judge IS NULL OR judge IN ('project', 'general')),
  state TEXT CHECK(state IN (${TASK_STATE_LIST})),
  state_reason TEXT,
  trigger TEXT,
  attempt INTEGER DEFAULT 0,
  failed_attempts INTEGER DEFAULT 0,
  max_attempts INTEGER,
  priority INTEGER,
  worktree TEXT,
  branch TEXT,
  in_artifacts TEXT,
  out_artifacts TEXT,
  budget_active_ms INTEGER,
  created_by TEXT,
  handoff TEXT,
  notes TEXT,
  carry_snapshot INTEGER,
  rollback_to TEXT,
  created_at INTEGER,
  updated_at INTEGER,
  started_at INTEGER,
  ended_at INTEGER
);

CREATE TABLE pipelines (
  root INTEGER PRIMARY KEY REFERENCES tasks(id) DEFERRABLE INITIALLY DEFERRED,
  template TEXT,
  template_def TEXT,
  account TEXT,
  parent_task INTEGER,
  state TEXT CHECK(state IN ('open', 'closed', 'cancelled')),
  rounds TEXT,
  round_limits TEXT,
  last_gate_commit TEXT,
  implicit_parent INTEGER,
  waiting_reapproval INTEGER DEFAULT 0,
  stale_marked_at INTEGER,
  created_at INTEGER,
  closed_at INTEGER
);

CREATE TABLE task_deps (
  task INTEGER,
  dep INTEGER,
  PRIMARY KEY(task, dep)
);

CREATE TABLE task_events (
  id INTEGER PRIMARY KEY,
  task INTEGER,
  at INTEGER,
  from_state TEXT,
  to_state TEXT,
  reason TEXT
);

CREATE TABLE attempts (
  id INTEGER PRIMARY KEY,
  task INTEGER,
  n INTEGER,
  state TEXT,
  endpoint TEXT,
  model TEXT,
  account TEXT,
  agent_type_def TEXT,
  template_def TEXT,
  outcome TEXT,
  ended_by TEXT,
  error_class TEXT,
  failure TEXT,
  handoff TEXT,
  nudges INTEGER,
  policy_violations TEXT,
  active_ms INTEGER,
  started_at INTEGER,
  ended_at INTEGER,
  UNIQUE(task, n)
);

CREATE TABLE sessions (
  id INTEGER PRIMARY KEY,
  attempt INTEGER,
  seq INTEGER,
  esa_job TEXT,
  engine_session_id TEXT,
  conversation_id TEXT,
  started_at INTEGER,
  ended_at INTEGER
);

CREATE TABLE snapshots (
  id INTEGER PRIMARY KEY,
  attempt INTEGER,
  seq INTEGER,
  ref TEXT,
  tree TEXT,
  created_at INTEGER
);

CREATE TABLE tool_calls (
  id INTEGER PRIMARY KEY,
  attempt INTEGER,
  session INTEGER,
  seq INTEGER,
  tool TEXT,
  input TEXT,
  verdict TEXT,
  reason TEXT,
  result TEXT,
  is_error INTEGER,
  started_at INTEGER,
  ended_at INTEGER
);

CREATE TABLE questions (
  id INTEGER PRIMARY KEY,
  task INTEGER,
  attempt INTEGER,
  question TEXT,
  citations TEXT,
  rung TEXT,
  state TEXT CHECK(state IN ('open', 'answered', 'withdrawn')),
  answer TEXT,
  answered_by TEXT,
  raised_at INTEGER,
  answered_at INTEGER
);

CREATE TABLE asks (
  id INTEGER PRIMARY KEY,
  task INTEGER,
  attempt INTEGER,
  tool TEXT,
  input TEXT,
  input_key TEXT,
  scope_key TEXT,
  reason TEXT,
  routed_to TEXT,
  state TEXT CHECK(state IN ('pending', 'approved', 'denied', 'withdrawn')),
  scope TEXT CHECK(scope IS NULL OR scope IN ('once', 'task', 'type')),
  answered_by TEXT,
  deny_reason TEXT,
  raised_at INTEGER,
  answered_at INTEGER,
  issue_raised_at INTEGER
);

CREATE TABLE approvals (
  id INTEGER PRIMARY KEY,
  ask INTEGER,
  task INTEGER,
  attempt INTEGER,
  kind TEXT CHECK(kind IN ('once', 'task', 'replacement')),
  tool TEXT,
  scope_key TEXT,
  input_key TEXT,
  consumed_at INTEGER,
  created_at INTEGER
);

CREATE TABLE grants (
  id INTEGER PRIMARY KEY,
  agent_type TEXT,
  tool TEXT,
  scope_key TEXT,
  ask INTEGER,
  created_by TEXT,
  created_at INTEGER,
  revoked_at INTEGER,
  revoked_by TEXT
);

CREATE TABLE escalations (
  id INTEGER PRIMARY KEY,
  task INTEGER,
  trigger TEXT,
  rung TEXT,
  state TEXT CHECK(state IN ('open', 'resolved')),
  resolution TEXT,
  created_at INTEGER,
  resolved_at INTEGER
);

CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  cwd TEXT,
  project TEXT,
  account TEXT,
  kind TEXT CHECK(kind IN ('chat', 'issue')),
  issue INTEGER,
  protocol INTEGER,
  peer_uid INTEGER,
  peer_pid INTEGER,
  attached_at INTEGER,
  last_poll_at INTEGER,
  detached_at INTEGER,
  expired_at INTEGER
);

CREATE TABLE parcels (
  id INTEGER PRIMARY KEY,
  sender TEXT,
  recipient TEXT,
  note TEXT,
  created_at INTEGER,
  imported_at INTEGER
);

CREATE TABLE parcel_items (
  id INTEGER PRIMARY KEY,
  parcel INTEGER,
  kind TEXT CHECK(kind IN ('text', 'link', 'file', 'git')),
  value TEXT,
  path TEXT,
  bytes INTEGER
);

CREATE TABLE issues (
  id INTEGER PRIMARY KEY,
  account TEXT,
  kind TEXT,
  root INTEGER,
  standalone_key TEXT,
  title TEXT,
  state TEXT CHECK(state IN ('open', 'resolved')),
  created_at INTEGER,
  updated_at INTEGER,
  resolved_at INTEGER,
  UNIQUE(account, root),
  UNIQUE(account, standalone_key)
);

CREATE TABLE issue_events (
  id INTEGER PRIMARY KEY,
  issue INTEGER,
  at INTEGER,
  kind TEXT,
  text TEXT
);

CREATE TABLE issue_chats (
  id INTEGER PRIMARY KEY,
  issue INTEGER,
  pid INTEGER,
  session_id TEXT,
  socket_path TEXT,
  log_path TEXT,
  started_at INTEGER,
  closed_at INTEGER
);

CREATE TABLE artifacts (
  id INTEGER PRIMARY KEY,
  task INTEGER,
  name TEXT,
  path TEXT,
  kind TEXT,
  bytes INTEGER,
  sha256 TEXT,
  created_at INTEGER
);

CREATE TABLE manifests (
  id INTEGER PRIMARY KEY,
  task INTEGER,
  attempt INTEGER,
  session INTEGER,
  groups TEXT,
  delivered_at INTEGER
);

CREATE TABLE endpoint_state (
  endpoint TEXT PRIMARY KEY,
  state TEXT CHECK(state IN ('up', 'down', 'config_error')),
  reason TEXT,
  message TEXT,
  since INTEGER,
  updated_at INTEGER
);

CREATE TABLE observations (
  id INTEGER PRIMARY KEY,
  endpoint TEXT,
  at INTEGER,
  kind TEXT,
  body TEXT
);

CREATE TABLE model_stats (
  model TEXT PRIMARY KEY,
  load_ms_ewma REAL,
  decode_tok_s REAL,
  prefill_tok_s REAL,
  updated_at INTEGER
);

CREATE TABLE swaps (
  id INTEGER PRIMARY KEY,
  endpoint TEXT,
  gpu TEXT,
  model_left TEXT,
  model_loaded TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  held TEXT,
  waiting TEXT
);

CREATE TABLE usage (
  account TEXT,
  model TEXT,
  span_s INTEGER,
  window_start INTEGER,
  input INTEGER,
  output INTEGER,
  cache_read INTEGER,
  cache_write INTEGER,
  weighted REAL,
  PRIMARY KEY(account, model, span_s, window_start)
);

CREATE INDEX tasks_root ON tasks(root);
CREATE INDEX tasks_state ON tasks(state);
CREATE INDEX task_deps_dep ON task_deps(dep);
CREATE INDEX attempts_task ON attempts(task);
CREATE INDEX sessions_attempt ON sessions(attempt);
CREATE INDEX tool_calls_attempt ON tool_calls(attempt);
CREATE INDEX task_events_task ON task_events(task);
CREATE INDEX asks_state_routed ON asks(state, routed_to);
CREATE INDEX attachments_account_project_poll ON attachments(account, project, last_poll_at);
CREATE INDEX issues_account_state ON issues(account, state);
CREATE INDEX observations_endpoint_at ON observations(endpoint, at);
`;

// SCHEMA_V2 (STEP-2-PLAN.md §2.4, §3 0b, G45): the effects outbox, and issue_events.effect (the
// effect id a raise-issue was issued with, so a re-issued raise appends no second event). Run on a
// version 1 database, fresh or upgraded alike: ADD COLUMN cannot carry UNIQUE, so a unique index
// makes issue_events.effect unique (NULLs are distinct in SQLite: many events carry none).
// effects and issue_events rows are append-only: ids are not AUTOINCREMENT, so deleting the highest
// row would let its id be reused, and a raise keyed on it would be dropped as a duplicate.
export const SCHEMA_V2: string = `
CREATE TABLE effects (
  id INTEGER PRIMARY KEY,
  root INTEGER,
  task INTEGER,
  op TEXT NOT NULL,
  state TEXT CHECK(state IN ('pending', 'done', 'failed')),
  tries INTEGER DEFAULT 0,
  error TEXT,
  created_at INTEGER,
  settled_at INTEGER
);

ALTER TABLE issue_events ADD COLUMN effect INTEGER;
CREATE UNIQUE INDEX issue_events_effect ON issue_events(effect);
`;

// SCHEMA_V3 (STEP-4-PLAN.md §3 F1; G65, G67, G68, G87, G88, G102): wake queue tables.
// - wakes: one row per digest turn (DESIGN §0 wake), per account and pipeline project; roots is a
//   JSON array of task ids. AUTOINCREMENT: a wake id is never reused, even after the top row is
//   deleted (the mod skips a resent id it already delivered, G67).
// - wake_cursors: the last task_events id taken into a digest, one row per (account, project).
//   project_key is the project, or '' for a pipeline with none (never a valid project key), so the
//   primary key holds one row for the null project too.
// - ff_requests: fast-forward requests for a chat in the project (not wakes, G88); done once the
//   first ff_done reports them.
// - wake_floor: exactly one row (id 1), the highest task_events id when this migration ran (0 on a fresh
//   database); digests take only events above it, so a live database's history is never digested.
//   Its own table, not meta: meta's keys are its users' (test/store/store.test.ts).
export const SCHEMA_V3: string = `
CREATE TABLE wakes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  project TEXT,
  text TEXT NOT NULL,
  roots TEXT NOT NULL,
  created_at INTEGER,
  acked_at INTEGER
);
CREATE INDEX wakes_account_acked ON wakes(account, acked_at);

CREATE TABLE wake_cursors (
  account TEXT NOT NULL,
  project_key TEXT NOT NULL,
  event INTEGER NOT NULL,
  PRIMARY KEY (account, project_key)
);

CREATE TABLE ff_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  project TEXT NOT NULL,
  root INTEGER,
  target TEXT NOT NULL,
  head TEXT NOT NULL,
  checkout TEXT NOT NULL,
  created_at INTEGER,
  done_at INTEGER,
  outcome TEXT CHECK(outcome IN ('ff', 'dirty', 'not-checked-out-moved', 'diverged')),
  done_head TEXT
);
CREATE INDEX ff_requests_account_done ON ff_requests(account, done_at);

CREATE TABLE wake_floor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  event INTEGER NOT NULL
);
INSERT INTO wake_floor (id, event) SELECT 1, COALESCE(MAX(id), 0) FROM task_events;
`;

// SCHEMA_V4 (STEP-4-PLAN.md §3 F2): the per-account seen cursor for `unseen`.
export const SCHEMA_V4: string = `
CREATE TABLE seen_cursors (
  account TEXT PRIMARY KEY,
  issue_event INTEGER NOT NULL DEFAULT 0,
  parcel INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER
);
`;

// SCHEMA_V5 (STEP-2-PLAN.md §3 2b; G154): tasks.git_dir, the pipeline root's per-worktree admin dir
// (`<clone>/worktrees/<name>`, the name git picked), beside its worktree and branch. NULL on every
// other task and on a root with no worktree yet.
export const SCHEMA_V5: string = `
ALTER TABLE tasks ADD COLUMN git_dir TEXT;
`;

// SCHEMA_V6 (STEP-2-PLAN.md §3 5b; G210, G211): the attempt ledger, one row per span of an attempt (a model
// request, a tool run, a park, a hold, a lease wait; summaries and spill overflows as instants), read by active
// time (7c) and the swap log (R7); and tool_calls.call_id, the engine's call id, so a tool_result fills the gate's
// row of its own call (G184). ended_at NULL = open; detail is a JSON object. The (kind, started_at) index serves
// LedgerRepo.overlapping.
export const SCHEMA_V6: string = `
ALTER TABLE tool_calls ADD COLUMN call_id TEXT;
CREATE INDEX tool_calls_attempt_call ON tool_calls(attempt, call_id);

CREATE TABLE attempt_ledger (
  id INTEGER PRIMARY KEY,
  attempt INTEGER NOT NULL,
  session INTEGER,
  kind TEXT NOT NULL CHECK(kind IN ('request', 'tool', 'park', 'hold', 'lease-wait', 'summarized', 'spill-overflow', 'spill-too-large')),
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  call_id TEXT,
  detail TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX attempt_ledger_attempt ON attempt_ledger(attempt);
CREATE INDEX attempt_ledger_kind_started ON attempt_ledger(kind, started_at);
`;

// SCHEMA_V7 (BUILD-PLAN step 2 item 10a; DESIGN §6 Prose and guards): tool_calls.rule, the stable id of the rule behind a
// deny or ask (policy/evaluate.ts RULES), NULL otherwise and on rows from before it. No repo query filters on it, so no index.
export const SCHEMA_V7: string = `
ALTER TABLE tool_calls ADD COLUMN rule TEXT;
`;

// SCHEMA_V8 (D-P8, DESIGN §9): issue chats are gone, so their table and the attachment columns that named them.
export const SCHEMA_V8: string = `
DROP TABLE issue_chats;
ALTER TABLE attachments DROP COLUMN kind;
ALTER TABLE attachments DROP COLUMN issue;
`;

// SCHEMA_V9 (STEP-5-PLAN items 8, 9): issue_seen, how far one issue's events were seen (opening the issue in the web
// app marks it seen without moving the account's cursor over other issues); issues.nonce, the issue's chat-link nonce
// (DESIGN §9 "Opening a chat"), made when the web app first asks for the link.
export const SCHEMA_V9: string = `
CREATE TABLE issue_seen (
  issue INTEGER PRIMARY KEY,
  event INTEGER NOT NULL,
  updated_at INTEGER
);
ALTER TABLE issues ADD COLUMN nonce TEXT;
`;

// SCHEMA_V10 (STEP-5-PLAN owner todo, 2026-11-06): attempts.error, the text of what failed an attempt fleetd itself
// failed (a launch that threw), so fleet_result can show it instead of only the journal.
export const SCHEMA_V10: string = `
ALTER TABLE attempts ADD COLUMN error TEXT;
`;

// SCHEMA_V11 (BUILD-PLAN 4b; DESIGN §2 chat sessions, §9 Fleet notices): attachments.notices, whether the chat receives
// fleet notices (orchestrator mode on, or /fleet notify on; 1 for rows from before, as an older mod's attach);
// pipelines.created_session, the session id of the chat that created the pipeline (copied to its child pipelines),
// which gets its digests first while live; wakes.creator, that session id on a wake cut under a creator's key.
export const SCHEMA_V11: string = `
ALTER TABLE attachments ADD COLUMN notices INTEGER NOT NULL DEFAULT 1;
ALTER TABLE pipelines ADD COLUMN created_session TEXT;
ALTER TABLE wakes ADD COLUMN creator TEXT;
`;

// SCHEMA_V12 (owner, 2026-11-11: a usage cap could not be diagnosed after the event): anthropic_rate, each rate-limit
// frame the server sent for an account (status, its top-level reset, the per-window utilization and reset as JSON),
// kept 30 days (UsageRepo.addRate prunes); anthropic_spend, an account's cost per UTC day, so a restart of fleetd no
// longer resets usd_per_day.
export const SCHEMA_V12: string = `
CREATE TABLE anthropic_rate (
  id INTEGER PRIMARY KEY,
  account TEXT NOT NULL,
  at INTEGER NOT NULL,
  status TEXT,
  resets_at INTEGER,
  windows TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX anthropic_rate_at ON anthropic_rate(at);
CREATE INDEX anthropic_rate_account_at ON anthropic_rate(account, at);

CREATE TABLE anthropic_spend (
  account TEXT NOT NULL,
  day INTEGER NOT NULL,
  usd REAL NOT NULL,
  PRIMARY KEY (account, day)
);
`;
