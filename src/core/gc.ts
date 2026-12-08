import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitWorktreeEnvironment, runGit } from "./agent-tools.ts";
import { getDataDir } from "./paths.ts";
import { readOwnerMarker, removeOwnerMarker, worktreeRoot } from "./worktree-owner.ts";

export const WORKTREE_ORPHAN_MS = 3_600_000;
export const ARTIFACT_RETENTION_MS = 7 * 24 * 3_600_000;

export interface GcReport {
  worktrees_removed: number;
  branches_deleted: number;
  artifacts_pruned: number;
  bytes_freed: number;
}

interface LiveSession {
  id: string;
  repo_path: string;
}

function folderSize(path: string): number {
  let total = 0;
  let entries;
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = join(path, entry.name);
    try {
      if (entry.isDirectory()) total += folderSize(full);
      else total += statSync(full).size;
    } catch {}
  }
  return total;
}

function pruneArtifacts(root: string, olderThanMs: number, now: number, report: GcReport): void {
  if (!existsSync(root)) return;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      pruneArtifacts(full, olderThanMs, now, report);
      try {
        if (!readdirSync(full).length) rmSync(full, { recursive: true, force: true });
      } catch {}
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      const stat = statSync(full);
      if (now - stat.mtimeMs < olderThanMs) continue;
      report.artifacts_pruned += 1;
      report.bytes_freed += stat.size;
      rmSync(full, { force: true });
    } catch {}
  }
}

function pruneStaleMarkers(root: string): void {
  const markers = join(root, ".owners");
  if (!existsSync(markers)) return;
  let entries;
  try {
    entries = readdirSync(markers);
  } catch {
    return;
  }
  for (const file of entries) {
    if (!file.endsWith(".json")) continue;
    if (existsSync(join(root, file.slice(0, -".json".length)))) continue;
    removeOwnerMarker(file.slice(0, -".json".length));
  }
}

export async function sweepOrphans(db: Database, env: NodeJS.ProcessEnv = process.env, now = Date.now()): Promise<GcReport> {
  const report: GcReport = { worktrees_removed: 0, branches_deleted: 0, artifacts_pruned: 0, bytes_freed: 0 };
  const live = db.query<LiveSession, []>("SELECT id, repo_path FROM l1_sessions WHERE use_worktree = 1 AND status != 'closed'").all();
  const liveShorts = new Set(live.map((session) => session.id.slice(0, 8)));

  const root = worktreeRoot();
  const dataDir = getDataDir(env);
  if (existsSync(root)) {
    for (const name of readdirSync(root)) {
      if (name.startsWith(".")) continue;
      if (liveShorts.has(name)) continue;
      const path = join(root, name);
      const owner = readOwnerMarker(name);
      if (owner && owner.data_dir !== dataDir) continue;
      let mtimeMs: number;
      try {
        mtimeMs = statSync(path).mtimeMs;
      } catch {
        removeOwnerMarker(name);
        continue;
      }
      if (now - mtimeMs < WORKTREE_ORPHAN_MS) continue;
      report.bytes_freed += folderSize(path);
      try {
        rmSync(path, { recursive: true, force: true });
        report.worktrees_removed += 1;
        removeOwnerMarker(name);
      } catch {}
    }
    pruneStaleMarkers(root);
  }

  const repos = [...new Set([
    ...live.map((session) => session.repo_path),
    ...db.query<{ repo_path: string }, []>("SELECT DISTINCT repo_path FROM l1_sessions WHERE use_worktree = 1").all().map((row) => row.repo_path),
  ])];
  const options = { env: gitWorktreeEnvironment(), timeout: 10_000 };
  for (const repo of repos) {
    if (!repo || !existsSync(repo)) continue;
    try {
      await runGit(repo, ["worktree", "prune"], options);
      const branches = await runGit(repo, ["branch", "--list", "synthetic-mcp/*", "--format=%(refname:short)"], options);
      if (branches.exitCode !== 0) continue;
      for (const branch of branches.stdout.split("\n").map((line) => line.trim()).filter(Boolean)) {
        const short = branch.slice("synthetic-mcp/".length);
        if (liveShorts.has(short)) continue;
        const deleted = await runGit(repo, ["branch", "-D", branch], options);
        if (deleted.exitCode === 0) report.branches_deleted += 1;
      }
    } catch {}
  }

  pruneArtifacts(join(dataDir, "fanout-tools"), ARTIFACT_RETENTION_MS, now, report);
  pruneArtifacts(join(dataDir, "fanout"), ARTIFACT_RETENTION_MS, now, report);
  return report;
}
