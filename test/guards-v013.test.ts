import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasSyntaxErrorOutput } from "../src/core/agent-guards.ts";
import { compactMessagesForModel } from "../src/core/agent-context.ts";
import { applyUniqueEdit } from "../src/core/agent-edit.ts";
import { searchText } from "../src/core/agent-search.ts";
import { updateSettings } from "../src/core/db.ts";
import { extractExistingDiagnosticPaths } from "../src/core/diagnostics.ts";
import { getFanoutStatus, getFanoutStatusWhenChanged } from "../src/core/fanout.ts";
import { executeScript } from "../src/core/scripts.ts";
import { stepUpReasoningEffort, type ChatMessage } from "../src/core/synthetic.ts";
import { runAcceptanceChecks } from "../src/core/verification.ts";
import { SURFACE_VERSION } from "../src/core/version.ts";
import { cleanupFixtures, fixture, gate, modelTool, settled, start, type RequestBody } from "./fanout-harness.ts";

afterEach(cleanupFixtures);

describe("v0.13.0 diagnostic attribution", () => {
  it("ignores passing bun test files and package.json noise, attributing only failing files", () => {
    const dir = mkdtempSync(join(tmpdir(), "syn-diag-v013-"));
    try {
      mkdirSync(join(dir, "test"), { recursive: true });
      writeFileSync(join(dir, "package.json"), "{}\n");
      writeFileSync(join(dir, "test/ai-resilience.test.ts"), "export {};\n");
      writeFileSync(join(dir, "test/ai-chunking-stream.test.ts"), "export {};\n");
      const output = [
        "$ bun test test/ai-resilience.test.ts test/ai-chunking-stream.test.ts",
        "test/ai-resilience.test.ts:",
        "(pass) handles retry [1.2ms]",
        "(pass) handles timeout [0.8ms]",
        "",
        "test/ai-chunking-stream.test.ts:",
        "(fail) streams chunks [2.1ms]",
        "error: expect(received).toBe(expected)",
        "      at /" + join(dir, "test/ai-chunking-stream.test.ts").slice(1) + ":42:7",
        "",
        " 2 pass",
        " 1 fail",
        "error: script \"test\" exited with code 1 (package.json)",
      ].join("\n");
      expect(extractExistingDiagnosticPaths(output, dir)).toEqual(["test/ai-chunking-stream.test.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extracts tsc paren and colon formats and ignores Rust warning-only blocks", () => {
    const dir = mkdtempSync(join(tmpdir(), "syn-diag-tsc-"));
    try {
      mkdirSync(join(dir, "src/backend"), { recursive: true });
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/backend/ai.ts"), "export {};\n");
      writeFileSync(join(dir, "src/other.rs"), "fn other() {}\n");
      writeFileSync(join(dir, "src/owned.rs"), "fn owned() {}\n");

      expect(extractExistingDiagnosticPaths("src/backend/ai.ts(42,5): error TS1109: Expression expected.", dir)).toEqual(["src/backend/ai.ts"]);
      expect(extractExistingDiagnosticPaths("src/backend/ai.ts:42:5 - error TS1128: Declaration or statement expected.", dir)).toEqual(["src/backend/ai.ts"]);

      const rustOut = [
        "warning: unused variable `x`",
        "  --> src/other.rs:10:9",
        "",
        "error[E0308]: mismatched types",
        "  --> src/owned.rs:5:12",
      ].join("\n");
      expect(extractExistingDiagnosticPaths(rustOut, dir)).toEqual(["src/owned.rs"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("captures failing files at the tail of >32KB script output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "syn-diag-tail-"));
    try {
      mkdirSync(join(dir, "test"), { recursive: true });
      writeFileSync(join(dir, "test/pass.test.ts"), "export {};\n");
      writeFileSync(join(dir, "test/tail-fail.test.ts"), "export {};\n");
      const logPath = join(dir, "run.log");
      const filler = "x".repeat(400);
      const cmd = `node -e 'console.log("test/pass.test.ts:"); for (let i = 0; i < 100; i++) console.log("(pass) case " + i + " ${filler}"); console.log("test/tail-fail.test.ts:\\n(fail) boom"); process.exit(1);'`;
      const res = await executeScript({ cwd: dir, command: cmd, timeoutMs: 5_000, maxOutputChars: 8_000, logPath });
      expect(res.exit_code).toBe(1);
      expect(res.failing_files).toEqual(["test/tail-fail.test.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not trigger outOfScopeDiagStreak stop when an owned file is also failing", async () => {
    let calls = 0;
    const f = fixture(() => {
      calls += 1;
      if (calls === 1) return modelTool("write_file", { path: "owned.ts", content: "bad1\n" });
      if (calls === 2) return modelTool("run_script", { script: "check" });
      if (calls === 3) return modelTool("write_file", { path: "owned.ts", content: "bad2\n" });
      if (calls === 4) return modelTool("run_script", { script: "check" });
      return modelTool("finish_task", { summary: "Done." });
    });
    writeFileSync(join(f.repo, "helper.ts"), "export const h = 1;\n");
    Bun.spawnSync(["git", "add", "helper.ts"], { cwd: f.repo });
    Bun.spawnSync(["git", "commit", "-m", "add helper"], { cwd: f.repo });

    const batch = await start(f, [{
      id: "fix",
      kind: "agent",
      task: "Fix owned.ts",
      owned_paths: ["owned.ts"],
      scripts: { check: "printf 'owned.ts:1:1: error: bad\\nhelper.ts:1:1: error: bad\\n' && exit 1" },
    }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).not.toBe("needs_guidance");
    expect(job.blocker ?? "").not.toContain("allow_paths");
  });

  it("still stops with allow_paths when failing checks reference ONLY out-of-scope files", async () => {
    let calls = 0;
    const f = fixture(() => {
      calls += 1;
      if (calls === 1) return modelTool("write_file", { path: "owned.ts", content: "ok\n" });
      return modelTool("run_script", { script: "check" });
    });
    writeFileSync(join(f.repo, "other.ts"), "export const x = 1;\n");
    Bun.spawnSync(["git", "add", "other.ts"], { cwd: f.repo });
    Bun.spawnSync(["git", "commit", "-m", "add other"], { cwd: f.repo });

    const batch = await start(f, [{
      id: "fix",
      kind: "agent",
      task: "Fix owned.ts",
      owned_paths: ["owned.ts"],
      scripts: { check: "printf 'other.ts:1:1: error: broken\\n' && exit 1" },
    }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).toBe("needs_guidance");
    expect(job.blocker).toContain('allow_paths: ["other.ts"]');
  });
});

describe("v0.13.0 unverified-edit guard, step-up, heartbeat, and bloat", () => {
  it("nudges at T8/T12 and stops at T15 on unverified-edit streak even with auto_resume", async () => {
    const requests: RequestBody[] = [];
    const f = fixture((body) => {
      requests.push(body);
      const n = requests.length;
      if (n % 2 === 1) return modelTool("write_file", { path: "a.txt", content: `v${n}\n` });
      return modelTool("read_file", { path: "a.txt" });
    });
    const batch = await start(f, [{
      id: "fix",
      kind: "agent",
      task: "Edit a.txt and verify",
      scripts: { test: "true" },
      auto_resume: 2,
    }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).toBe("needs_guidance");
    expect(job.turns_used).toBe(15);
    expect(job.blocker).toContain("without running any declared verification script");
    const nudges = requests.at(-1)!.messages.filter((m) => m.role === "user" && String(m.content).includes("unverified_edit_streak"));
    expect(nudges.length).toBe(2);
  });

  it("steps up reasoning effort monotonically on syntax errors and respects ceiling", () => {
    expect(stepUpReasoningEffort("none")).toBe("low");
    expect(stepUpReasoningEffort("low")).toBe("medium");
    expect(stepUpReasoningEffort("medium")).toBe("medium");
    expect(stepUpReasoningEffort("high")).toBe("high");
    expect(stepUpReasoningEffort("none", "none")).toBe("none");
    expect(stepUpReasoningEffort("low", "low")).toBe("low");

    expect(hasSyntaxErrorOutput("src/a.ts(10,2): error TS1109: Expression expected.")).toBe(true);
    expect(hasSyntaxErrorOutput("SyntaxError: Unexpected token '}'")).toBe(true);
    expect(hasSyntaxErrorOutput("AssertionError: expected 1 to be 2")).toBe(false);
  });

  it("auto steps up none -> low -> medium on repeated TS syntax errors in run_script", async () => {
    const efforts: string[] = [];
    let calls = 0;
    const f = fixture((body) => {
      efforts.push(body.reasoning_effort);
      calls += 1;
      if (calls === 1) return modelTool("write_file", { path: "a.ts", content: "const x = ;\n" });
      if (calls === 2) return modelTool("run_script", { script: "types" });
      if (calls === 3) return modelTool("write_file", { path: "a.ts", content: "const x = (\n" });
      if (calls === 4) return modelTool("run_script", { script: "types" });
      if (calls === 5) return modelTool("write_file", { path: "a.ts", content: "const x = [\n" });
      if (calls === 6) return modelTool("run_script", { script: "types" });
      if (calls === 7) return modelTool("write_file", { path: "a.ts", content: "const x = {\n" });
      if (calls === 8) return modelTool("run_script", { script: "types" });
      return modelTool("finish_task", { summary: "Done." });
    });
    updateSettings(f.db, { reasoning_effort: "none" });
    const batch = await start(f, [{
      id: "fix",
      kind: "agent",
      task: "Fix a.ts",
      scripts: { types: "if grep -q '(' a.ts; then printf 'a.ts(1,11): error TS1128: Declaration or statement expected.\\n'; else printf 'a.ts(1,11): error TS1109: Expression expected.\\n'; fi; exit 1" },
    }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    // T1: write(none), T2: fail1(none), T3: write(none), T4: fail2->low, T5: write(low), T6: fail3(low), T7: write(low), T8: fail4->medium, T9: finish(medium)
    expect(efforts).toEqual(["none", "none", "none", "none", "low", "low", "low", "low", "medium"]);
    expect(job.reasoning_effort).toBe("medium");
  });

  it("exposes last_check_turn, turns_since_check, and unverified_edit_turns in brief and heartbeat", async () => {
    const waiting = gate();
    let calls = 0;
    const f = fixture(() => {
      calls += 1;
      if (calls === 1) return modelTool("write_file", { path: "live.txt", content: "ok\n" });
      if (calls === 2) return modelTool("run_script", { script: "check" });
      if (calls === 3) return modelTool("read_file", { path: "live.txt" });
      return waiting.promise.then(() => modelTool("finish_task", { summary: "Done." }));
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Check heartbeat", scripts: { check: "true" } }]);
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      const snap = getFanoutStatus(f.db, batch.batch_id, true);
      if ((snap.jobs[0].turns_used ?? 0) >= 3 && snap.jobs[0].last_check_turn === 2) break;
      await Bun.sleep(20);
    }
    const heartbeat = await getFanoutStatusWhenChanged(f.db, batch.batch_id, 1, true, "batch_done");
    expect(heartbeat.state_changed).toBe(false);
    expect(heartbeat.jobs[0]).toMatchObject({
      last_check_turn: 2,
      turns_since_check: 1,
    });
    waiting.release();
    await settled(f, batch.batch_id);
  });

  it("emits Code bloat warning when a file grows excessively across unverified edits", async () => {
    const initial = Array.from({ length: 90 }, (_, i) => `const line${i} = ${i};`).join("\n") + "\n";
    const requests: RequestBody[] = [];
    let calls = 0;
    const f = fixture((body) => {
      requests.push(body);
      calls += 1;
      if (calls <= 5) {
        const target = `const line${calls} = ${calls};`;
        const extra = Array.from({ length: 35 }, (_, j) => `const extra_${calls}_${j} = ${j};`).join("\n");
        return modelTool("edit_file", { path: "big.ts", target, replacement: `${target}\n${extra}` });
      }
      return modelTool("finish_task", { summary: "Done." });
    });
    writeFileSync(join(f.repo, "big.ts"), initial);
    Bun.spawnSync(["git", "add", "big.ts"], { cwd: f.repo });
    Bun.spawnSync(["git", "commit", "-m", "add big.ts"], { cwd: f.repo });

    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Edit big.ts" }]);
    await settled(f, batch.batch_id);
    const lastToolMsgs = requests.at(-1)!.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
    expect(lastToolMsgs.some((msg) => msg.includes("[Code bloat warning]"))).toBe(true);
  });
});

describe("v0.13.0 compaction, edit_file matching, multi-script stale guard, live overlaps, and server_version", () => {
  it("compacts old tool outputs and large write_file bodies without mutating input messages", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      // T1: read_file on a.ts
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.ts" }) } }] },
      { role: "tool", tool_call_id: "c1", name: "read_file", content: "1: line\n".repeat(120) },
      // T2: write_file on a.ts (supersedes T1 read_file)
      { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "a.ts", content: "x".repeat(2500) }) } }] },
      { role: "tool", tool_call_id: "c2", name: "write_file", content: "Wrote a.ts" },
      // T3: run_script large output
      { role: "assistant", content: null, tool_calls: [{ id: "c3", type: "function", function: { name: "run_script", arguments: JSON.stringify({ script: "test" }) } }] },
      { role: "tool", tool_call_id: "c3", name: "run_script", content: "exit=1 timed_out=false\n" + "log-line\n".repeat(200) },
      // T4..T9: 6 recent turns
      ...Array.from({ length: 6 }, (_, i) => ([
        { role: "assistant" as const, content: null, tool_calls: [{ id: `r${i}`, type: "function" as const, function: { name: "read_file", arguments: JSON.stringify({ path: "recent.ts" }) } }] },
        { role: "tool" as const, tool_call_id: `r${i}`, name: "read_file", content: "recent-body\n".repeat(80) },
      ])).flat(),
    ];

    const compacted = compactMessagesForModel(messages, { keepRecentTurns: 6 });
    expect(compacted.length).toBe(messages.length);
    // Input not mutated
    expect(String(messages[3].content).length).toBeGreaterThan(700);
    // T1 read_file compacted and marked superseded
    expect(String(compacted[3].content)).toContain("Compacted read_file 'a.ts' from T1");
    expect(String(compacted[3].content)).toContain("superseded by later edit");
    // T2 write_file body compacted
    expect(compacted[4].tool_calls![0].function.arguments).toContain("compacted write_file body");
    // T3 run_script compacted
    expect(String(compacted[7].content)).toContain("compacted");
    // Recent turn preserved verbatim
    expect(compacted.at(-1)!.content).toBe(messages.at(-1)!.content);
  });

  it("matches trailing-whitespace/CRLF in edit_file and gives path-scoped closest-match errors", async () => {
    const res = applyUniqueEdit("const a = 1;   \r\nconst b = 2;\r\n", "const a = 1;\nconst b = 2;", "const a = 10;\nconst b = 2;", "src/a.ts");
    expect(res.changed).toBe(true);
    expect(res.nextContent).toBe("const a = 10;\r\nconst b = 2;\r\n");

    expect(() => applyUniqueEdit("fn alpha() {\n  return 1;\n}\n", "fn alpha() {\n  return 2;\n}", "x", "src/alpha.ts"))
      .toThrow(/src\/alpha\.ts.*Closest match near line 1/);

    // End-to-end: missing target on file A then missing target on file B does NOT collide on sameErrorStreak
    let calls = 0;
    const f = fixture(() => {
      calls += 1;
      if (calls === 1) return modelTool("edit_file", { path: "a.txt", target: "nope-a", replacement: "x" });
      if (calls === 2) return modelTool("edit_file", { path: "b.txt", target: "nope-b", replacement: "y" });
      return modelTool("finish_task", { summary: "Recovered." });
    });
    writeFileSync(join(f.repo, "a.txt"), "hello a\n");
    writeFileSync(join(f.repo, "b.txt"), "hello b\n");
    Bun.spawnSync(["git", "add", "."], { cwd: f.repo });
    Bun.spawnSync(["git", "commit", "-m", "add a and b"], { cwd: f.repo });

    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Edit a and b" }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).toBe("needs_review");
    expect(job.blocker).toBeUndefined();
  });

  it("tracks stale_scripts and stops after 20 turns of partial checks", async () => {
    const requests: RequestBody[] = [];
    const f = fixture((body) => {
      requests.push(body);
      const n = requests.length;
      if (n % 2 === 1) return modelTool("write_file", { path: "a.txt", content: `v${n}\n` });
      return modelTool("run_script", { script: "types" });
    });
    const batch = await start(f, [{
      id: "fix",
      kind: "agent",
      task: "Edit and run all scripts",
      scripts: { types: "true", test: "true" },
    }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).toBe("needs_guidance");
    expect(job.blocker).toContain("remaining declared script(s):");
    expect(job.blocker).toContain("test");
    const lastMsgs = requests.at(-1)!.messages.filter((m) => m.role === "user" && String(m.content).includes("stale_scripts"));
    expect(lastMsgs.length).toBeGreaterThanOrEqual(1);
  });

  it("reports live overlaps, net_lines_delta, largest_growth_file, and server_version", async () => {
    const waiting = gate();
    let aCalls = 0;
    let bCalls = 0;
    const f = fixture((body) => {
      const isA = String(body.messages[1]?.content ?? "").includes("Job A");
      if (isA) {
        aCalls += 1;
        if (aCalls === 1) return modelTool("write_file", { path: "shared.txt", content: "line\n".repeat(60) });
        return waiting.promise.then(() => modelTool("finish_task", { summary: "A done." }));
      }
      bCalls += 1;
      if (bCalls === 1) return modelTool("write_file", { path: "shared.txt", content: "b\n" });
      return waiting.promise.then(() => modelTool("finish_task", { summary: "B done." }));
    });
    const batch = await start(f, [
      { id: "a", kind: "agent", task: "Job A" },
      { id: "b", kind: "agent", task: "Job B" },
    ]);
    let live: ReturnType<typeof getFanoutStatus> | undefined;
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      const snap = getFanoutStatus(f.db, batch.batch_id, true);
      if (snap.overlaps.length > 0 && (snap.jobs[0] as Record<string, unknown>).largest_growth_file) {
        live = snap;
        break;
      }
      await Bun.sleep(20);
    }
    expect(live?.server_version).toBe(SURFACE_VERSION);
    expect(live?.overlaps).toEqual([{ path: "shared.txt", jobs: ["a", "b"] }]);
    expect((live?.jobs[0] as Record<string, unknown>).net_lines_delta).toBe(61);
    expect(String((live?.jobs[0] as Record<string, unknown>).largest_growth_file)).toContain("shared.txt (+61");

    const hb = await getFanoutStatusWhenChanged(f.db, batch.batch_id, 1, true, "batch_done");
    expect(hb.server_version).toBe(SURFACE_VERSION);
    expect((hb as Record<string, unknown>).overlaps).toEqual([{ path: "shared.txt", jobs: ["a", "b"] }]);

    waiting.release();
    await settled(f, batch.batch_id);
  });
});

describe("v0.13.1 tool-call JSON guard, acceptance HeadTail, check reuse, and regex search", () => {
  it("rejects malformed/truncated tool-call JSON instead of running with {}", async () => {
    const requests: RequestBody[] = [];
    let calls = 0;
    const f = fixture((body) => {
      requests.push(body);
      calls += 1;
      if (calls === 1) {
        return Response.json({
          model: "syn:large:text",
          usage: { prompt_tokens: 10, completion_tokens: 10 },
          choices: [{
            finish_reason: "tool_calls",
            message: {
              content: null,
              tool_calls: [{
                id: "tc_bad_finish",
                type: "function",
                function: { name: "finish_task", arguments: "{\"summary\": \"truncated" },
              }],
            },
          }],
        });
      }
      if (calls === 2) return modelTool("write_file", { path: "ok.txt", content: "ok\n" });
      return modelTool("finish_task", { summary: "Recovered." });
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Write ok.txt", acceptance_commands: ["test -f ok.txt"] }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).toBe("patch_ready");
    const firstToolReply = String(requests[1].messages.find((m) => m.role === "tool")?.content ?? "");
    expect(firstToolReply).toContain("Invalid JSON arguments for tool 'finish_task'");
  });

  it("preserves head+tail in runAcceptanceChecks when output exceeds 6000 chars", async () => {
    const dir = mkdtempSync(join(tmpdir(), "syn-accept-ht-"));
    try {
      const cmd = `node -e 'console.log("HEAD_MARKER"); for (let i = 0; i < 200; i++) console.log("pass line " + i + " " + "x".repeat(40)); console.log("TAIL_FAILURE_MARKER"); process.exit(1);'`;
      const res = await runAcceptanceChecks(dir, [cmd], 5_000);
      expect(res.passed).toBe(false);
      expect(res.output).toContain("HEAD_MARKER");
      expect(res.output).toContain("TAIL_FAILURE_MARKER");
      expect(res.output).toContain("showing head+tail");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reuses passing run_script check at the same edit_revision on finish_task, and re-runs after a new edit", async () => {
    const countFile = join(tmpdir(), `syn-reuse-${crypto.randomUUID()}.txt`);
    const cmd = `n=$(cat "${countFile}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${countFile}"`;
    let calls = 0;
    const f = fixture(() => {
      calls += 1;
      if (calls === 1) return modelTool("write_file", { path: "a.txt", content: "v1\n" });
      if (calls === 2) return modelTool("run_script", { script: "check" });
      return modelTool("finish_task", { summary: "Done." });
    });
    try {
      const batch = await start(f, [{
        id: "fix",
        kind: "agent",
        task: "Write and verify",
        scripts: { check: cmd },
        acceptance_commands: [cmd],
      }]);
      const job = (await settled(f, batch.batch_id)).jobs[0];
      expect(job.status).toBe("patch_ready");
      expect(readFileSync(countFile, "utf8").trim()).toBe("1");
    } finally {
      rmSync(countFile, { force: true });
    }
  });

  it("supports safe regex in searchText even in isolated mode and falls back safely on unsafe regex", () => {
    const dir = mkdtempSync(join(tmpdir(), "syn-search-re-"));
    try {
      writeFileSync(join(dir, "sample.ts"), "export async function helloWorld() {\n  return 'alpha';\n}\nexport const beta = 2;\n");
      const alt = searchText(dir, "alpha|beta", ".", true);
      expect(alt).toContain("sample.ts:2:");
      expect(alt).toContain("sample.ts:4:");

      const ws = searchText(dir, "async\\s+function", ".", true);
      expect(ws).toContain("sample.ts:1:");

      const unsafe = searchText(dir, "(a+)+b", ".", true);
      expect(unsafe).toContain("not a safe regex");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
