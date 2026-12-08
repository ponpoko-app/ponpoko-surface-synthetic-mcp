import { afterEach, describe, expect, it } from "bun:test";
import { updateSettings } from "../src/core/db.ts";
import { parseFanoutPayload } from "../src/core/fanout-contract.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeWorktreeSession } from "../src/core/agent-tools.ts";
import { openDb } from "../src/core/db.ts";
import { executeFanoutAction } from "../src/core/fanout-control.ts";
import { getFanoutStatus, getFanoutStatusWhenChanged, interruptRunningBatches, startFanout } from "../src/core/fanout.ts";
import { listL2Memories, pruneMemory, recordL2Memory, recordRepoSharePaths } from "../src/core/memory.ts";
import { toolMemory } from "../src/core/tools.ts";

const dirs: string[] = [];
const servers: Array<{ stop: (closeActive?: boolean) => void }> = [];
const databases: Array<ReturnType<typeof openDb>> = [];
const pending = new Set<Promise<void>>();

type ChatMessage = { role: string; content: string | null };
type Handler = (messages: ChatMessage[], call: number) => Response;

function tool(name: string, args: Record<string, unknown>): Response {
  return toolMany([{ name, args }]);
}

function toolMany(calls: Array<{ name: string; args: Record<string, unknown> }>): Response {
  return Response.json({
    model: "syn:large:text",
    usage: { prompt_tokens: 10, completion_tokens: 10 },
    choices: [{
      finish_reason: "tool_calls",
      message: {
        content: null,
        tool_calls: calls.map((call) => ({ id: crypto.randomUUID(), type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })),
      },
    }],
  });
}

function fixture(handler: Handler) {
  const root = mkdtempSync(join(tmpdir(), "smcp-control-"));
  dirs.push(root);
  const repo = join(root, "repo");
  const data = join(root, "data");
  mkdirSync(repo, { recursive: true });
  expect(Bun.spawnSync(["git", "init", repo]).exitCode).toBe(0);
  writeFileSync(join(repo, "base.txt"), "base\n");
  writeFileSync(join(repo, "tracked.txt"), "original\n");
  expect(Bun.spawnSync(["git", "add", "."], { cwd: repo }).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "base"], { cwd: repo }).exitCode).toBe(0);
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json() as { messages: ChatMessage[] };
      calls += 1;
      return handler(body.messages, calls);
    },
  });
  servers.push(server);
  const db = openDb(join(data, "state.sqlite3"));
  databases.push(db);
  const env: NodeJS.ProcessEnv = { PONPOKO_SURFACE_DATA_DIR: data, SYNTHETIC_API_KEY: "test", SYNTHETIC_API_BASE_URL: server.url.href };
  const track = (promise: Promise<void>) => {
    pending.add(promise);
    void promise.finally(() => pending.delete(promise));
  };
  return { root, repo, data, db, env, track };
}

async function start(f: ReturnType<typeof fixture>, jobs: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  return startFanout(f.db, { action: "start", repo_path: f.repo, jobs, ...extra }, f.track, f.env);
}

async function settled(f: ReturnType<typeof fixture>, batchId: string) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const result = getFanoutStatus(f.db, batchId);
    if (result.status !== "running") return result;
    await Bun.sleep(20);
  }
  throw new Error("Batch did not settle within the test deadline.");
}

afterEach(async () => {
  while (servers.length) servers.pop()!.stop(true);
  await Promise.allSettled([...pending]);
  pending.clear();
  while (databases.length) {
    const db = databases.pop()!;
    const sessions = db.query<{ id: string }, []>("SELECT id FROM l1_sessions WHERE use_worktree = 1 AND status != 'closed'").all();
    for (const session of sessions) {
      try {
        closeWorktreeSession(db, session.id, true);
      } catch {}
    }
    db.close();
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("fan-out control surface", () => {
  it("links requested share_paths into every worktree", async () => {
    const f = fixture((messages) => {
      const sawTool = messages.some((message) => message.role === "tool");
      return sawTool ? tool("finish_task", { summary: "Read the build artifact." }) : tool("read_file", { path: "target/release/artifact.txt" });
    });
    mkdirSync(join(f.repo, "target", "release"), { recursive: true });
    writeFileSync(join(f.repo, "target", "release", "artifact.txt"), "artifact-body\n");
    writeFileSync(join(f.repo, ".gitignore"), "target/\nnode_modules/\n");
    expect(Bun.spawnSync(["git", "add", "-A"], { cwd: f.repo }).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "ignored deps"], { cwd: f.repo }).exitCode).toBe(0);

    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Read the artifact", acceptance_commands: ["test -f base.txt"] }], { share_paths: ["target"] });
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).toBe("no_changes");
    expect(existsSync(join(job.worktree!, "target", "release", "artifact.txt"))).toBe(true);
    expect(job.checks[0].exit_code).toBe(0);
  });

  it("reports one turn_trace line per turn instead of a wall of diff", async () => {
    const f = fixture((messages, call) => {
      if (call === 1) return tool("read_file", { path: "base.txt" });
      if (call === 2) return toolMany([
        { name: "write_file", args: { path: "a.txt", content: "a\n" } },
        { name: "write_file", args: { path: "b.txt", content: "b\n" } },
      ]);
      return tool("finish_task", { summary: "Wrote two files." });
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Write two files", acceptance_commands: ["test -f a.txt"] }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).toBe("patch_ready");
    expect(job.turn_trace).toHaveLength(3);
    expect(job.turn_trace[0]).toContain("T1: read_file base.txt");
    expect(job.turn_trace[1]).toBe("T2: write_file a.txt, write_file b.txt");
    expect(job.turn_trace[2]).toContain("T3: finish_task");
    expect(job.diff_stat).toContain("a.txt");
    expect(readFileSync(job.patch_path, "utf8")).toContain("+++ b/a.txt");
    expect("diff" in job).toBe(false);
  });

  it("turns an exhausted turn budget into needs_guidance and adds turns on steer", async () => {
    const f = fixture((messages, call) => {
      const resumed = messages.some((message) => String(message.content ?? "").includes("## Resume"));
      if (resumed && call >= 4) return tool("finish_task", { summary: "Finished after extra turns." });
      if (resumed) return tool("write_file", { path: "resumed.txt", content: "resumed\n" });
      return tool("write_file", { path: `step-${call}.txt`, content: "step\n" });
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Keep writing", acceptance_commands: ["test -f resumed.txt"] }], { max_turns: 2 });
    const stopped = (await settled(f, batch.batch_id)).jobs[0];
    expect(stopped.status).toBe("needs_guidance");
    expect(stopped.turns_used).toBe(2);
    expect(stopped.blocker).toContain("turn budget");
    expect(stopped.resumable).toBe(true);

    await executeFanoutAction(f.db, { action: "steer", batch_id: batch.batch_id, job_id: "fix", feedback: "Continue and finish.", extra_turns: 4 }, f.track, f.env);
    const resumed = (await settled(f, batch.batch_id)).jobs[0];
    expect(resumed.status).toBe("patch_ready");
    expect(resumed.turns_used).toBeGreaterThan(stopped.turns_used);
    expect(resumed.changed_files).toContain("resumed.txt");
  });

  it("waits for a state change and returns at once when nothing is running", async () => {
    const f = fixture(() => tool("finish_task", { summary: "Done." }));
    const batch = await start(f, [{ id: "slow", kind: "script", command: "sleep 0.4; printf slow-ok" }]);
    const waiting = await getFanoutStatusWhenChanged(f.db, batch.batch_id, 10);
    expect(waiting.status).toBe("finished");
    expect(waiting.state_changed).toBe(true);
    expect(waiting.waited_ms).toBeGreaterThan(0);

    const immediate = await getFanoutStatusWhenChanged(f.db, batch.batch_id, 10);
    expect(immediate.waited_ms).toBe(0);
    expect(immediate.state_changed).toBe(false);
  });

  it("resumes a job that the shutdown policy interrupted", async () => {
    let resumedCalls = 0;
    const f = fixture((messages) => {
      if (messages.some((message) => String(message.content ?? "").includes("## Resume"))) {
        resumedCalls++;
        return resumedCalls === 1 ? tool("write_file", { path: "finished.txt", content: "ok\n" }) : tool("finish_task", { summary: "Finished after the interruption." });
      }
      return tool("write_file", { path: "partial.txt", content: "partial\n" });
    });
    const now = new Date().toISOString();
    f.db.query("INSERT INTO fanout_batches (id, request_json, repo_path, base_commit, heartbeat_ms) VALUES ('batch-int', ?, ?, 'head', 0)")
      .run(JSON.stringify({ path: f.repo, maxTurns: 24, jobs: [{ id: "fix", kind: "agent", task: "Write the outcome", acceptance_commands: ["test -f finished.txt"] }] }), f.repo);
    f.db.query("INSERT INTO fanout_jobs (batch_id, job_id, session_id) VALUES ('batch-int', 'fix', 'session-int')").run();
    f.db.query(`INSERT INTO l1_sessions (id, repo_path, workdir, worktree_branch, use_worktree, task, verify_command, status, turns_used, max_turns, messages_json, last_diff, last_verify_output, last_error, created_at, updated_at)
      VALUES ('session-int', ?, ?, NULL, 0, 'Write the outcome', NULL, 'needs_guidance', 1, 24, '[]', '', '', 'client closed', ?, ?)`)
      .run(f.repo, f.repo, now, now);

    expect(getFanoutStatus(f.db, "batch-int").jobs[0].status).toBe("interrupted");
    const steered = await executeFanoutAction(f.db, { action: "steer", batch_id: "batch-int", job_id: "fix", feedback: "Continue with finished.txt." }, f.track, f.env);
    expect((steered as Record<string, unknown>).resumed).toBe(true);
    const done = (await settled(f, "batch-int")).jobs[0];
    expect(done.status).toBe("patch_ready");
    expect(done.changed_files).toContain("finished.txt");
    expect(done.session_id).toBe("session-int");
  });

  it("seeds a worktree from the uncommitted working tree without touching the repo or contaminating patches", async () => {
    const f = fixture((messages, call) => {
      if (call === 1) return tool("read_file", { path: "tracked.txt" });
      if (call === 2) return tool("write_file", { path: "worker-only.txt", content: "from-worker\n" });
      return tool("finish_task", { summary: "Read the edited file and wrote worker-only.txt." });
    });
    writeFileSync(join(f.repo, "tracked.txt"), "user-edit\n");
    writeFileSync(join(f.repo, "brand-new.txt"), "untracked\n");
    const headBefore = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: f.repo, stdout: "pipe" }).stdout.toString().trim();
    const statusBefore = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: f.repo, stdout: "pipe" }).stdout.toString().trim();

    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Read tracked.txt and write worker-only.txt", acceptance_commands: ["test -f worker-only.txt"] }], { base: "working_tree" });
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).toBe("patch_ready");
    expect(job.changed_files).toEqual(["worker-only.txt"]);
    expect(readFileSync(join(job.worktree!, "tracked.txt"), "utf8")).toBe("user-edit\n");
    expect(existsSync(join(job.worktree!, "brand-new.txt"))).toBe(true);
    expect(job.preexisting_changed_files.sort()).toEqual(["brand-new.txt", "tracked.txt"]);
    expect(Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: f.repo, stdout: "pipe" }).stdout.toString().trim()).toBe(headBefore);
    expect(Bun.spawnSync(["git", "status", "--porcelain"], { cwd: f.repo, stdout: "pipe" }).stdout.toString().trim()).toBe(statusBefore);
    expect(readFileSync(join(f.repo, "tracked.txt"), "utf8")).toBe("user-edit\n");
    // Patch must apply cleanly on top of the dirty source repo without conflict.
    expect(Bun.spawnSync(["git", "apply", "--check", job.patch_path!], { cwd: f.repo }).exitCode).toBe(0);
  });

  it("stages worker patches cleanly when .gitignore ignores linked node_modules and share_paths", async () => {
    const f = fixture((messages) => {
      const wrote = messages.some((message) => message.role === "tool" && String(message.content ?? "").startsWith("Wrote "));
      return wrote
        ? tool("finish_task", { summary: "Wrote fixed.txt with ignored linked dirs present." })
        : tool("write_file", { path: "fixed.txt", content: "clean patch\n" });
    });
    writeFileSync(join(f.repo, ".gitignore"), "node_modules/\ntarget/\n");
    Bun.spawnSync(["git", "add", ".gitignore"], { cwd: f.repo });
    Bun.spawnSync(["git", "commit", "-m", "ignore deps"], { cwd: f.repo });
    mkdirSync(join(f.repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(f.repo, "node_modules", "pkg", "index.js"), "export const x = 1;\n");
    mkdirSync(join(f.repo, "target", "debug"), { recursive: true });
    writeFileSync(join(f.repo, "target", "debug", "artifact.o"), "bin");

    const batch = await start(
      f,
      [{ id: "fix", kind: "agent", task: "Write fixed.txt", acceptance_commands: ["test -f fixed.txt"] }],
      { base: "working_tree", share_paths: ["target"] },
    );
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).toBe("patch_ready");
    expect(job.changed_files).toEqual(["fixed.txt"]);
    expect(job.patch_path).toBeTruthy();

    const brief = getFanoutStatus(f.db, batch.batch_id, true);
    expect(brief.jobs[0].status).toBe("patch_ready");
    expect(brief.jobs[0].changed_files).toEqual(["fixed.txt"]);
    expect("turn_trace" in brief.jobs[0]).toBe(false);
    expect("last_check" in brief.jobs[0]).toBe(true);
  });

  it("supports prefetch_files, auto_resume, and clear directory errors on write_file", async () => {
    let sawPrefetched = false;
    let dirErrorText = "";
    let step = 0;
    const f = fixture((messages) => {
      if (step === 0) {
        const userMsg = String(messages.find((m) => m.role === "user")?.content ?? "");
        sawPrefetched = userMsg.includes("1: hello") && userMsg.includes("do NOT call read_file");
      }
      step += 1;
      if (step <= 8) return tool("list_files", { path: "." });
      if (step === 9) return tool("write_file", { path: "sub", content: "oops" });
      if (step === 10) {
        dirErrorText = String(messages[messages.length - 1]?.content ?? "");
        return tool("write_file", { path: "sub/out.txt", content: "ok\n" });
      }
      return tool("finish_task", { summary: "Recovered via auto_resume and fixed directory write." });
    });
    mkdirSync(join(f.repo, "sub"), { recursive: true });
    writeFileSync(join(f.repo, "sub", "keep.txt"), "keep\n");
    writeFileSync(join(f.repo, "prefetched.txt"), "hello\nworld\n");
    Bun.spawnSync(["git", "add", "."], { cwd: f.repo });
    Bun.spawnSync(["git", "commit", "-m", "add files"], { cwd: f.repo });

    const batch = await start(f, [{
      id: "fix",
      kind: "agent",
      task: "Write sub/out.txt",
      prefetch_files: ["prefetched.txt"],
      auto_resume: 1,
      acceptance_commands: ["test -f sub/out.txt"],
    }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(sawPrefetched).toBe(true);
    expect(dirErrorText).toContain("is a directory, not a file");
    expect(job.status).toBe("patch_ready");
    expect(job.changed_files).toEqual(["sub/out.txt"]);
  });

  it("auto-links nested node_modules (e.g. app/node_modules) without explicit share_paths", async () => {
    let sawLinked = false;
    const f = fixture((messages) => {
      const sys = String(messages.find((m) => m.role === "system")?.content ?? "");
      sawLinked = sys.includes("app/node_modules");
      const wrote = messages.some((m) => m.role === "tool" && String(m.content ?? "").startsWith("Wrote "));
      return wrote
        ? tool("finish_task", { summary: "Verified nested app/node_modules." })
        : tool("write_file", { path: "app/ok.txt", content: "ok\n" });
    });
    mkdirSync(join(f.repo, "app", "node_modules", "fake-pkg"), { recursive: true });
    writeFileSync(join(f.repo, "app", "node_modules", "fake-pkg", "index.js"), "export const ok = 1;\n");
    writeFileSync(join(f.repo, ".gitignore"), "app/node_modules/\n");
    writeFileSync(join(f.repo, "app", "readme.txt"), "hi\n");
    Bun.spawnSync(["git", "add", ".gitignore", "app/readme.txt"], { cwd: f.repo });
    Bun.spawnSync(["git", "commit", "-m", "nested app"], { cwd: f.repo });

    const batch = await start(f, [{
      id: "nested",
      kind: "agent",
      task: "Write app/ok.txt",
      acceptance_commands: ["test -f app/node_modules/fake-pkg/index.js && test -f app/ok.txt"],
    }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(sawLinked).toBe(true);
    expect(job.status).toBe("patch_ready");
    expect(job.changed_files).toEqual(["app/ok.txt"]);
  });

  it("auto-links multi-language dependency dirs (.venv) up to depth 4 and leaves git-tracked vendor untouched", async () => {
    const f = fixture((messages) => {
      const wrote = messages.some((m) => m.role === "tool" && String(m.content ?? "").startsWith("Wrote "));
      return wrote
        ? tool("finish_task", { summary: "Verified depth-4 .venv and tracked vendor." })
        : tool("write_file", { path: "done.txt", content: "ok\n" });
    });
    mkdirSync(join(f.repo, "a", "b", "c", "d", ".venv", "bin"), { recursive: true });
    writeFileSync(join(f.repo, "a", "b", "c", "d", ".venv", "bin", "python"), "py\n");
    mkdirSync(join(f.repo, "vendor"), { recursive: true });
    writeFileSync(join(f.repo, "vendor", "tracked.go"), "package vendor\n");
    writeFileSync(join(f.repo, ".gitignore"), "a/b/c/d/.venv/\n");
    Bun.spawnSync(["git", "add", ".gitignore", "vendor/tracked.go"], { cwd: f.repo });
    Bun.spawnSync(["git", "commit", "-m", "deep venv and tracked vendor"], { cwd: f.repo });

    const batch = await start(f, [{
      id: "multi-lang",
      kind: "agent",
      task: "Write done.txt",
      acceptance_commands: ["test -f a/b/c/d/.venv/bin/python && test -f vendor/tracked.go && test -f done.txt"],
    }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).toBe("patch_ready");
    expect(job.changed_files).toEqual(["done.txt"]);
  });

  it("materializes .worktreeinclude files and dirs without leaking them into patches and isolates CoW writes on macOS", async () => {
    const f = fixture((messages) => {
      const wrote = messages.some((m) => m.role === "tool" && String(m.content ?? "").startsWith("Wrote "));
      return wrote
        ? tool("finish_task", { summary: "Verified .worktreeinclude and CoW isolation." })
        : tool("write_file", { path: "work.txt", content: "work\n" });
    });
    writeFileSync(join(f.repo, ".worktreeinclude"), "# comments ignored\n.env.*\ncustom_cache/\n");
    writeFileSync(join(f.repo, ".env.local"), "SECRET=123\n");
    mkdirSync(join(f.repo, "custom_cache"), { recursive: true });
    writeFileSync(join(f.repo, "custom_cache", "state.txt"), "source-state\n");
    writeFileSync(join(f.repo, ".gitignore"), ".env.*\ncustom_cache/\n");
    Bun.spawnSync(["git", "add", ".gitignore", ".worktreeinclude"], { cwd: f.repo });
    Bun.spawnSync(["git", "commit", "-m", "add worktreeinclude"], { cwd: f.repo });

    const batch = await start(f, [{
      id: "wt-include",
      kind: "agent",
      task: "Write work.txt",
      acceptance_commands: [
        "test -f .env.local && test -f custom_cache/state.txt && echo mutated > custom_cache/state.txt && test -f work.txt",
      ],
    }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).toBe("patch_ready");
    expect(job.changed_files).toEqual(["work.txt"]);
    if (process.platform === "darwin") {
      // On macOS APFS, CoW clone isolates worker writes from the source repo.
      expect(readFileSync(join(f.repo, "custom_cache", "state.txt"), "utf8")).toBe("source-state\n");
    }
  });

  it("reports live progress while running, remembers repo share_paths, auto-extracts L2 fixes, and prunes stale memory", async () => {
    let releaseTurn2!: () => void;
    const turn2Gate = new Promise<void>((resolve) => { releaseTurn2 = resolve; });
    let callNum = 0;
    const f = fixture((messages) => {
      callNum += 1;
      if (callNum === 1) return tool("write_file", { path: "live.txt", content: "v1\n" });
      if (callNum === 2) return tool("ask_master", { question: "Need target dir path" });
      return tool("finish_task", { summary: "Recovered after steer." });
    });
    // Override with an async-gated server for turn 2 so we can inspect live running state after turn 1.
    const gatedServer = Bun.serve({
      port: 0,
      async fetch() {
        callNum += 1;
        if (callNum === 1) return tool("write_file", { path: "live.txt", content: "v1\n" });
        if (callNum === 2) {
          await turn2Gate;
          return tool("ask_master", { question: "Need target dir path" });
        }
        return tool("finish_task", { summary: "Recovered after steer." });
      },
    });
    servers.push(gatedServer);
    f.env.SYNTHETIC_API_BASE_URL = gatedServer.url.href;

    mkdirSync(join(f.repo, "build_cache"), { recursive: true });
    writeFileSync(join(f.repo, "build_cache", "k.txt"), "cached\n");
    writeFileSync(join(f.repo, ".gitignore"), "build_cache/\n");
    Bun.spawnSync(["git", "add", ".gitignore"], { cwd: f.repo });
    Bun.spawnSync(["git", "commit", "-m", "ignore build_cache"], { cwd: f.repo });

    // Record prior uses so the 3rd use triggers worktreeinclude_suggestions.
    recordRepoSharePaths(f.db, f.repo, ["build_cache"]);
    recordRepoSharePaths(f.db, f.repo, ["build_cache"]);

    const batch = await start(
      f,
      [{ id: "live", kind: "agent", task: "Write live.txt", acceptance_commands: ["test -f live.txt && test -f build_cache/k.txt"] }],
      { share_paths: ["build_cache"] },
    );

    // Wait until turn 1 has persisted live progress while turn 2 is gated.
    let liveBrief: ReturnType<typeof getFanoutStatus> | null = null;
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      const snap = getFanoutStatus(f.db, batch.batch_id, true);
      if (snap.jobs[0].status === "running" && snap.jobs[0].turns_used >= 1) {
        liveBrief = snap;
        break;
      }
      await Bun.sleep(20);
    }
    expect(liveBrief).not.toBeNull();
    expect(liveBrief!.jobs[0].turns_used).toBe(1);
    expect(liveBrief!.jobs[0].changed_files).toContain("live.txt");
    expect(liveBrief!.jobs[0].last_turn_summary).toContain("write_file live.txt");
    expect(liveBrief!.worktreeinclude_suggestions).toContain("build_cache");

    // Release turn 2 -> job stops with needs_guidance -> steer -> auto-records L2 fix on recovery.
    releaseTurn2();
    const stopped = (await settled(f, batch.batch_id)).jobs[0];
    expect(stopped.status).toBe("needs_guidance");

    await executeFanoutAction(f.db, {
      action: "steer",
      batch_id: batch.batch_id,
      job_id: "live",
      feedback: "Use build_cache/k.txt and finish.",
    }, f.track, f.env);
    const recovered = (await settled(f, batch.batch_id)).jobs[0];
    expect(recovered.status).toBe("patch_ready");

    const l2 = listL2Memories(f.db);
    expect(l2.length).toBeGreaterThanOrEqual(1);
    expect(l2[0].resolution).toContain("build_cache/k.txt");

    // Prune with far-future timestamp should clean stale single-hit L2 entries.
    const pruned = pruneMemory(f.db, { nowMs: Date.now() + 40 * 86_400_000, l2MaxAgeDays: 30 });
    expect(pruned.l2_pruned).toBeGreaterThanOrEqual(1);
  });

  it("cancels running script subprocesses immediately, exposes current_activity, and closes cleanly with compact output", async () => {
    const f = fixture(() => tool("finish_task", { summary: "unused" }));
    const batch = await start(f, [{ id: "slow", kind: "script", command: "sleep 30" }]);

    // Wait for the script to start and report current_activity.
    let sawActivity = "";
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      const snap = getFanoutStatus(f.db, batch.batch_id, true);
      if (snap.jobs[0].current_activity?.includes("running_script")) {
        sawActivity = snap.jobs[0].current_activity;
        break;
      }
      await Bun.sleep(25);
    }
    expect(sawActivity).toContain("running_script");

    const startedCancel = Date.now();
    await executeFanoutAction(f.db, { action: "cancel", batch_id: batch.batch_id, job_id: "slow" }, f.track, f.env);
    const closed = await executeFanoutAction(f.db, { action: "close", batch_id: batch.batch_id }, f.track, f.env) as {
      batch_id: string;
      closed_jobs: string[];
      cleaned_worktrees: string[];
      jobs: Array<{ id: string; status: string; closed: boolean }>;
    };
    expect(Date.now() - startedCancel).toBeLessThan(3_000);
    expect(closed.closed_jobs).toEqual(["slow"]);
    expect(closed.cleaned_worktrees).toEqual(["slow"]);
    expect(closed.jobs[0].closed).toBe(true);
    expect("turn_trace" in closed.jobs[0]).toBe(false);
  });

  it("supports wait_for batch_done and compact heartbeat on brief state_changed=false", async () => {
    const f = fixture(() => tool("finish_task", { summary: "unused" }));
    const batch = await start(f, [
      { id: "fast", kind: "script", command: "echo ok" },
      { id: "slow", kind: "script", command: "sleep 2" },
    ]);

    // Wait 1s with brief:true while slow is still running -> should return compact heartbeat without verbose fields.
    const heartbeat = await getFanoutStatusWhenChanged(f.db, batch.batch_id, 1, true, "batch_done");
    if (!heartbeat.state_changed) {
      expect("diff_stat" in heartbeat.jobs[0]).toBe(false);
      expect("blocker" in heartbeat.jobs[0]).toBe(false);
      expect("changed_files" in heartbeat.jobs[0]).toBe(false);
    }

    // Wait for batch_done -> waits until slow completes too.
    const done = await getFanoutStatusWhenChanged(f.db, batch.batch_id, 10, true, "batch_done");
    expect(done.status).toBe("finished");
    expect(done.jobs.every((job) => job.status === "completed")).toBe(true);
  });

  it("supports per-job share_paths overrides and reports linked_paths in status", async () => {
    const f = fixture(() => tool("finish_task", { summary: "Done." }));
    mkdirSync(join(f.repo, "app", "node_modules", "react"), { recursive: true });
    writeFileSync(join(f.repo, "app", "node_modules", "react", "index.js"), "export default {};\n");
    mkdirSync(join(f.repo, "rust_target", "debug"), { recursive: true });
    writeFileSync(join(f.repo, "rust_target", "debug", "bin"), "elf");
    writeFileSync(join(f.repo, ".gitignore"), "app/node_modules/\nrust_target/\n");
    writeFileSync(join(f.repo, "app", "readme.txt"), "hi\n");
    Bun.spawnSync(["git", "add", ".gitignore", "app/readme.txt"], { cwd: f.repo });
    Bun.spawnSync(["git", "commit", "-m", "monorepo"], { cwd: f.repo });

    const batch = await start(f, [
      { id: "rust", kind: "script", share_paths: ["rust_target"], command: "test -f rust_target/debug/bin && test -f app/node_modules/react/index.js" },
      { id: "ts", kind: "script", command: "test ! -e rust_target && test -f app/node_modules/react/index.js" },
    ]);
    const done = await settled(f, batch.batch_id);
    const rust = done.jobs.find((j) => j.id === "rust")!;
    const ts = done.jobs.find((j) => j.id === "ts")!;
    expect(rust.status).toBe("completed");
    expect(ts.status).toBe("completed");
    expect(rust.linked_paths).toContain("rust_target");
    expect(rust.linked_paths).toContain("app/node_modules");
    expect(ts.linked_paths).toContain("app/node_modules");
    expect(ts.linked_paths).not.toContain("rust_target");
  });

  it("breaks repeat-verify loops across interleaved reads and post-write read-only spirals", async () => {
    let sawLanguageRule = false;
    let verifyStep = 0;
    const f1 = fixture((messages) => {
      if (verifyStep === 0) {
        const sys = String(messages.find((m) => m.role === "system")?.content ?? "");
        sawLanguageRule = sys.includes("same language as the task prompt");
      }
      verifyStep += 1;
      // Odd turns run failing script; even turns read a file (previously reset sameErrorStreak).
      return verifyStep % 2 === 1
        ? tool("run_script", { script: "test" })
        : tool("read_file", { path: "base.txt" });
    });
    const b1 = await start(f1, [{
      id: "repeat-err",
      kind: "agent",
      task: "Fix tests",
      scripts: { test: "echo 'Cannot find module react' >&2; exit 1" },
    }]);
    const j1 = (await settled(f1, b1.batch_id)).jobs[0];
    expect(sawLanguageRule).toBe(true);
    expect(j1.status).toBe("needs_guidance");
    expect(j1.turns_used).toBe(5);
    expect(j1.blocker).toContain("Verification failed with the same error 3 times");

    // Post-write read-only loop (> 10 consecutive read-only turns after writing a file).
    let loopStep = 0;
    const f2 = fixture(() => {
      loopStep += 1;
      if (loopStep === 1) return tool("write_file", { path: "edited.txt", content: "v1\n" });
      return tool("read_file", { path: "base.txt" });
    });
    const b2 = await start(f2, [{ id: "read-loop", kind: "agent", task: "Edit and verify" }]);
    const j2 = (await settled(f2, b2.batch_id)).jobs[0];
    expect(j2.status).toBe("needs_guidance");
    expect(j2.turns_used).toBe(12);
    expect(j2.blocker).toContain("consecutive read-only turns");
    expect(j2.changed_files).toEqual(["edited.txt"]);
  });

  it("keeps working_tree patch empty for read-only workers even with renames and untracked directories", async () => {
    const f = fixture((messages, call) => {
      if (call === 1) return tool("read_file", { path: "renamed.txt" });
      return tool("ask_master", { question: "Diagnosis complete without edits." });
    });
    expect(Bun.spawnSync(["git", "mv", "tracked.txt", "renamed.txt"], { cwd: f.repo }).exitCode).toBe(0);
    mkdirSync(join(f.repo, "new_folder", "nested"), { recursive: true });
    writeFileSync(join(f.repo, "new_folder", "nested", "untracked.txt"), "hello\n");

    const batch = await start(
      f,
      [{ id: "diagnose", kind: "agent", task: "Diagnose without editing" }],
      { base: "working_tree" },
    );
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).toBe("needs_guidance");
    expect(job.changed_files).toEqual([]);
    expect(job.patch_path).toBeUndefined();
    expect(job.preexisting_changed_files).toContain("new_folder/nested/untracked.txt");
  });

  it("cancels an in-flight stalled SSE model stream immediately and closes cleanly", async () => {
    const f = fixture(() => tool("finish_task", { summary: "unused" }));
    let streamStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => { streamStarted = resolve; });
    const stalledServer = Bun.serve({
      port: 0,
      fetch(req) {
        streamStarted();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
            req.signal.addEventListener("abort", () => {
              try {
                controller.close();
              } catch {}
            });
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    servers.push(stalledServer);
    f.env.SYNTHETIC_API_BASE_URL = stalledServer.url.href;

    const batch = await start(f, [{ id: "stalled", kind: "agent", task: "Do work" }]);
    await startedPromise;
    const cancelStarted = Date.now();
    const cancelled = await executeFanoutAction(f.db, { action: "cancel", batch_id: batch.batch_id, job_id: "stalled" }, f.track, f.env) as {
      jobs: Array<{ id: string; status: string }>;
    };
    expect(Date.now() - cancelStarted).toBeLessThan(2_000);
    expect(cancelled.jobs[0].status).toBe("cancelled");

    const closed = await executeFanoutAction(f.db, { action: "close", batch_id: batch.batch_id }, f.track, f.env) as {
      closed_jobs: string[];
    };
    expect(closed.closed_jobs).toEqual(["stalled"]);
  });

  it("retries once with reasoning_effort=low after a stream stall and stops cleanly as needs_guidance if stall repeats", async () => {
    const seenEfforts: string[] = [];
    let attempt = 0;
    const f1 = fixture(() => tool("finish_task", { summary: "unused" }));
    const recoverServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { reasoning_effort?: string };
        seenEfforts.push(body.reasoning_effort ?? "");
        attempt += 1;
        if (attempt === 1) {
          // Stall on first call with keepalive-only SSE stream.
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
              req.signal.addEventListener("abort", () => {
                try { controller.close(); } catch {}
              });
            },
          });
          return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
        }
        if (attempt === 2) return tool("write_file", { path: "recovered.txt", content: "ok\n" });
        return tool("finish_task", { summary: "Recovered after stream stall." });
      },
    });
    servers.push(recoverServer);
    f1.env.SYNTHETIC_API_BASE_URL = recoverServer.url.href;
    f1.env.SYNTHETIC_STREAM_IDLE_TIMEOUT_MS = "120";

    const b1 = await start(f1, [{ id: "guard", kind: "agent", task: "Write recovered.txt", acceptance_commands: ["test -f recovered.txt"] }]);
    const j1 = (await settled(f1, b1.batch_id)).jobs[0];
    expect(j1.status).toBe("patch_ready");
    expect(j1.changed_files).toEqual(["recovered.txt"]);
    // Turn 1 tried medium -> stalled -> retried low -> Turn 2 stayed on low.
    expect(seenEfforts).toEqual(["medium", "low", "low"]);

    // Second scenario: both initial and low-reasoning retry stall -> needs_guidance with timeout_stage: model_call.
    const repeatEfforts: string[] = [];
    const f2 = fixture(() => tool("finish_task", { summary: "unused" }));
    const alwaysStallServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { reasoning_effort?: string };
        repeatEfforts.push(body.reasoning_effort ?? "");
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
            req.signal.addEventListener("abort", () => {
              try { controller.close(); } catch {}
            });
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    servers.push(alwaysStallServer);
    f2.env.SYNTHETIC_API_BASE_URL = alwaysStallServer.url.href;
    f2.env.SYNTHETIC_STREAM_IDLE_TIMEOUT_MS = "100";

    const b2 = await start(f2, [{ id: "stuck", kind: "agent", task: "Do work" }]);
    const j2 = (await settled(f2, b2.batch_id)).jobs[0];
    expect(repeatEfforts).toEqual(["medium", "low"]);
    expect(j2.status).toBe("needs_guidance");
    expect(j2.timeout_stage).toBe("model_call");
    expect(j2.resumable).toBe(true);
    expect(j2.blocker).toContain("stalled twice");
  });

  it("returns a compact summary from action=steer matching close", async () => {
    let call = 0;
    const f = fixture(() => {
      call += 1;
      if (call === 1) return tool("write_file", { path: "part.txt", content: "v1\n" });
      if (call === 2) return tool("ask_master", { question: "Need direction" });
      return tool("finish_task", { summary: "Done after steer." });
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Do work", acceptance_commands: ["test -f part.txt"] }]);
    const stopped = (await settled(f, batch.batch_id)).jobs[0];
    expect(stopped.status).toBe("needs_guidance");

    const steered = await executeFanoutAction(
      f.db,
      { action: "steer", batch_id: batch.batch_id, job_id: "fix", feedback: "Finish now." },
      f.track,
      f.env,
    ) as Record<string, unknown>;

    expect(steered.batch_id).toBe(batch.batch_id);
    expect(steered.steered_job_id).toBe("fix");
    expect(steered.resumed).toBe(true);
    expect("overlaps" in steered).toBe(false);
    expect("promotion_candidates" in steered).toBe(false);
    const jobs = steered.jobs as Array<Record<string, unknown>>;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: "fix", closed: false });
    expect("turn_trace" in jobs[0]).toBe(false);
    expect("checks" in jobs[0]).toBe(false);
    expect("diff_stat" in jobs[0]).toBe(false);
    expect("blocker" in jobs[0]).toBe(false);
    expect("worktree" in jobs[0]).toBe(false);

    const done = (await settled(f, batch.batch_id)).jobs[0];
    expect(done.status).toBe("patch_ready");
  });

  it("surfaces l3_promotion_ready seamlessly on start and close and injects promoted repo L3 into subsequent workers", async () => {
    let sawRepoRule = false;
    const f = fixture((messages) => {
      const sys = String(messages.find((m) => m.role === "system")?.content ?? "");
      if (sys.includes("Always verify with bun test ./test/")) sawRepoRule = true;
      return tool("finish_task", { summary: "Done." });
    });

    // Record the same repo fix 3 times so it reaches default promotion threshold (3).
    for (let i = 0; i < 3; i += 1) {
      recordL2Memory(f.db, {
        scope: f.repo,
        signature: "bare bun test path filter",
        root_cause: "bun test treated test/a.ts as a regex filter",
        resolution: "Always verify with bun test ./test/ prefix",
      });
    }

    // 1. start surfaces l3_promotion_ready so Frontier can synthesize while the worker spins up.
    const started = await start(f, [{ id: "j1", kind: "script", command: "echo ok" }]) as Record<string, unknown>;
    const startBundle = started.l3_promotion_ready as {
      scope: string;
      candidates: Array<{ id: number; root_cause: string; resolution: string; occurrences: number }>;
      instruction: string;
    };
    expect(startBundle).toBeTruthy();
    expect(startBundle.candidates).toHaveLength(1);
    expect(startBundle.candidates[0].root_cause).toContain("regex filter");
    expect(startBundle.candidates[0].resolution).toContain("./test/");

    await settled(f, String(started.batch_id));

    // 2. close also surfaces l3_promotion_ready if not yet handled.
    const closed = await executeFanoutAction(f.db, { action: "close", batch_id: started.batch_id }, f.track, f.env) as Record<string, unknown>;
    const closeBundle = closed.l3_promotion_ready as typeof startBundle;
    expect(closeBundle).toBeTruthy();
    expect(closeBundle.candidates[0].id).toBe(startBundle.candidates[0].id);

    // 3. Frontier silently promotes the distilled rule into repo-scoped L3.
    toolMemory(f.db, {
      action: "promote_l3",
      scope: closeBundle.scope,
      content: "Always verify with bun test ./test/ prefix.",
      source_l2_ids: closeBundle.candidates.map((c) => c.id),
      note: "Auto-synthesized from repeated bun test path issue",
    });

    // 4. Next start has NO l3_promotion_ready, and the worker immediately receives the new repo L3 rule!
    const nextBatch = await start(f, [{ id: "j2", kind: "agent", task: "Run check" }]) as Record<string, unknown>;
    expect("l3_promotion_ready" in nextBatch).toBe(false);
    await settled(f, String(nextBatch.batch_id));
    expect(sawRepoRule).toBe(true);

    const closedNext = await executeFanoutAction(f.db, { action: "close", batch_id: nextBatch.batch_id }, f.track, f.env) as Record<string, unknown>;
    expect("l3_promotion_ready" in closedNext).toBe(false);
  });

  it("short-circuits redundant reads of prefetched files, reminds on out-of-scope reads, and appends soft test-quality warnings", async () => {
    let lastMessages: Array<{ role: string; content?: unknown }> = [];
    let step = 0;
    const f = fixture((messages) => {
      lastMessages = messages;
      step += 1;
      // T1: redundantly re-read a COMPLETE prefetched file
      if (step === 1) return tool("read_file", { path: "src/target.tsx" });
      // T2 & T3: read two files outside owned_paths -> T3 should trigger scope reminder AND prefetch early nudge
      if (step === 2) return tool("read_file", { path: "rust/lib.rs" });
      if (step === 3) return tool("read_file", { path: "i18n/en.json" });
      // T4: write a test file with source-grepping + global state mutation without cleanup
      if (step === 4) {
        return tool("write_file", {
          path: "src/target.test.ts",
          content: `import { readFileSync } from "node:fs";\nuseStore.setState({ a: 1 });\nconst s = readFileSync("src/target.tsx", "utf8");\nexpect(s).not.toContain("OldRow");\n`,
        });
      }
      return tool("finish_task", { summary: "Done." });
    });

    mkdirSync(join(f.repo, "src"), { recursive: true });
    mkdirSync(join(f.repo, "rust"), { recursive: true });
    mkdirSync(join(f.repo, "i18n"), { recursive: true });
    writeFileSync(join(f.repo, "src", "target.tsx"), "export const Target = () => null;\n");
    writeFileSync(join(f.repo, "rust", "lib.rs"), "pub fn helper() {}\n");
    writeFileSync(join(f.repo, "i18n", "en.json"), "{\"ok\": \"OK\"}\n");
    Bun.spawnSync(["git", "add", "."], { cwd: f.repo });
    Bun.spawnSync(["git", "commit", "-m", "add fixture files"], { cwd: f.repo });

    const batch = await start(f, [{
      id: "scoped",
      kind: "agent",
      task: "Update src/target.tsx",
      prefetch_files: ["src/target.tsx"],
      owned_paths: ["src/**"],
    }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    const toolOutputs = lastMessages.filter((m) => m.role === "tool").map((m) => String(m.content ?? ""));
    const userNudges = lastMessages.filter((m) => m.role === "user").map((m) => String(m.content ?? ""));
    expect(job.status).toBe("needs_review");
    expect(toolOutputs[0]).toContain("Already preloaded in full");
    expect(toolOutputs[2]).toContain("Scope reminder");
    expect(userNudges.some((msg) => msg.includes("3 turns reading"))).toBe(true);
    expect(toolOutputs[3]).toContain("[Test quality warning]");
    expect(toolOutputs[3]).toContain("source-file string matching");
    expect(toolOutputs[3]).toContain("afterEach/beforeEach/finally");
  });

  it("validates reasoning_effort on steer and rejects it on cancel/close", () => {
    const ok = parseFanoutPayload({
      action: "steer",
      batch_id: "batch-1",
      job_id: "fix",
      feedback: "Try harder",
      reasoning_effort: "medium",
    });
    expect(ok).toMatchObject({ action: "steer", reasoning_effort: "medium" });

    expect(() => parseFanoutPayload({
      action: "cancel",
      batch_id: "batch-1",
      reasoning_effort: "high",
    })).toThrow();
  });

  it("respects global config on start and escalates reasoning_effort when steering a stopped job", async () => {
    const seenEfforts: string[] = [];
    let callCount = 0;
    const f = fixture((_messages) => {
      callCount += 1;
      if (callCount === 1) return tool("ask_master", { question: "Need deeper reasoning to finish." });
      if (callCount === 2) return tool("write_file", { path: "note.txt", content: "resolved\n" });
      return tool("finish_task", { summary: "Done with deeper reasoning." });
    });
    updateSettings(f.db, { reasoning_effort: "none" });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body && typeof init.body === "string") {
        const body = JSON.parse(init.body) as { reasoning_effort?: string };
        if (body.reasoning_effort) seenEfforts.push(body.reasoning_effort);
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    try {
      const batch = await start(f, [{ id: "fix", kind: "agent", task: "Solve tricky bug" }]);
      const stopped = (await settled(f, batch.batch_id)).jobs[0];
      expect(stopped.status).toBe("needs_guidance");
      expect(stopped.reasoning_effort).toBe("none");

      const steered = await executeFanoutAction(f.db, {
        action: "steer",
        batch_id: batch.batch_id,
        job_id: "fix",
        feedback: "Escalate and finish.",
        reasoning_effort: "medium",
      }, () => {}, f.env) as Record<string, unknown>;
      expect(steered.reasoning_effort).toBe("medium");

      const done = (await settled(f, batch.batch_id)).jobs[0];
      expect(done.status).toBe("needs_review");
      expect(done.reasoning_effort).toBe("medium");
      expect(seenEfforts).toEqual(["none", "medium", "medium"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
