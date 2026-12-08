import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { getDbPath } from "./paths.ts";
import { MAX_AGENT_TURNS, type ReasoningEffort } from "./synthetic.ts";
import { liftCommandTimeoutDefault, liftSettingsToNewDefaults, migrateDefaultModelV011 } from "./settings.ts";

export type { ReasoningEffort };
export { DEFAULT_SETTINGS, getSettings, updateSettings, liftCommandTimeoutDefault, liftSettingsToNewDefaults, migrateDefaultModelV011 } from "./settings.ts";
export type { AppSettings } from "./settings.ts";
export const FANOUT_LEASE_MS = 30_000;

export function isActiveFanoutSession(db: Database, sessionId: string): boolean {
  return Boolean(db.query(`SELECT 1 FROM fanout_jobs j JOIN fanout_batches b ON b.id = j.batch_id
    WHERE j.session_id = ? AND j.result_json IS NULL AND b.heartbeat_ms > ?`).get(sessionId, Date.now() - FANOUT_LEASE_MS));
}

export interface WorkerControl {
  id: number;
  action: "steer" | "cancel";
  message: string;
  reasoning_effort?: ReasoningEffort | null;
}

export function queueWorkerControl(db: Database, sessionId: string, action: WorkerControl["action"], message = "", reasoningEffort?: ReasoningEffort): void {
  db.query("INSERT INTO worker_controls (session_id, action, message, reasoning_effort, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(sessionId, action, message, reasoningEffort ?? null, new Date().toISOString());
}

export function consumeWorkerControls(db: Database, sessionId: string): WorkerControl[] {
  const consume = db.transaction(() => {
    const rows = db.query<WorkerControl, [string]>(
      "SELECT id, action, message, reasoning_effort FROM worker_controls WHERE session_id = ? AND consumed_at IS NULL ORDER BY id",
    ).all(sessionId);
    if (rows.length) {
      db.query("UPDATE worker_controls SET consumed_at = ? WHERE session_id = ? AND consumed_at IS NULL")
        .run(new Date().toISOString(), sessionId);
    }
    return rows;
  });
  return consume.immediate() as WorkerControl[];
}

export interface InvocationRecord {
  id: string;
  tool: string;
  model: string;
  tier: string;
  status: "ok" | "error";
  latency_ms: number;
  input_tokens: number;
  output_tokens: number;
  request_preview: string;
  response_preview: string;
  error_message: string | null;
  created_at: string;
}

export interface L1SessionRecord {
  id: string;
  repo_path: string;
  workdir: string;
  worktree_branch: string | null;
  use_worktree: number;
  task: string;
  verify_command: string | null;
  status: "running" | "completed" | "needs_guidance" | "needs_review" | "cancelled" | "failed" | "closed";
  turns_used: number;
  max_turns: number;
  messages_json: string;
  last_diff: string;
  last_verify_output: string;
  last_error: string | null;
  turn_trace: string;
  changed_files_json: string;
  progress_json?: string;
  linked_paths_json?: string;
  current_activity?: string;
  activity_started_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface L2MemoryRecord {
  id: number;
  scope: string;
  signature: string;
  root_cause: string;
  resolution: string;
  occurrences: number;
  retrieved_count: number;
  last_retrieved_at?: string | null;
  referenced_files_json?: string;
  enabled: number;
  promoted_to_l3: number;
  created_at: string;
  updated_at: string;
}

export interface L3PromptRecord {
  version: number;
  scope?: string;
  content: string;
  token_count: number;
  source_l2_ids: string;
  note: string;
  is_active: number;
  created_at: string;
}

const BASELINE_L3_CONTENT = [
  "Work strictly within the assigned task and files.",
  "Prefer minimal, idiomatic edits and run the verify command before finishing.",
  "If requirements are ambiguous or blocked after checking files, call ask_master immediately.",
].join("\n");

function ensureColumn(db: Database, table: string, column: string, ddl: string): void {
  const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
  if (columns.some((entry) => entry.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

export function openDb(dbPath = getDbPath()): Database {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cache (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS invocations (
      id TEXT PRIMARY KEY,
      tool TEXT NOT NULL,
      model TEXT NOT NULL,
      tier TEXT NOT NULL,
      status TEXT NOT NULL,
      latency_ms INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      request_preview TEXT NOT NULL DEFAULT '',
      response_preview TEXT NOT NULL DEFAULT '',
      error_message TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS l1_sessions (
      id TEXT PRIMARY KEY,
      repo_path TEXT NOT NULL,
      workdir TEXT NOT NULL,
      worktree_branch TEXT,
      use_worktree INTEGER NOT NULL DEFAULT 0,
      task TEXT NOT NULL,
      verify_command TEXT,
      status TEXT NOT NULL,
      turns_used INTEGER NOT NULL DEFAULT 0,
      max_turns INTEGER NOT NULL DEFAULT 500,
      messages_json TEXT NOT NULL DEFAULT '[]',
      last_diff TEXT NOT NULL DEFAULT '',
      last_verify_output TEXT NOT NULL DEFAULT '',
      last_error TEXT,
      turn_trace TEXT NOT NULL DEFAULT '[]',
      changed_files_json TEXT NOT NULL DEFAULT '[]',
      progress_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS l2_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      signature TEXT NOT NULL,
      root_cause TEXT NOT NULL,
      resolution TEXT NOT NULL,
      occurrences INTEGER NOT NULL DEFAULT 1,
      retrieved_count INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      promoted_to_l3 INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(scope, signature)
    );

    CREATE TABLE IF NOT EXISTS fanout_batches (
      id TEXT PRIMARY KEY,
      request_json TEXT NOT NULL,
      repo_path TEXT NOT NULL,
      base_commit TEXT NOT NULL,
      heartbeat_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fanout_jobs (
      batch_id TEXT NOT NULL REFERENCES fanout_batches(id),
      job_id TEXT NOT NULL,
      session_id TEXT NOT NULL UNIQUE,
      result_json TEXT,
      PRIMARY KEY (batch_id, job_id)
    );

    CREATE TABLE IF NOT EXISTS worker_controls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES l1_sessions(id) ON DELETE CASCADE,
      action TEXT NOT NULL CHECK(action IN ('steer', 'cancel')),
      message TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      consumed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS worker_controls_pending ON worker_controls(session_id, consumed_at);

    CREATE VIRTUAL TABLE IF NOT EXISTS l2_fts USING fts5(
      scope,
      signature,
      root_cause,
      resolution,
      content='l2_memories',
      content_rowid='id'
    );

    CREATE TRIGGER IF NOT EXISTS l2_ai AFTER INSERT ON l2_memories BEGIN
      INSERT INTO l2_fts(rowid, scope, signature, root_cause, resolution)
      VALUES (new.id, new.scope, new.signature, new.root_cause, new.resolution);
    END;

    CREATE TRIGGER IF NOT EXISTS l2_ad AFTER DELETE ON l2_memories BEGIN
      INSERT INTO l2_fts(l2_fts, rowid, scope, signature, root_cause, resolution)
      VALUES ('delete', old.id, old.scope, old.signature, old.root_cause, old.resolution);
    END;

    CREATE TRIGGER IF NOT EXISTS l2_au AFTER UPDATE ON l2_memories BEGIN
      INSERT INTO l2_fts(l2_fts, rowid, scope, signature, root_cause, resolution)
      VALUES ('delete', old.id, old.scope, old.signature, old.root_cause, old.resolution);
      INSERT INTO l2_fts(rowid, scope, signature, root_cause, resolution)
      VALUES (new.id, new.scope, new.signature, new.root_cause, new.resolution);
    END;

    CREATE TABLE IF NOT EXISTS l3_prompts (
      version INTEGER PRIMARY KEY AUTOINCREMENT,
      content TEXT NOT NULL,
      token_count INTEGER NOT NULL,
      source_l2_ids TEXT NOT NULL DEFAULT '[]',
      note TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS repo_share_memory (
      repo_path TEXT NOT NULL,
      path TEXT NOT NULL,
      use_count INTEGER NOT NULL DEFAULT 1,
      last_used_at TEXT NOT NULL,
      PRIMARY KEY (repo_path, path)
    );
  `);

  const row = db.query("SELECT COUNT(*) as cnt FROM l3_prompts").get() as { cnt: number };
  if (row.cnt === 0) {
    const tokens = Math.ceil(BASELINE_L3_CONTENT.length / 4);
    db.query(
      "INSERT INTO l3_prompts (content, token_count, source_l2_ids, note, is_active, created_at) VALUES (?, ?, '[]', 'Initial baseline', 1, ?)",
    ).run(BASELINE_L3_CONTENT, tokens, new Date().toISOString());
  }

  ensureColumn(db, "l1_sessions", "turn_trace", "turn_trace TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "l1_sessions", "changed_files_json", "changed_files_json TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "l1_sessions", "progress_json", "progress_json TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, "l1_sessions", "linked_paths_json", "linked_paths_json TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "l1_sessions", "current_activity", "current_activity TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "l1_sessions", "activity_started_at", "activity_started_at TEXT");
  ensureColumn(db, "l2_memories", "last_retrieved_at", "last_retrieved_at TEXT");
  ensureColumn(db, "l2_memories", "referenced_files_json", "referenced_files_json TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "l3_prompts", "scope", "scope TEXT NOT NULL DEFAULT 'global'");
  ensureColumn(db, "worker_controls", "reasoning_effort", "reasoning_effort TEXT");
  liftSettingsToNewDefaults(db);
  liftCommandTimeoutDefault(db);
  migrateDefaultModelV011(db);
  return db;
}

export function getCache<T>(db: Database, key: string): { value: T; updated_at: string } | null {
  const row = db.query("SELECT value, updated_at FROM cache WHERE key = ?").get(key) as { value: string; updated_at: string } | null;
  if (!row) return null;
  try {
    return { value: JSON.parse(row.value) as T, updated_at: row.updated_at };
  } catch {
    return null;
  }
}

export function setCache(db: Database, key: string, value: unknown): string {
  const now = new Date().toISOString();
  db.query(
    "INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(key, JSON.stringify(value), now);
  return now;
}

export function recordInvocation(db: Database, rec: Omit<InvocationRecord, "id" | "created_at" | "tier"> & { tier?: string }): InvocationRecord {
  const full: InvocationRecord = {
    ...rec,
    tier: rec.tier ?? "",
    id: crypto.randomUUID(),
    created_at: new Date().toISOString(),
  };
  db.query(
    `INSERT INTO invocations (id, tool, model, tier, status, latency_ms, input_tokens, output_tokens, request_preview, response_preview, error_message, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    full.id,
    full.tool,
    full.model,
    full.tier,
    full.status,
    Math.round(full.latency_ms),
    full.input_tokens,
    full.output_tokens,
    full.request_preview.slice(0, 600),
    full.response_preview.slice(0, 1200),
    full.error_message,
    full.created_at,
  );
  return full;
}

export function listInvocations(db: Database, limit = 50, toolFilter?: string): InvocationRecord[] {
  const capped = clampInt(limit, 1, 200, 50);
  if (toolFilter && toolFilter !== "all") {
    return db
      .query("SELECT * FROM invocations WHERE tool = ? ORDER BY created_at DESC LIMIT ?")
      .all(toolFilter, capped) as InvocationRecord[];
  }
  return db.query("SELECT * FROM invocations ORDER BY created_at DESC LIMIT ?").all(capped) as InvocationRecord[];
}

export function clearInvocations(db: Database): void {
  db.exec("DELETE FROM invocations;");
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function getStatsSummary(db: Database): {
  total_calls: number;
  error_calls: number;
  input_tokens: number;
  output_tokens: number;
  avg_latency_ms: number;
  active_l1_sessions: number;
  l2_entries: number;
  active_l3_version: number;
} {
  const agg = db
    .query(
      `SELECT
        COUNT(*) as total_calls,
        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as error_calls,
        COALESCE(SUM(input_tokens), 0) as input_tokens,
        COALESCE(SUM(output_tokens), 0) as output_tokens,
        COALESCE(AVG(latency_ms), 0) as avg_latency_ms
      FROM invocations`,
    )
    .get() as {
    total_calls: number;
    error_calls: number | null;
    input_tokens: number;
    output_tokens: number;
    avg_latency_ms: number;
  };
  const l1 = db.query("SELECT COUNT(*) as cnt FROM l1_sessions WHERE status != 'closed'").get() as { cnt: number };
  const l2 = db.query("SELECT COUNT(*) as cnt FROM l2_memories WHERE enabled = 1").get() as { cnt: number };
  const l3 = db.query("SELECT version FROM l3_prompts WHERE is_active = 1 ORDER BY version DESC LIMIT 1").get() as { version: number } | null;

  return {
    total_calls: agg.total_calls ?? 0,
    error_calls: agg.error_calls ?? 0,
    input_tokens: agg.input_tokens ?? 0,
    output_tokens: agg.output_tokens ?? 0,
    avg_latency_ms: Math.round(agg.avg_latency_ms ?? 0),
    active_l1_sessions: l1.cnt ?? 0,
    l2_entries: l2.cnt ?? 0,
    active_l3_version: l3?.version ?? 1,
  };
}
