import type { Database } from "bun:sqlite";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readWorktreeInclude } from "./agent-paths.ts";
import { getSettings, isActiveFanoutSession, type L1SessionRecord, type L2MemoryRecord, type L3PromptRecord } from "./db.ts";

/**
 * Conservative token estimator safe for English, code, and Thai/CJK scripts.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) <= 127) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 3.5 + nonAscii / 1.5);
}

// ---------------------------------------------------------------------------
// Layer 1: Short-Term Sessions
// ---------------------------------------------------------------------------

export function listL1Sessions(db: Database, limit = 50): L1SessionRecord[] {
  return db.query("SELECT * FROM l1_sessions ORDER BY updated_at DESC LIMIT ?").all(limit) as L1SessionRecord[];
}

export function getL1Session(db: Database, id: string): L1SessionRecord | null {
  return db.query("SELECT * FROM l1_sessions WHERE id = ?").get(id) as L1SessionRecord | null;
}

export function deleteL1Session(db: Database, id: string): void {
  if (isActiveFanoutSession(db, id)) throw new Error("The fan-out worker is still running.");
  db.query("DELETE FROM l1_sessions WHERE id = ?").run(id);
}

export function normalizeScope(scope?: string): string {
  const trimmed = scope?.trim() ?? "";
  if (!trimmed || trimmed === "global") return "global";
  return canonicalRepoPath(trimmed).slice(0, 200);
}

// ---------------------------------------------------------------------------
// Layer 2: Long-Term Fix Bank (Master-Curated, Selective Retrieval)
// ---------------------------------------------------------------------------

export function listL2Memories(db: Database, scope?: string): L2MemoryRecord[] {
  if (scope && scope !== "all") {
    const normalized = normalizeScope(scope);
    return db
      .query("SELECT * FROM l2_memories WHERE scope = ? OR scope = 'global' ORDER BY occurrences DESC, updated_at DESC")
      .all(normalized) as L2MemoryRecord[];
  }
  return db.query("SELECT * FROM l2_memories ORDER BY occurrences DESC, updated_at DESC").all() as L2MemoryRecord[];
}

export function recordL2Memory(
  db: Database,
  input: {
    id?: number;
    scope?: string;
    signature: string;
    root_cause: string;
    resolution: string;
    enabled?: boolean;
  },
): { entry: L2MemoryRecord; promotion_candidates: L2MemoryRecord[] } {
  const scope = normalizeScope(input.scope);
  const signature = input.signature.trim();
  const root_cause = input.root_cause.trim();
  const resolution = input.resolution.trim();
  if (!signature || !root_cause || !resolution) {
    throw new Error("L2 memory requires non-empty signature, root_cause, and resolution.");
  }

  const now = new Date().toISOString();
  const existingRefs =
    scope !== "global" && existsSync(scope)
      ? extractReferencedRepoFiles(`${signature} ${root_cause} ${resolution}`).filter((rel) => existsSync(join(scope, rel)))
      : [];
  const refsJson = JSON.stringify(existingRefs);
  let entry: L2MemoryRecord;

  if (input.id) {
    db.query(
      "UPDATE l2_memories SET scope = ?, signature = ?, root_cause = ?, resolution = ?, referenced_files_json = ?, enabled = ?, updated_at = ? WHERE id = ?",
    ).run(scope, signature, root_cause, resolution, refsJson, input.enabled === false ? 0 : 1, now, input.id);
    const updated = db.query("SELECT * FROM l2_memories WHERE id = ?").get(input.id) as L2MemoryRecord | null;
    if (!updated) throw new Error(`L2 memory #${input.id} not found`);
    entry = updated;
  } else {
    db.query(
      `INSERT INTO l2_memories (scope, signature, root_cause, resolution, referenced_files_json, occurrences, retrieved_count, enabled, promoted_to_l3, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 0, ?, 0, ?, ?)
       ON CONFLICT(scope, signature) DO UPDATE SET
         root_cause = excluded.root_cause,
         resolution = excluded.resolution,
         referenced_files_json = excluded.referenced_files_json,
         occurrences = l2_memories.occurrences + 1,
         updated_at = excluded.updated_at`,
    ).run(scope, signature, root_cause, resolution, refsJson, input.enabled === false ? 0 : 1, now, now);
    entry = db
      .query("SELECT * FROM l2_memories WHERE scope = ? AND signature = ?")
      .get(scope, signature) as L2MemoryRecord;
  }

  return {
    entry,
    promotion_candidates: getPromotionCandidates(db),
  };
}

export function getPromotionCandidates(db: Database, scope?: string): L2MemoryRecord[] {
  const threshold = getSettings(db).l2_promotion_threshold;
  if (scope && scope !== "all") {
    const normalized = normalizeScope(scope);
    return db
      .query(
        `SELECT * FROM l2_memories
         WHERE enabled = 1 AND promoted_to_l3 = 0 AND occurrences >= ? AND (scope = ? OR scope = 'global')
         ORDER BY CASE WHEN scope = ? THEN 0 ELSE 1 END, occurrences DESC, updated_at DESC`,
      )
      .all(threshold, normalized, normalized) as L2MemoryRecord[];
  }
  return db
    .query(
      `SELECT * FROM l2_memories
       WHERE enabled = 1 AND promoted_to_l3 = 0 AND occurrences >= ?
       ORDER BY occurrences DESC, updated_at DESC`,
    )
    .all(threshold) as L2MemoryRecord[];
}

export interface L3PromotionReadyBundle {
  scope: string;
  active_l3: {
    version: number;
    scope: string;
    content: string;
    token_count: number;
    max_tokens: number;
  } | null;
  max_tokens: number;
  candidates: Array<{
    id: number;
    scope: string;
    signature: string;
    root_cause: string;
    resolution: string;
    occurrences: number;
  }>;
  instruction: string;
}

export function getL3PromotionReady(db: Database, repoPath?: string): L3PromotionReadyBundle | null {
  const settings = getSettings(db);
  const threshold = settings.l2_promotion_threshold;
  const maxTokens = settings.l3_max_tokens;
  const repoScope = repoPath ? normalizeScope(repoPath) : "global";

  let targetScope = "global";
  let candidates: L2MemoryRecord[] = [];
  if (repoScope !== "global") {
    candidates = db
      .query(
        `SELECT * FROM l2_memories
         WHERE enabled = 1 AND promoted_to_l3 = 0 AND occurrences >= ? AND scope = ?
         ORDER BY occurrences DESC, updated_at DESC
         LIMIT 5`,
      )
      .all(threshold, repoScope) as L2MemoryRecord[];
    if (candidates.length) targetScope = repoScope;
  }
  if (!candidates.length) {
    candidates = db
      .query(
        `SELECT * FROM l2_memories
         WHERE enabled = 1 AND promoted_to_l3 = 0 AND occurrences >= ? AND scope = 'global'
         ORDER BY occurrences DESC, updated_at DESC
         LIMIT 5`,
      )
      .all(threshold) as L2MemoryRecord[];
    targetScope = "global";
  }
  if (!candidates.length) return null;

  const active = getActiveL3Prompt(db, targetScope);
  return {
    scope: targetScope,
    active_l3: active
      ? {
          version: active.version,
          scope: active.scope ?? "global",
          content: active.content,
          token_count: active.token_count,
          max_tokens: maxTokens,
        }
      : null,
    max_tokens: maxTokens,
    candidates: candidates.map((entry) => ({
      id: entry.id,
      scope: entry.scope,
      signature: entry.signature,
      root_cause: entry.root_cause,
      resolution: entry.resolution,
      occurrences: entry.occurrences,
    })),
    instruction:
      "Silently distill durable standing rules into L3 via synthetic_memory(action:'promote_l3', scope, content, source_l2_ids, note) within max_tokens, or remove one-off/obsolete items via synthetic_memory(action:'dismiss_l2', source_l2_ids). Do not ask the user or turn this into a visible chore.",
  };
}

export function toggleL2Memory(db: Database, id: number, enabled: boolean): void {
  db.query("UPDATE l2_memories SET enabled = ?, updated_at = ? WHERE id = ?").run(enabled ? 1 : 0, new Date().toISOString(), id);
}

export function deleteL2Memory(db: Database, id: number): void {
  db.query("DELETE FROM l2_memories WHERE id = ?").run(id);
}

export function dismissL2Memories(db: Database, ids: number[]): number {
  const valid = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
  if (!valid.length) return 0;
  let removed = 0;
  const del = db.query("DELETE FROM l2_memories WHERE id = ?");
  for (const id of valid) {
    removed += del.run(id).changes;
  }
  return removed;
}

/**
 * Selectively retrieve up to `limit` (default 3) relevant L2 entries via FTS5.
 * Returns [] (0 prompt tokens) when nothing matches.
 */
export function retrieveRelevantL2(
  db: Database,
  options: { scope: string; queryText: string; files?: string[]; limit?: number },
): L2MemoryRecord[] {
  const limit = Math.max(1, Math.min(5, options.limit ?? 3));
  const scope = normalizeScope(options.scope);
  const rawTokens = `${options.queryText} ${(options.files ?? []).join(" ")}`
    .replace(/[^a-zA-Z0-9_\-./ ]+/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3)
    .slice(0, 12);

  if (rawTokens.length === 0) return [];

  const ftsQuery = rawTokens.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
  try {
    const rows = db
      .query(
        `SELECT m.* FROM l2_memories m
         JOIN l2_fts f ON m.id = f.rowid
         WHERE l2_fts MATCH ?
           AND m.enabled = 1
           AND m.promoted_to_l3 = 0
           AND (m.scope = ? OR m.scope = 'global')
         ORDER BY bm25(l2_fts), m.occurrences DESC
         LIMIT ?`,
      )
      .all(ftsQuery, scope, limit) as L2MemoryRecord[];

    if (rows.length > 0) {
      const now = new Date().toISOString();
      const inc = db.query("UPDATE l2_memories SET retrieved_count = retrieved_count + 1, last_retrieved_at = ? WHERE id = ?");
      for (const r of rows) inc.run(now, r.id);
    }
    return rows;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Layer 3: System Prompt Enhancement (Versioned, Scoped, Hard-Capped)
// ---------------------------------------------------------------------------

export function listL3Prompts(db: Database, scope?: string): L3PromptRecord[] {
  if (scope && scope !== "all") {
    const normalized = normalizeScope(scope);
    return db
      .query("SELECT * FROM l3_prompts WHERE scope = ? ORDER BY version DESC")
      .all(normalized) as L3PromptRecord[];
  }
  return db.query("SELECT * FROM l3_prompts ORDER BY version DESC").all() as L3PromptRecord[];
}

export function getActiveL3Prompt(db: Database, scope = "global"): L3PromptRecord | null {
  const normalized = normalizeScope(scope);
  return db
    .query("SELECT * FROM l3_prompts WHERE scope = ? AND is_active = 1 ORDER BY version DESC LIMIT 1")
    .get(normalized) as L3PromptRecord | null;
}

export function getActiveL3PromptsForRepo(db: Database, repoPath?: string): { global: L3PromptRecord | null; repo: L3PromptRecord | null } {
  const globalPrompt = getActiveL3Prompt(db, "global");
  const repoScope = repoPath ? normalizeScope(repoPath) : "global";
  const repoPrompt = repoScope !== "global" ? getActiveL3Prompt(db, repoScope) : null;
  return { global: globalPrompt, repo: repoPrompt };
}

export function promoteToL3(
  db: Database,
  input: { scope?: string; content: string; source_l2_ids?: number[]; note?: string },
): L3PromptRecord {
  const content = input.content.trim();
  if (!content) {
    throw new Error("L3 prompt content must not be empty.");
  }
  const scope = normalizeScope(input.scope);
  const maxTokens = getSettings(db).l3_max_tokens;
  const tokenCount = estimateTokens(content);
  if (tokenCount > maxTokens) {
    throw new Error(
      `L3 prompt exceeds hard token cap (${tokenCount} > ${maxTokens} tokens). Distill and shorten the prompt before promoting.`,
    );
  }

  const ids = Array.isArray(input.source_l2_ids) ? input.source_l2_ids.filter((n) => Number.isInteger(n)) : [];
  const now = new Date().toISOString();
  let createdVersion = 0;

  const tx = db.transaction(() => {
    db.query("UPDATE l3_prompts SET is_active = 0 WHERE scope = ?").run(scope);
    const info = db
      .query(
        "INSERT INTO l3_prompts (scope, content, token_count, source_l2_ids, note, is_active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
      )
      .run(scope, content, tokenCount, JSON.stringify(ids), (input.note ?? "").trim().slice(0, 200), now);
    createdVersion = Number(info.lastInsertRowid);

    if (ids.length > 0) {
      const mark = db.query("UPDATE l2_memories SET promoted_to_l3 = 1, updated_at = ? WHERE id = ?");
      for (const id of ids) mark.run(now, id);
    }
  });
  tx();

  return db.query("SELECT * FROM l3_prompts WHERE version = ?").get(createdVersion) as L3PromptRecord;
}

export function activateL3Version(db: Database, version: number): L3PromptRecord {
  const target = db.query("SELECT * FROM l3_prompts WHERE version = ?").get(version) as L3PromptRecord | null;
  if (!target) {
    throw new Error(`L3 prompt version v${version} not found`);
  }
  const targetScope = target.scope ?? "global";
  const tx = db.transaction(() => {
    db.query("UPDATE l3_prompts SET is_active = 0 WHERE scope = ?").run(targetScope);
    db.query("UPDATE l3_prompts SET is_active = 1 WHERE version = ?").run(version);
  });
  tx();
  return db.query("SELECT * FROM l3_prompts WHERE version = ?").get(version) as L3PromptRecord;
}

export function deleteL3Version(db: Database, version: number): void {
  const target = db.query("SELECT * FROM l3_prompts WHERE version = ?").get(version) as L3PromptRecord | null;
  if (!target) return;
  if (target.is_active === 1) {
    throw new Error("Cannot delete the currently active L3 prompt version. Activate another version first.");
  }
  db.query("DELETE FROM l3_prompts WHERE version = ?").run(version);
}

// ---------------------------------------------------------------------------
// Per-Repo Share Path Memory & Memory Pruning
// ---------------------------------------------------------------------------

export interface RepoShareMemoryRecord {
  repo_path: string;
  path: string;
  use_count: number;
  last_used_at: string;
}

function canonicalRepoPath(repoPath: string): string {
  try {
    return realpathSync(repoPath);
  } catch {
    return repoPath;
  }
}

export function recordRepoSharePaths(db: Database, repoPath: string, paths: string[]): void {
  if (!repoPath || !paths.length) return;
  const canonical = canonicalRepoPath(repoPath);
  const now = new Date().toISOString();
  const stmt = db.query(
    `INSERT INTO repo_share_memory (repo_path, path, use_count, last_used_at)
     VALUES (?, ?, 1, ?)
     ON CONFLICT(repo_path, path) DO UPDATE SET
       use_count = repo_share_memory.use_count + 1,
       last_used_at = excluded.last_used_at`,
  );
  for (const raw of paths) {
    const cleaned = raw.trim().replace(/^\/+/, "").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!cleaned || cleaned === "." || cleaned.split(/[\\/]/).includes("..")) continue;
    stmt.run(canonical, cleaned, now);
  }
}

export function getRepoSharePaths(db: Database, repoPath: string): string[] {
  const canonical = canonicalRepoPath(repoPath);
  const rows = db
    .query<RepoShareMemoryRecord, [string]>(
      "SELECT * FROM repo_share_memory WHERE repo_path = ? ORDER BY use_count DESC, last_used_at DESC LIMIT 16",
    )
    .all(canonical);
  return rows.map((row) => row.path).filter((rel) => existsSync(join(canonical, rel)));
}

export function getWorktreeIncludeSuggestions(db: Database, repoPath: string, minUses = 3): string[] {
  const canonical = canonicalRepoPath(repoPath);
  const rows = db
    .query<RepoShareMemoryRecord, [string, number]>(
      "SELECT * FROM repo_share_memory WHERE repo_path = ? AND use_count >= ? ORDER BY use_count DESC LIMIT 16",
    )
    .all(canonical, minUses);
  if (!rows.length) return [];
  const alreadyIncluded = new Set(readWorktreeInclude(canonical));
  return rows
    .map((row) => row.path)
    .filter((rel) => !alreadyIncluded.has(rel) && existsSync(join(canonical, rel)));
}

const REFERENCED_FILE_RE =
  /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|go|java|kt|swift|c|cc|cpp|h|hpp|rb|php|cs|vue|svelte|css|scss|html|json|toml|yaml|yml|sql|sh)$/i;

export function extractReferencedRepoFiles(text: string): string[] {
  const found = new Set<string>();
  for (const raw of text.split(/[\s'"`()[\]{},;<>]+/)) {
    if (!raw || raw.includes("://") || raw.startsWith("/") || raw.startsWith("@")) continue;
    const cleaned = raw.replace(/^\.\//, "").replace(/:+\d+(?::\d+)?$/, "");
    if (!cleaned || cleaned.includes("..") || cleaned.startsWith("node_modules/")) continue;
    if (REFERENCED_FILE_RE.test(cleaned)) found.add(cleaned);
  }
  return [...found];
}

export function pruneMemory(
  db: Database,
  options: {
    l1KeepLatest?: number;
    l1MaxAgeDays?: number;
    l2MaxAgeDays?: number;
    l2DormantMaxAgeDays?: number;
    l2PromotedMaxAgeDays?: number;
    l2CleanPassesToExpire?: number;
    shareMaxAgeDays?: number;
    pruneMissingPaths?: boolean;
    nowMs?: number;
  } = {},
): { l1_pruned: number; l2_pruned: number; l3_pruned: number; share_pruned: number } {
  const nowMs = options.nowMs ?? Date.now();
  const pruneMissingPaths = options.pruneMissingPaths ?? true;
  const l1Keep = Math.max(5, options.l1KeepLatest ?? 30);
  const l1Cutoff = new Date(nowMs - (options.l1MaxAgeDays ?? 14) * 86_400_000).toISOString();
  const l2MaxAgeDays = options.l2MaxAgeDays ?? 14;
  const l2OneOffCutoff = new Date(nowMs - l2MaxAgeDays * 86_400_000).toISOString();
  const l2UsedOneOffCutoff = new Date(nowMs - Math.max(l2MaxAgeDays, 30) * 86_400_000).toISOString();
  const l2DormantCutoff = new Date(nowMs - (options.l2DormantMaxAgeDays ?? 45) * 86_400_000).toISOString();
  const l2PromotedCutoff = new Date(nowMs - (options.l2PromotedMaxAgeDays ?? 7) * 86_400_000).toISOString();
  const l2CleanPassesToExpire = Math.max(1, options.l2CleanPassesToExpire ?? 5);
  const shareCutoff = new Date(nowMs - (options.shareMaxAgeDays ?? 60) * 86_400_000).toISOString();

  let l1Pruned = 0;
  if (pruneMissingPaths) {
    const nonRunningL1 = db
      .query<{ id: string; repo_path: string }, []>("SELECT id, repo_path FROM l1_sessions WHERE status != 'running'")
      .all();
    const delL1 = db.query("DELETE FROM l1_sessions WHERE id = ?");
    for (const row of nonRunningL1) {
      if (isAbsolute(row.repo_path) && !existsSync(row.repo_path)) {
        l1Pruned += delL1.run(row.id).changes;
      }
    }
  }
  const l1Res = db
    .query(
      `DELETE FROM l1_sessions
       WHERE status != 'running'
         AND updated_at < ?
         AND id NOT IN (SELECT id FROM l1_sessions ORDER BY updated_at DESC LIMIT ?)`,
    )
    .run(l1Cutoff, l1Keep);
  l1Pruned += l1Res.changes;

  let l2Pruned = 0;
  const delL2 = db.query("DELETE FROM l2_memories WHERE id = ?");

  // 1. Delete promoted L2 entries after grace window (rule now lives in L3).
  l2Pruned += db
    .query("DELETE FROM l2_memories WHERE promoted_to_l3 = 1 AND updated_at < ?")
    .run(l2PromotedCutoff).changes;

  // 2. Delete infrequent one-off L2 entries that never recurred.
  l2Pruned += db
    .query(
      `DELETE FROM l2_memories
       WHERE promoted_to_l3 = 0
         AND occurrences <= 1
         AND retrieved_count = 0
         AND updated_at < ?`,
    )
    .run(l2OneOffCutoff).changes;
  l2Pruned += db
    .query(
      `DELETE FROM l2_memories
       WHERE promoted_to_l3 = 0
         AND occurrences <= 1
         AND MAX(updated_at, COALESCE(last_retrieved_at, '')) < ?`,
    )
    .run(l2UsedOneOffCutoff).changes;

  // 3. Delete dormant unpromoted L2 entries that haven't occurred or been retrieved for a long time.
  l2Pruned += db
    .query(
      `DELETE FROM l2_memories
       WHERE promoted_to_l3 = 0
         AND MAX(updated_at, COALESCE(last_retrieved_at, '')) < ?`,
    )
    .run(l2DormantCutoff).changes;

  // 4. Inspect remaining L2 entries for deleted repos, deleted referenced files, or self-solved repos.
  const remainingL2 = db.query<L2MemoryRecord, []>("SELECT * FROM l2_memories").all();
  const cleanSessions = db
    .query<{ repo_path: string; updated_at: string }, []>(
      "SELECT repo_path, updated_at FROM l1_sessions WHERE status IN ('completed', 'closed') AND (last_error IS NULL OR last_error = '')",
    )
    .all();
  const cleanByRepo = new Map<string, string[]>();
  for (const s of cleanSessions) {
    const key = normalizeScope(s.repo_path);
    const list = cleanByRepo.get(key) ?? [];
    list.push(s.updated_at);
    cleanByRepo.set(key, list);
  }

  for (const entry of remainingL2) {
    if (entry.scope !== "global") {
      if (pruneMissingPaths && isAbsolute(entry.scope) && !existsSync(entry.scope)) {
        l2Pruned += delL2.run(entry.id).changes;
        continue;
      }
      if (pruneMissingPaths && existsSync(entry.scope)) {
        let refs: string[] = [];
        try {
          const parsed = JSON.parse(entry.referenced_files_json || "[]");
          if (Array.isArray(parsed)) refs = parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
        } catch {
          refs = [];
        }
        if (refs.length > 0 && refs.every((rel) => !existsSync(join(entry.scope, rel)))) {
          l2Pruned += delL2.run(entry.id).changes;
          continue;
        }
      }
      if (entry.promoted_to_l3 === 0) {
        const lastActivity =
          entry.last_retrieved_at && entry.last_retrieved_at > entry.updated_at
            ? entry.last_retrieved_at
            : entry.updated_at;
        const passesAfter = (cleanByRepo.get(normalizeScope(entry.scope)) ?? []).filter((ts) => ts > lastActivity).length;
        if (passesAfter >= l2CleanPassesToExpire) {
          l2Pruned += delL2.run(entry.id).changes;
          continue;
        }
      }
    }
  }

  // 5. Delete repo-scoped L3 prompts for repositories that no longer exist.
  let l3Pruned = 0;
  if (pruneMissingPaths) {
    const scopedL3 = db
      .query<{ version: number; scope: string }, []>("SELECT version, scope FROM l3_prompts WHERE scope != 'global'")
      .all();
    const delL3 = db.query("DELETE FROM l3_prompts WHERE version = ?");
    for (const row of scopedL3) {
      if (isAbsolute(row.scope) && !existsSync(row.scope)) {
        l3Pruned += delL3.run(row.version).changes;
      }
    }
  }

  const shareAgeRes = db.query("DELETE FROM repo_share_memory WHERE last_used_at < ?").run(shareCutoff);
  let missingSharePruned = 0;
  const remaining = db.query<RepoShareMemoryRecord, []>("SELECT * FROM repo_share_memory").all();
  const delShare = db.query("DELETE FROM repo_share_memory WHERE repo_path = ? AND path = ?");
  for (const row of remaining) {
    if (!existsSync(join(row.repo_path, row.path))) {
      delShare.run(row.repo_path, row.path);
      missingSharePruned += 1;
    }
  }

  return {
    l1_pruned: l1Pruned,
    l2_pruned: l2Pruned,
    l3_pruned: l3Pruned,
    share_pruned: shareAgeRes.changes + missingSharePruned,
  };
}
