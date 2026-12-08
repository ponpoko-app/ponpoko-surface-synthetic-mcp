import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FANOUT_SESSION_BUDGET_MS, MAX_AGENT_TURNS } from "../src/core/agent.ts";
import { missingPathHint, parseWorkingTree, scheduleToolWaves, runShell, searchText } from "../src/core/agent-tools.ts";
import { discoverDependencyDirs } from "../src/core/agent-paths.ts";
import { checkedCommands, everyCheckPassed, lintTestFileQuality, normalizeVerifyErrorSignature, stopSymptom } from "../src/core/agent-guards.ts";
import { settleFinalState } from "../src/core/agent-report.ts";
import { parseFanoutPayload, validateFanoutPayload } from "../src/core/fanout-contract.ts";
import { normalizeAcceptanceCommand } from "../src/core/verification.ts";
import { clearApiKey, getAuthStatus, saveApiKey } from "../src/core/credentials.ts";
import { DEFAULT_SETTINGS, getSettings, getStatsSummary, liftCommandTimeoutDefault, liftSettingsToNewDefaults, listInvocations, openDb, recordInvocation, updateSettings } from "../src/core/db.ts";
import {
  activateL3Version,
  dismissL2Memories,
  getActiveL3Prompt,
  getActiveL3PromptsForRepo,
  listL1Sessions,
  listL2Memories,
  listL3Prompts,
  promoteToL3,
  pruneMemory,
  recordL2Memory,
  retrieveRelevantL2,
} from "../src/core/memory.ts";
import { buildSystemPrompt, buildWorkerInstructions } from "../src/core/agent-prompts.ts";
import { getMcpBinaryPath } from "../src/core/paths.ts";
import { budgetDiffForReview, chunkDiffForReview } from "../src/core/tools.ts";
import { MAX_FILE_DIFF_CAP } from "../src/core/review.ts";
import { SURFACE_VERSION } from "../src/core/version.ts";
import {
  DEFAULT_OUTPUT_TOKENS,
  MAX_OUTPUT_TOKENS,
  MIN_OUTPUT_TOKENS,
  MODEL_CALL_TIMEOUT_MS,
  assertModelAllowed,
} from "../src/core/synthetic.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "smcp-core-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("credentials & guardrails", () => {
  it("stores API key outside bundle with 0600 permissions and masks it", () => {
    const dir = makeTempDir();
    const env = { PONPOKO_SURFACE_DATA_DIR: dir };

    expect(getAuthStatus(env).configured).toBe(false);
    const saved = saveApiKey("test-key", env);
    expect(saved.configured).toBe(true);
    expect(saved.source).toBe("credentials_file");
    expect(saved.masked).toBe("••••");

    if (process.platform !== "win32") {
      const mode = statSync(saved.credentials_path).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const cleared = clearApiKey(env);
    expect(cleared.configured).toBe(false);
  });

  it("blocks fast:* and infinite:* models", () => {
    expect(() => assertModelAllowed("fast:syn:large:text", true)).toThrow(/2x quota/);
    expect(() => assertModelAllowed("infinite:small:vision", true)).toThrow(/disabled/);
    expect(() => assertModelAllowed("syn:large:text", true)).not.toThrow();
  });

  it("resolves installed MCP path when running under bun (not synthetic-mcp binary)", () => {
    const p = getMcpBinaryPath({});
    expect(p).toContain("app.ponpoko");
    expect(p).toContain("synthetic-mcp");
  });

  it("enforces runShell timeout and supports cross-OS searchText skipping Rust target and cache dirs", async () => {
    const dir = makeTempDir();
    await Bun.write(join(dir, "sample.txt"), "hello world\nsecond line\n");
    mkdirSync(join(dir, "app", "src-tauri", "target", "debug", "deps"), { recursive: true });
    mkdirSync(join(dir, "app", "src-tauri", "src"), { recursive: true });
    writeFileSync(join(dir, "app", "src-tauri", "target", "debug", "deps", "boa_engine.d"), "boa_engine Context::default\n");
    writeFileSync(join(dir, "app", "src-tauri", "src", "code_mode.rs"), "use boa_engine::Context;\n");

    expect(searchText(dir, "world")).toContain("sample.txt:1:");
    const hits = searchText(dir, "boa_engine");
    expect(hits).toContain("app/src-tauri/src/code_mode.rs:1:");
    expect(hits).not.toContain("target/debug/deps");

    const res = await runShell(dir, "sleep 2", 150);
    expect(res.code).toBe(124);
    expect(res.output).toContain("timed out");
  });
});

describe("execution ceilings", () => {
  it("keeps a long fan-out run alive and clamps settings to the same ceilings", () => {
    expect(MODEL_CALL_TIMEOUT_MS).toBe(300_000);
    expect(FANOUT_SESSION_BUDGET_MS).toBe(7_200_000);
    expect(MAX_AGENT_TURNS).toBe(500);
    expect(MAX_OUTPUT_TOKENS).toBe(65_536);
    expect(DEFAULT_OUTPUT_TOKENS).toBe(MAX_OUTPUT_TOKENS);
    const dir = makeTempDir();
    const db = openDb(join(dir, "ceilings.sqlite3"));
    try {
      expect(getSettings(db).agent_command_timeout_ms).toBe(300_000);
      expect(getSettings(db).agent_default_max_turns).toBe(MAX_AGENT_TURNS);
      updateSettings(db, { agent_command_timeout_ms: 10 * 3_600_000, agent_default_max_turns: 5_000, max_output_tokens: 1_000_000 });
      const raised = getSettings(db);
      expect(raised.agent_command_timeout_ms).toBe(1_800_000);
      expect(raised.agent_default_max_turns).toBe(MAX_AGENT_TURNS);
      expect(raised.max_output_tokens).toBe(MAX_OUTPUT_TOKENS);
      expect(getSettings(db).max_output_tokens).toBeGreaterThanOrEqual(MIN_OUTPUT_TOKENS);
    } finally {
      db.close();
    }
  });

  it("accepts hour-scale script timeouts and turn budgets, and rejects more", () => {
    const base = { action: "start", repo_path: "/tmp/repo", max_turns: MAX_AGENT_TURNS, jobs: [{ id: "job", kind: "script", command: "true", timeout_ms: 3_600_000 }] };
    const parsed = parseFanoutPayload(base) as { max_turns: number; jobs: Array<{ timeout_ms?: number }> };
    expect(parsed.max_turns).toBe(MAX_AGENT_TURNS);
    expect(parsed.jobs[0].timeout_ms).toBe(3_600_000);
    expect(() => parseFanoutPayload({ ...base, max_turns: MAX_AGENT_TURNS + 1 })).toThrow();
    expect((parseFanoutPayload({ ...base, max_turns: undefined }) as { max_turns: number }).max_turns).toBe(MAX_AGENT_TURNS);
    expect(() => parseFanoutPayload({ ...base, jobs: [{ id: "job", kind: "script", command: "true", timeout_ms: 3_600_001 }] })).toThrow();
  });

  it("schedules tool calls into waves that never share a path and keep their order", () => {
    const calls = [
      { name: "write_file", args: { path: "a.txt" } },
      { name: "write_file", args: { path: "b.txt" } },
      { name: "write_file", args: { path: "a.txt" } },
      { name: "list_files", args: { path: "src" } },
      { name: "run_script", args: { script: "test" } },
      { name: "read_file", args: { path: "b.txt" } },
    ];
    const waves = scheduleToolWaves(calls);
    const scheduled = waves.flat();
    expect(scheduled).toHaveLength(calls.length);
    expect(new Set(scheduled).size).toBe(calls.length);
    for (const wave of waves) {
      const paths = wave.filter((call) => call.name !== "list_files").map((call) => call.args.path ?? call.args.script);
      expect(new Set(paths).size).toBe(paths.length);
      if (wave.some((call) => call.name === "run_script")) expect(wave).toHaveLength(1);
    }
    expect(waves).toHaveLength(3);
    expect(waves[0].map((call) => call.name)).toEqual(["write_file", "write_file", "list_files"]);
    expect(waves[1].map((call) => `${call.name}:${call.args.path}`)).toEqual(["write_file:a.txt", "read_file:b.txt"]);
  });

  it("explains a path the worktree has not created yet without a raw ENOENT", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n", "utf8");

    const hint = missingPathHint(dir, "test");
    expect(hint).toContain("does not exist in this worktree yet");
    expect(hint).toContain("write a file into it");
    expect(hint).toContain("src/");
    expect(hint).toContain("package.json");
    expect(hint).not.toContain("ENOENT");
  });

  it("validates the new payload fields and teaches them in the example it returns", () => {
    const accepted = validateFanoutPayload({
      action: "start",
      repo_path: "/tmp/repo",
      setup_command: "bun install --ignore-scripts",
      share_paths: ["node_modules", "target"],
      base: "working_tree",
      jobs: [{ id: "fix", kind: "agent", task: "Do it", setup_command: "make deps" }],
    });
    expect(accepted).toMatchObject({ valid: true, action: "start", agent_jobs: 1 });
    expect(validateFanoutPayload({ action: "steer", batch_id: "batch-1", job_id: "fix", feedback: "go", extra_turns: 6 })).toMatchObject({ valid: true, action: "steer" });

    const rejected = validateFanoutPayload({
      action: "start",
      repo_path: "/tmp/repo",
      share_paths: ["../escape"],
      base: "sideways",
      jobs: [{ id: "fix", kind: "agent", task: "Do it" }],
    }) as { valid: boolean; issues: Array<{ path: string }>; example: Record<string, unknown> };
    expect(rejected.valid).toBe(false);
    expect(rejected.issues.map((issue) => issue.path)).toContain("payload.share_paths");
    expect(rejected.issues.map((issue) => issue.path)).toContain("payload.base");
    expect(rejected.example).toMatchObject({ setup_command: expect.any(String), share_paths: expect.any(Array) });
    expect((validateFanoutPayload({ action: "steer", batch_id: "batch-1", job_id: "fix", feedback: "go", extra_turns: 501 }) as { valid: boolean }).valid).toBe(false);
  });

  it("gives a bare bun test path its ./, and leaves filters, flags, and missing paths untouched", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(join(dir, "test", "store.test.ts"), "", "utf8");

    expect(normalizeAcceptanceCommand("bun test test/store.test.ts test/report.test.ts", dir)).toBe("bun test ./test/store.test.ts test/report.test.ts");
    expect(normalizeAcceptanceCommand("bun install --ignore-scripts && bun test test/store.test.ts", dir)).toBe("bun install --ignore-scripts && bun test ./test/store.test.ts");
    expect(normalizeAcceptanceCommand("bun test ./test/store.test.ts", dir)).toBe("bun test ./test/store.test.ts");
    for (const command of ["bun test -t store", "bunx tsc --noEmit", "bun test test/report.test.ts"]) {
      expect(normalizeAcceptanceCommand(command, dir)).toBe(command);
    }
  });
});

describe("3-layer memory (L2 fix bank & L3 token-capped versions)", () => {
  it("deduplicates L2 fixes, surfaces promotion candidates, enforces L3 cap, and supports rollback", () => {
    const dir = makeTempDir();
    const db = openDb(join(dir, "test.sqlite3"));

    try {
      expect(DEFAULT_SETTINGS.model).toBe("syn:large:text");
      expect(DEFAULT_SETTINGS.max_output_tokens).toBe(DEFAULT_OUTPUT_TOKENS);
      expect(DEFAULT_SETTINGS.reasoning_effort).toBe("medium");

      updateSettings(db, { l2_promotion_threshold: 2, l3_max_tokens: 120, reasoning_effort: "medium" });
      expect(getSettings(db).reasoning_effort).toBe("medium");

      const first = recordL2Memory(db, {
        scope: "/repo/app",
        signature: "Cannot find module bun:sqlite",
        root_cause: "Ran under Node instead of Bun",
        resolution: "Use bun test instead of node --test",
      });
      expect(first.entry.occurrences).toBe(1);
      expect(first.promotion_candidates.length).toBe(0);

      const second = recordL2Memory(db, {
        scope: "/repo/app",
        signature: "Cannot find module bun:sqlite",
        root_cause: "Ran under Node instead of Bun",
        resolution: "Use bun test instead of node --test",
      });
      expect(second.entry.occurrences).toBe(2);
      expect(second.promotion_candidates.length).toBe(1);

      const hits = retrieveRelevantL2(db, {
        scope: "/repo/app",
        queryText: "Cannot find module bun:sqlite",
      });
      expect(hits.length).toBe(1);
      expect(hits[0].resolution).toContain("bun test");

      const unmatched = retrieveRelevantL2(db, {
        scope: "/repo/app",
        queryText: "unrelated css grid alignment",
      });
      expect(unmatched.length).toBe(0);

      expect(() => promoteToL3(db, { content: "x ".repeat(400) })).toThrow(/exceeds hard token cap/);

      const v2 = promoteToL3(db, {
        content: "Always run `bun test` in /repo/app.",
        source_l2_ids: [second.entry.id],
        note: "Promoted bun:sqlite fix",
      });
      expect(v2.version).toBe(2);
      expect(getActiveL3Prompt(db)?.version).toBe(2);

      activateL3Version(db, 1);
      expect(getActiveL3Prompt(db)?.version).toBe(1);

      recordInvocation(db, {
        tool: "synthetic_ask",
        model: "syn:large:text",
        tier: "large",
        status: "ok",
        latency_ms: 120,
        input_tokens: 10,
        output_tokens: 20,
        request_preview: "hi",
        response_preview: "hello",
        error_message: null,
      });
      expect(listInvocations(db).length).toBe(1);
      expect(getStatsSummary(db).total_calls).toBe(1);
    } finally {
      db.close();
    }
  });

  it("enforces full L1/L2/L3 lifecycle: scoped L3, dead paths, promoted cleanup, dismiss, and self-solved decay", () => {
    const dir = makeTempDir();
    const aliveRepo = join(dir, "alive-repo");
    const otherRepo = join(dir, "other-repo");
    const deadRepo = join(dir, "dead-repo");
    mkdirSync(join(aliveRepo, "src"), { recursive: true });
    mkdirSync(otherRepo, { recursive: true });
    mkdirSync(deadRepo, { recursive: true });
    writeFileSync(join(aliveRepo, "src", "alive.ts"), "export const ok = true;\n");
    writeFileSync(join(aliveRepo, "src", "removed.ts"), "export const old = true;\n");

    const db = openDb(join(dir, "lifecycle.sqlite3"));
    try {
      // 1. Scoped L3 stays isolated per repo without overwriting global L3.
      const repoL3 = promoteToL3(db, { scope: aliveRepo, content: "Always run bun test in alive-repo.", note: "repo rule" });
      expect(repoL3.scope).toBeTruthy();
      expect(getActiveL3Prompt(db, "global")?.version).toBe(1);
      expect(getActiveL3PromptsForRepo(db, aliveRepo).repo?.version).toBe(repoL3.version);
      expect(buildSystemPrompt(db, aliveRepo, "fix src/alive.ts", []).systemPrompt).toContain("## Repo Rules");
      expect(buildSystemPrompt(db, otherRepo, "fix something", []).systemPrompt).not.toContain("## Repo Rules");

      // 2. Dead repo & deleted referenced file cleanup.
      recordL2Memory(db, { scope: deadRepo, signature: "dead repo err", root_cause: "gone", resolution: "gone" });
      promoteToL3(db, { scope: deadRepo, content: "Dead repo rule.", note: "dead" });
      const now = new Date().toISOString();
      db.query(
        `INSERT INTO l1_sessions (id, repo_path, workdir, worktree_branch, use_worktree, task, verify_command, status, turns_used, max_turns, messages_json, last_diff, last_verify_output, last_error, created_at, updated_at)
         VALUES ('l1-dead', ?, ?, NULL, 0, 'dead task', NULL, 'completed', 1, 10, '[]', '', '', NULL, ?, ?)`,
      ).run(deadRepo, deadRepo, now, now);

      const fileRemovedL2 = recordL2Memory(db, {
        scope: aliveRepo,
        signature: "error in src/removed.ts",
        root_cause: "src/removed.ts failed to compile",
        resolution: "update src/removed.ts exports",
      }).entry;
      const fileAliveL2 = recordL2Memory(db, {
        scope: aliveRepo,
        signature: "error in src/alive.ts",
        root_cause: "src/alive.ts missing check",
        resolution: "guard null in src/alive.ts",
      }).entry;

      rmSync(deadRepo, { recursive: true, force: true });
      rmSync(join(aliveRepo, "src", "removed.ts"), { force: true });

      const deadSweep = pruneMemory(db);
      expect(deadSweep.l1_pruned).toBeGreaterThanOrEqual(1);
      expect(deadSweep.l2_pruned).toBeGreaterThanOrEqual(2);
      expect(deadSweep.l3_pruned).toBeGreaterThanOrEqual(1);
      expect(listL1Sessions(db).some((s) => s.id === "l1-dead")).toBe(false);
      expect(listL2Memories(db).some((m) => m.id === fileRemovedL2.id)).toBe(false);
      expect(listL2Memories(db).some((m) => m.id === fileAliveL2.id)).toBe(true);
      expect(listL3Prompts(db).some((v) => v.content === "Dead repo rule.")).toBe(false);

      // 3. Promoted L2 is excluded from FTS retrieval immediately and deleted after grace period.
      const promoL2 = recordL2Memory(db, {
        scope: aliveRepo,
        signature: "missing env token",
        root_cause: "env missing",
        resolution: "load .env.local",
      }).entry;
      promoteToL3(db, { scope: aliveRepo, content: "Load .env.local before tests.", source_l2_ids: [promoL2.id], note: "promo" });
      expect(retrieveRelevantL2(db, { scope: aliveRepo, queryText: "missing env token" }).some((m) => m.id === promoL2.id)).toBe(false);
      const promoSweep = pruneMemory(db, { nowMs: Date.now() + 8 * 86_400_000, l2PromotedMaxAgeDays: 7, l2MaxAgeDays: 30 });
      expect(promoSweep.l2_pruned).toBeGreaterThanOrEqual(1);
      expect(listL2Memories(db).some((m) => m.id === promoL2.id)).toBe(false);

      // 4. Dismiss removes L2 permanently.
      const toDismiss = recordL2Memory(db, {
        scope: aliveRepo,
        signature: "one-off typo",
        root_cause: "typo",
        resolution: "fix typo",
      }).entry;
      expect(dismissL2Memories(db, [toDismiss.id])).toBe(1);
      expect(listL2Memories(db).some((m) => m.id === toDismiss.id)).toBe(false);

      // 5. Self-solved decay: after 5 clean repo runs strictly after L2's last activity, L2 disappears completely.
      const futureBase = Date.now() + 1_000;
      for (let i = 0; i < 5; i += 1) {
        const ts = new Date(futureBase + i * 1_000).toISOString();
        db.query(
          `INSERT INTO l1_sessions (id, repo_path, workdir, worktree_branch, use_worktree, task, verify_command, status, turns_used, max_turns, messages_json, last_diff, last_verify_output, last_error, created_at, updated_at)
           VALUES (?, ?, ?, NULL, 0, 'clean task', NULL, 'completed', 2, 10, '[]', '', '', NULL, ?, ?)`,
        ).run(`clean-${i}`, aliveRepo, aliveRepo, ts, ts);
      }
      const selfSolvedSweep = pruneMemory(db, { l2CleanPassesToExpire: 5 });
      expect(selfSolvedSweep.l2_pruned).toBeGreaterThanOrEqual(1);
      expect(listL2Memories(db).some((m) => m.id === fileAliveL2.id)).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("worker stop and budget laws", () => {
  it("blames only the explore streak that never wrote a file, and reads the last run of each check", () => {
    const base = { sameErrorStreak: 0, sameErrorSignature: "", failureStreak: 0, lastFailure: "" };
    expect(stopSymptom({ ...base, exploreStreak: 4, wroteFiles: false })).toBeNull();
    expect(stopSymptom({ ...base, exploreStreak: 8, wroteFiles: true })).toBeNull();
    expect(stopSymptom({ ...base, exploreStreak: 8, wroteFiles: false })).toContain("without writing any file");
    expect(stopSymptom({ ...base, exploreStreak: 11, wroteFiles: true })).toContain("consecutive read-only turns");
    expect(stopSymptom({ ...base, exploreStreak: 0, wroteFiles: true, verifyErrorStreak: 3, verifyErrorSignature: "run_script:test: Cannot find module react" }))
      .toContain("Verification failed with the same error 3 times");
    expect(normalizeVerifyErrorSignature("run_script:test", "exit=1 log=/tmp/1.log \x1b[31mCannot find module react\x1b[0m in 120ms"))
      .toBe(normalizeVerifyErrorSignature("run_script:test", "exit=1 log=/tmp/99.log Cannot find module react in 450ms"));
    expect(everyCheckPassed([{ command: "tsc", exit_code: 1 }, { command: "tsc", exit_code: 0 }])).toBe(true);
    expect(everyCheckPassed([{ command: "tsc", exit_code: 0 }, { command: "tsc", exit_code: 1 }])).toBe(false);
    expect(everyCheckPassed([])).toBe(false);
    expect(checkedCommands([{ command: "tsc", exit_code: 1 }, { command: "test", exit_code: 0 }, { command: "tsc", exit_code: 0 }])).toBe("tsc, test");
  });

  it("discovers shallow dependency dirs breadth-first and parses git renames cleanly", () => {
    const dir = makeTempDir();
    for (let i = 0; i < 26; i += 1) {
      mkdirSync(join(dir, "aaa", `sub${i}`, "node_modules"), { recursive: true });
    }
    mkdirSync(join(dir, "zzz", "node_modules"), { recursive: true });
    const discovered = discoverDependencyDirs(dir);
    expect(discovered).toContain("zzz/node_modules");

    const parsed = parseWorkingTree(["R  renamed.ts", "original.ts", " M tracked.ts", "?? newdir/file.ts"]);
    expect(parsed.tracked.sort()).toEqual(["original.ts", "renamed.ts", "tracked.ts"]);
    expect(parsed.untracked).toEqual(["newdir/file.ts"]);
  });

  it("prioritizes code diffs ahead of oversized generated JSON diffs in review_diff", () => {
    const hugeJson = `diff --git a/resources/prompts.json b/resources/prompts.json\n--- a/resources/prompts.json\n+++ b/resources/prompts.json\n@@ -1 +1 @@\n+${"x".repeat(40_000)}\n`;
    const realCode = `diff --git a/src/icon.rs b/src/icon.rs\n--- a/src/icon.rs\n+++ b/src/icon.rs\n@@ -1 +1 @@\n+fn check_bytes() {}\n`;
    const budgeted = budgetDiffForReview(`${hugeJson}${realCode}`, 10_000);
    expect(budgeted.truncated).toBe(true);
    expect(budgeted.text).toContain("src/icon.rs");
    expect(budgeted.text).toContain("fn check_bytes()");
  });

  it("splits large code file diffs along hunk boundaries without mid-file truncation and caps >100k files safely", () => {
    const hunk = (start: number, body: string) => `@@ -${start},3 +${start},4 @@\n context\n+${body}\n`;
    const bigTsx = [
      "diff --git a/src/SurfaceManager.tsx b/src/SurfaceManager.tsx",
      "--- a/src/SurfaceManager.tsx",
      "+++ b/src/SurfaceManager.tsx",
      hunk(10, `const tableLogic = "${"a".repeat(16_000)}";`),
      hunk(200, `const sortLogic = "${"b".repeat(16_000)}";`),
      hunk(400, "const finalSortFooter = true;"),
    ].join("\n");
    const otherTs = `diff --git a/src/other.ts b/src/other.ts\n--- a/src/other.ts\n+++ b/src/other.ts\n@@ -1 +1 @@\n+${"c".repeat(20_000)}\n`;

    // Total ~52k+ diff with a ~32k single TSX file (> old 12k cap): must NOT truncate.
    const full = chunkDiffForReview(`${otherTs}${bigTsx}`, 48_000);
    expect(full.truncated).toBe(false);
    expect(full.truncatedFiles).toEqual([]);
    expect(full.chunks.join("")).toContain("finalSortFooter");

    // Single code file larger than chunk cap (cap = 20_000): splits cleanly across chunks with file header preserved.
    const split = chunkDiffForReview(bigTsx, 20_000);
    expect(split.truncated).toBe(false);
    expect(split.chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of split.chunks) {
      expect(chunk).toContain("diff --git a/src/SurfaceManager.tsx b/src/SurfaceManager.tsx");
    }
    expect(split.chunks.join("")).toContain("finalSortFooter");

    // Giant code file > MAX_FILE_DIFF_CAP (100k): capped safely to prevent OOM and reported in truncatedFiles.
    const giantGenerated = `diff --git a/src/generated.ts b/src/generated.ts\n--- a/src/generated.ts\n+++ b/src/generated.ts\n@@ -1 +1 @@\n+${"g".repeat(MAX_FILE_DIFF_CAP + 15_000)}\n`;
    const capped = chunkDiffForReview(giantGenerated, 48_000);
    expect(capped.truncated).toBe(true);
    expect(capped.truncatedFiles).toContain("src/generated.ts");
    expect(capped.chunks.join("")).toContain("capped at 100000 chars to prevent OOM");
  });

  it("deserializes JSON-stringified arrays and objects in multi-job synthetic_fanout payloads", () => {
    const stringifiedBatch = {
      action: "start",
      repo_path: "/tmp/repo",
      jobs: JSON.stringify([
        {
          id: "job-1",
          kind: "agent",
          task: "Update component A",
          owned_paths: JSON.stringify(["src/A.tsx"]),
          prefetch_files: JSON.stringify(["src/A.tsx"]),
          scripts: JSON.stringify({ test: "bun test ./test/a.test.ts" }),
        },
        JSON.stringify({
          id: "job-2",
          kind: "agent",
          task: "Update component B",
          owned_paths: ["src/B.tsx"],
        }),
        {
          id: "job-3",
          kind: "agent",
          task: "Update component C",
          acceptance_commands: JSON.stringify(["bun test ./test/c.test.ts"]),
        },
      ]),
    };
    const validated = validateFanoutPayload(stringifiedBatch);
    expect(validated).toEqual({ valid: true, action: "start", agent_jobs: 3, script_jobs: 0 });
    const parsed = parseFanoutPayload(stringifiedBatch);
    expect(parsed.action).toBe("start");
    if (parsed.action === "start") {
      expect(parsed.jobs).toHaveLength(3);
      expect(parsed.jobs[0].kind === "agent" && parsed.jobs[0].scripts).toEqual({ test: "bun test ./test/a.test.ts" });
    }

    // Invalid JSON string still fails validation cleanly.
    const invalid = validateFanoutPayload({ action: "start", repo_path: "/tmp/repo", jobs: "[not-json" });
    expect(invalid.valid).toBe(false);
  });

  it("builds ordered worker instructions from active fields and lints test-file anti-patterns", () => {
    const dir = makeTempDir();
    const instructions = buildWorkerInstructions({
      workdir: dir,
      ownedPaths: ["src/SurfaceManager.tsx"],
      prefetchedCompleteFiles: ["src/SurfaceManager.tsx"],
      scripts: { test: "bun test" },
    });
    const scopeIdx = instructions.indexOf("## Scope & Context");
    const workflowIdx = instructions.indexOf("## Execution Workflow");
    const qualityIdx = instructions.indexOf("## Quality & Guardrails");
    const mapIdx = instructions.indexOf("## Worktree Map");
    expect(scopeIdx).toBeGreaterThanOrEqual(0);
    expect(workflowIdx).toBeGreaterThan(scopeIdx);
    expect(qualityIdx).toBeGreaterThan(workflowIdx);
    expect(mapIdx).toBeGreaterThan(qualityIdx);
    expect(instructions).toContain("src/SurfaceManager.tsx");
    expect(instructions).toContain("within 1-2 turns");

    const badGrepTest = `import { readFileSync } from "node:fs";\nconst src = readFileSync("src/SurfaceManager.tsx", "utf8");\nexpect(src).not.toContain("SurfaceRow");\n`;
    expect(lintTestFileQuality("test/surface.test.ts", badGrepTest)[0]).toContain("source-file string matching");

    const badGlobalTest = `useStore.setState({ open: true });\nexpect(useStore.getState().open).toBe(true);\n`;
    expect(lintTestFileQuality("test/store.test.ts", badGlobalTest)[0]).toContain("afterEach/beforeEach/finally");

    const goodTest = `afterEach(() => useStore.setState({ open: false }));\nuseStore.setState({ open: true });\nexpect(useStore.getState().open).toBe(true);\n`;
    expect(lintTestFileQuality("test/store.test.ts", goodTest)).toEqual([]);
    expect(lintTestFileQuality("src/SurfaceManager.tsx", badGrepTest)).toEqual([]);
  });

  it("never claims verification is missing when the last check run passed", () => {
    const green = settleFinalState({
      status: "failed", summary: "", blocker: null, questionForMaster: undefined, lastError: null,
      checks: [], scriptChecks: [{ command: "tsc", exit_code: 0, output: "" }], turnBudget: 4, turnsThisRun: 4, fanout: true,
    });
    expect(green.status).toBe("needs_review");
    expect(green.summary).not.toContain("without completing verification");
    expect(green.uncertainties).toEqual([]);
    const red = settleFinalState({
      status: "failed", summary: "", blocker: null, questionForMaster: undefined, lastError: null,
      checks: [], scriptChecks: [{ command: "tsc", exit_code: 1, output: "" }], turnBudget: 4, turnsThisRun: 4, fanout: true,
    });
    expect(red.status).toBe("needs_guidance");
    expect(red.summary).toContain("without completing verification");
    expect(red.blocker).toContain("extra_turns");
  });
});

describe("settings lift", () => {
  it("lifts a saved budget below the new default exactly once", () => {
    const dir = makeTempDir();
    const path = join(dir, "lift.sqlite3");
    const db = openDb(path);
    try {
      db.query("DELETE FROM settings WHERE key = ?").run("limits_lifted_v0_8");
      updateSettings(db, { max_output_tokens: 32_768, agent_default_max_turns: 12 });
      expect(getSettings(db).max_output_tokens).toBe(32_768);

      expect(liftSettingsToNewDefaults(db)).toEqual({ max_output_tokens: true, agent_default_max_turns: true });
      expect(getSettings(db).max_output_tokens).toBe(MAX_OUTPUT_TOKENS);
      expect(getSettings(db).agent_default_max_turns).toBe(MAX_AGENT_TURNS);

      updateSettings(db, { max_output_tokens: 4_096, agent_default_max_turns: 20 });
      expect(liftSettingsToNewDefaults(db)).toEqual({ max_output_tokens: false, agent_default_max_turns: false });
      expect(getSettings(db).max_output_tokens).toBe(4_096);
      expect(getSettings(db).agent_default_max_turns).toBe(20);
    } finally {
      db.close();
    }

    const reopened = openDb(path);
    try {
      expect(getSettings(reopened).max_output_tokens).toBe(4_096);
      expect(getSettings(reopened).agent_default_max_turns).toBe(20);
    } finally {
      reopened.close();
    }
  });

  it("lifts legacy 30s agent_command_timeout_ms to 300s once without overriding later user choices", () => {
    const dir = makeTempDir();
    const path = join(dir, "timeout-lift.sqlite3");
    const db = openDb(path);
    try {
      db.query("DELETE FROM settings WHERE key = ?").run("command_timeout_lifted_v0_9_7");
      updateSettings(db, { agent_command_timeout_ms: 30_000 });
      expect(getSettings(db).agent_command_timeout_ms).toBe(30_000);
      expect(liftCommandTimeoutDefault(db)).toBe(true);
      expect(getSettings(db).agent_command_timeout_ms).toBe(DEFAULT_SETTINGS.agent_command_timeout_ms);

      updateSettings(db, { agent_command_timeout_ms: 45_000 });
      expect(liftCommandTimeoutDefault(db)).toBe(false);
      expect(getSettings(db).agent_command_timeout_ms).toBe(45_000);
    } finally {
      db.close();
    }
  });
});

describe("surface version", () => {
  it("keeps the shipped surface.json and the displayed version on the same number", () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dir, "..", "surface.json"), "utf8")) as { version: string };
    expect(manifest.version).toBe(SURFACE_VERSION);
    expect(SURFACE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
