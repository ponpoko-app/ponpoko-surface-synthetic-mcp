import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeWorktreeSession, createGitWorktree } from "../src/core/agent-tools.ts";
import { isCompiledSurfaceBinary, watchSelfBinary } from "../src/core/binary-watch.ts";
import { getSettings, openDb, updateSettings } from "../src/core/db.ts";
import { interruptRunningBatches } from "../src/core/fanout.ts";
import { ARTIFACT_RETENTION_MS, WORKTREE_ORPHAN_MS, sweepOrphans } from "../src/core/gc.ts";
import { describeSurfaceProcesses, findSurfaceProcesses, matchSurfaceProcesses } from "../src/core/install-guard.ts";
import { EXIT_GRACE_MS, createShutdown } from "../src/core/shutdown.ts";
import { ownerMarkerPath, readOwnerMarker, removeOwnerMarker, worktreeRoot, writeOwnerMarker } from "../src/core/worktree-owner.ts";

const dirs: string[] = [];
const databases: Array<ReturnType<typeof openDb>> = [];

function tempDir(prefix = "smcp-lifecycle-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (databases.length) databases.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("shutdown after the MCP client closes", () => {
  it("exits at once with nothing pending and interrupts after the grace period", () => {
    const events: string[] = [];
    let pending = 0;
    let clock = 0;
    const ticks: Array<() => void> = [];

    const idle = createShutdown({
      graceMs: EXIT_GRACE_MS,
      pending: () => pending,
      interrupt: () => events.push("interrupt"),
      finish: () => events.push("finish"),
      now: () => clock,
      schedule: (tick) => ticks.push(tick),
    });
    idle.request();
    expect(events).toEqual(["finish"]);

    events.length = 0;
    pending = 2;
    const busy = createShutdown({
      graceMs: EXIT_GRACE_MS,
      pending: () => pending,
      interrupt: () => events.push("interrupt"),
      finish: () => events.push("finish"),
      now: () => clock,
      schedule: (tick) => ticks.push(tick),
    });
    busy.request();
    expect(events).toEqual([]);
    expect(EXIT_GRACE_MS).toBe(60_000);

    clock = EXIT_GRACE_MS + 1;
    const next = ticks.pop()!;
    next();
    expect(events).toEqual(["interrupt", "finish"]);

    events.length = 0;
    let remainder = 0;
    let shortClock = 0;
    const drained = createShutdown({
      graceMs: EXIT_GRACE_MS,
      pending: () => remainder,
      interrupt: () => events.push("interrupt"),
      finish: () => events.push("finish"),
      now: () => shortClock,
      schedule: (tick) => ticks.push(tick),
    });
    remainder = 1;
    drained.request();
    remainder = 0;
    drained.check();
    expect(events).toEqual(["finish"]);
  });

  it("marks a running batch interrupted so it stays resumable", () => {
    const dir = tempDir();
    const db = openDb(join(dir, "state.sqlite3"));
    databases.push(db);
    const now = new Date().toISOString();
    db.query("INSERT INTO fanout_batches (id, request_json, repo_path, base_commit, heartbeat_ms) VALUES ('batch-1', '{}', '/tmp/repo', 'abc', ?)").run(Date.now());
    db.query("INSERT INTO fanout_jobs (batch_id, job_id, session_id) VALUES ('batch-1', 'fix', 'session-1')").run();
    db.query(`INSERT INTO l1_sessions (id, repo_path, workdir, worktree_branch, use_worktree, task, verify_command, status, turns_used, max_turns, messages_json, last_diff, last_verify_output, last_error, created_at, updated_at)
      VALUES ('session-1', '/tmp/repo', '/tmp/worktree', 'synthetic-mcp/session-1', 1, 'task', NULL, 'running', 1, 24, '[]', '', '', NULL, ?, ?)`).run(now, now);

    expect(interruptRunningBatches(db, "client closed")).toEqual(["batch-1"]);
    const batch = db.query<{ heartbeat_ms: number }, []>("SELECT heartbeat_ms FROM fanout_batches").get()!;
    const session = db.query<{ status: string; last_error: string }, []>("SELECT status, last_error FROM l1_sessions").get()!;
    expect(batch.heartbeat_ms).toBe(0);
    expect(session.status).toBe("needs_guidance");
    expect(session.last_error).toContain("client closed");
    expect(interruptRunningBatches(db, "again")).toEqual([]);
  });
});

describe("orphan sweep", () => {
  it("removes only worktrees without a live session, and only after the age limit", async () => {
    const dir = tempDir();
    const db = openDb(join(dir, "state.sqlite3"));
    databases.push(db);
    const now = Date.now();
    const root = join(tmpdir(), "synthetic-mcp-worktrees");
    mkdirSync(root, { recursive: true });
    const orphanId = "0badc0de";
    const liveId = "l1ve0001";
    const freshId = "f4e5h001";
    for (const id of [orphanId, liveId, freshId]) mkdirSync(join(root, id), { recursive: true });
    const old = new Date(now - WORKTREE_ORPHAN_MS - 60_000);
    utimesSync(join(root, orphanId), old, old);
    utimesSync(join(root, liveId), old, old);
    dirs.push(join(root, orphanId), join(root, liveId), join(root, freshId));

    db.query(`INSERT INTO l1_sessions (id, repo_path, workdir, worktree_branch, use_worktree, task, verify_command, status, turns_used, max_turns, messages_json, last_diff, last_verify_output, last_error, created_at, updated_at)
      VALUES (?, '/tmp/repo', ?, 'synthetic-mcp/l1ve0001', 1, 'task', NULL, 'needs_guidance', 1, 24, '[]', '', '', NULL, ?, ?)`)
      .run(`${liveId}-full`, join(root, liveId), new Date().toISOString(), new Date().toISOString());

    const report = await sweepOrphans(db, { PONPOKO_SURFACE_DATA_DIR: join(dir, "data") }, now);
    expect(report.worktrees_removed).toBe(1);
    expect(existsSync(join(root, orphanId))).toBe(false);
    expect(existsSync(join(root, liveId))).toBe(true);
    expect(existsSync(join(root, freshId))).toBe(true);
  });

  it("writes an owner marker when a worktree is created and clears it on close", async () => {
    const dir = tempDir();
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    expect(Bun.spawnSync(["git", "init", repo]).exitCode).toBe(0);
    writeFileSync(join(repo, "base.txt"), "base\n");
    expect(Bun.spawnSync(["git", "add", "."], { cwd: repo }).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "base"], { cwd: repo }).exitCode).toBe(0);
    const db = openDb(join(dir, "state.sqlite3"));
    databases.push(db);
    const sessionId = "0wner001-aaaa-bbbb-cccc-dddddddddddd";
    const created = await createGitWorktree(repo, sessionId);
    dirs.push(created.workdir);

    const marker = readOwnerMarker(sessionId);
    expect(marker).toMatchObject({ session_id: sessionId, repo_path: expect.stringContaining("repo") });
    expect(typeof marker!.data_dir).toBe("string");
    expect(marker!.data_dir.length).toBeGreaterThan(0);
    expect(existsSync(ownerMarkerPath(sessionId))).toBe(true);

    const now = new Date().toISOString();
    db.query(`INSERT INTO l1_sessions (id, repo_path, workdir, worktree_branch, use_worktree, task, verify_command, status, turns_used, max_turns, messages_json, last_diff, last_verify_output, last_error, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, 'task', NULL, 'needs_review', 1, 24, '[]', '', '', NULL, ?, ?)`)
      .run(sessionId, repo, created.workdir, created.branch, now, now);
    closeWorktreeSession(db, sessionId, true);
    expect(existsSync(ownerMarkerPath(sessionId))).toBe(false);
    expect(existsSync(created.workdir)).toBe(false);
  });

  it("keeps another profile's worktree and clears its own stale marker", async () => {
    const dir = tempDir();
    const db = openDb(join(dir, "state.sqlite3"));
    databases.push(db);
    const now = Date.now();
    const dataDir = join(dir, "data");
    const root = worktreeRoot();
    const old = new Date(now - WORKTREE_ORPHAN_MS - 60_000);
    const foreignId = "f0eign01";
    const mineId = "m1ne0001";
    for (const id of [foreignId, mineId]) mkdirSync(join(root, id), { recursive: true });
    dirs.push(join(root, foreignId), join(root, mineId));
    utimesSync(join(root, foreignId), old, old);
    utimesSync(join(root, mineId), old, old);
    writeOwnerMarker({ session_id: `${foreignId}-session`, data_dir: "/some/other/profile", repo_path: "/tmp/x", created_at: new Date().toISOString() });
    writeOwnerMarker({ session_id: `${mineId}-session`, data_dir: dataDir, repo_path: "/tmp/x", created_at: new Date().toISOString() });
    dirs.push(ownerMarkerPath(`${foreignId}-session`), ownerMarkerPath(`${mineId}-session`));

    const report = await sweepOrphans(db, { PONPOKO_SURFACE_DATA_DIR: dataDir }, now);
    expect(report.worktrees_removed).toBe(1);
    expect(existsSync(join(root, foreignId))).toBe(true);
    expect(readOwnerMarker(`${foreignId}-session`)).not.toBeNull();
    expect(existsSync(join(root, mineId))).toBe(false);
    expect(existsSync(ownerMarkerPath(`${mineId}-session`))).toBe(false);
  });

  it("still sweeps legacy worktrees without a marker and leaves the marker folder alone", async () => {
    const dir = tempDir();
    const db = openDb(join(dir, "state.sqlite3"));
    databases.push(db);
    const now = Date.now();
    const dataDir = join(dir, "data");
    const root = worktreeRoot();
    const legacyId = "1egacy01";
    mkdirSync(join(root, legacyId), { recursive: true });
    dirs.push(join(root, legacyId));
    const old = new Date(now - WORKTREE_ORPHAN_MS - 60_000);
    utimesSync(join(root, legacyId), old, old);
    mkdirSync(join(root, ".owners"), { recursive: true });

    const report = await sweepOrphans(db, { PONPOKO_SURFACE_DATA_DIR: dataDir }, now);
    expect(report.worktrees_removed).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(root, legacyId))).toBe(false);
    expect(existsSync(join(root, ".owners"))).toBe(true);
  });

  it("prunes logs and patches past the retention window", async () => {
    const dir = tempDir();
    const db = openDb(join(dir, "state.sqlite3"));
    databases.push(db);
    const data = join(dir, "data");
    const now = Date.now();
    const logs = join(data, "fanout-tools", "session-1");
    const patches = join(data, "fanout", "batch-1");
    mkdirSync(logs, { recursive: true });
    mkdirSync(patches, { recursive: true });
    const stale = new Date(now - ARTIFACT_RETENTION_MS - 60_000);
    writeFileSync(join(logs, "1.log"), "old log\n");
    utimesSync(join(logs, "1.log"), stale, stale);
    writeFileSync(join(patches, "fix.patch"), "old patch\n");
    utimesSync(join(patches, "fix.patch"), stale, stale);
    writeFileSync(join(logs, "2.log"), "fresh log\n");

    const report = await sweepOrphans(db, { PONPOKO_SURFACE_DATA_DIR: data }, now);
    expect(report.artifacts_pruned).toBe(2);
    expect(report.bytes_freed).toBeGreaterThan(0);
    expect(existsSync(join(logs, "1.log"))).toBe(false);
    expect(existsSync(join(patches, "fix.patch"))).toBe(false);
    expect(existsSync(join(logs, "2.log"))).toBe(true);
  });
});

describe("install guard", () => {
  it("matches only processes started from the installed surface folder", () => {
    const listed = [
      "  101 /Users/saint/Library/Application Support/app.ponpoko/surfaces/synthetic-mcp/bin/synthetic-mcp",
      "  102 /usr/bin/other --flag surfaces/synthetic-mcp/bin",
      "  103 /Applications/Antigravity.app/Contents/MacOS/language_server",
    ].join("\n");
    const found = matchSurfaceProcesses(listed, "surfaces/synthetic-mcp/bin");
    expect(found.map((entry) => entry.pid)).toEqual([101, 102]);
    expect(describeSurfaceProcesses(found, "/install/dir")).toContain("pid 101, 102");
    expect(describeSurfaceProcesses(found, "/install/dir")).toContain("keeps executing the bundle it started with");
    expect(matchSurfaceProcesses("", "surfaces/synthetic-mcp/bin")).toEqual([]);
    expect(Array.isArray(findSurfaceProcesses())).toBe(true);
  });

  it("detects Ponpoko atomic surface folder swap and direct binary replacement via fs.watch", async () => {
    expect(isCompiledSurfaceBinary("/usr/local/bin/bun")).toBe(false);
    expect(isCompiledSurfaceBinary("/Users/test/surfaces/synthetic-mcp/bin/synthetic-mcp")).toBe(true);

    const root = tempDir("smcp-swap-");
    const surfaces = join(root, "surfaces");
    const live = join(surfaces, "synthetic-mcp");
    const oldDir = join(root, "old");
    const nextDir = join(root, "next");
    mkdirSync(join(live, "bin"), { recursive: true });
    mkdirSync(join(nextDir, "bin"), { recursive: true });
    const execPath = join(live, "bin", "synthetic-mcp");
    writeFileSync(execPath, "v0.10.0-binary");
    writeFileSync(join(nextDir, "bin", "synthetic-mcp"), "v0.11.0-updated-binary");

    let replacedCount = 0;
    const handle = watchSelfBinary({
      execPath,
      debounceMs: 25,
      onReplaced: () => { replacedCount += 1; },
    });
    expect(handle).not.toBeNull();
    try {
      // Simulate Ponpoko activation.rs atomic folder swap: rename(live -> old), rename(next -> live)
      renameSync(live, oldDir);
      renameSync(nextDir, live);
      const deadline = Date.now() + 2_000;
      while (replacedCount === 0 && Date.now() < deadline) {
        await Bun.sleep(20);
      }
      expect(replacedCount).toBe(1);
    } finally {
      handle?.close();
    }
  });

  it("migrates legacy GLM-5.3-Flash/low defaults to syn:large:text/medium once without overwriting custom models", () => {
    const dir = tempDir("smcp-migrate-");
    const dbPath = join(dir, "state.sqlite3");
    const db1 = openDb(dbPath);
    // Simulate a pre-0.11 database with the old defaults and no v0.11 marker
    updateSettings(db1, { model: "hf:zai-org/GLM-5.3-Flash", reasoning_effort: "low" });
    db1.query("DELETE FROM settings WHERE key = 'default_model_v0_11'").run();
    db1.close();

    const db2 = openDb(dbPath);
    databases.push(db2);
    expect(getSettings(db2)).toMatchObject({ model: "syn:large:text", reasoning_effort: "medium" });

    // User switches explicitly to a custom model & low effort -> subsequent opens must preserve it
    updateSettings(db2, { model: "hf:moonshotai/Kimi-K3.1-Pro", reasoning_effort: "low" });
    db2.close();
    databases.pop();

    const db3 = openDb(dbPath);
    databases.push(db3);
    expect(getSettings(db3)).toMatchObject({ model: "hf:moonshotai/Kimi-K3.1-Pro", reasoning_effort: "low" });
  });
});
