import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeWorktreeSession } from "../src/core/agent-tools.ts";
import { openDb } from "../src/core/db.ts";
import { executeFanoutAction } from "../src/core/fanout-control.ts";
import { getFanoutStatus, getFanoutStatusWhenChanged } from "../src/core/fanout.ts";
import { cleanupFixtures, fixture, gate, modelTool, settled, start, type RequestBody } from "./fanout-harness.ts";

afterEach(cleanupFixtures);

it("starts parallel MCP workers, delivers applicable patches including new files, and deduplicates a retry", async () => {
  const home = mkdtempSync(join(tmpdir(), "smcp-fanout-test-"));
  const repo = join(home, "repo");
  const data = join(home, "data");
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    expect(result.stderr.toString(), args.join(" ")).not.toContain("fatal:");
    expect(result.exitCode, args.join(" ")).toBe(0);
    return result.stdout.toString();
  };
  git(home, "init", repo);
  writeFileSync(join(repo, "base.txt"), "original\n");
  git(repo, "add", "base.txt");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "base");
  const head = git(repo, "rev-parse", "HEAD").trim();

  const started = new Set<string>();
  let release!: () => void;
  const bothStarted = new Promise<void>((resolve) => { release = resolve; });
  let acceptedShellTool = false;
  const seenBodies: Array<{ model: string; max_tokens: number }> = [];
  const server = Bun.serve({ port: 0, async fetch(req) {
    const input = await req.json() as { model: string; max_tokens: number; tools: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: string }> };
    seenBodies.push(input);
    acceptedShellTool ||= input.tools.some(({ function: fn }) => fn.name === "run_command");
    const task = input.messages[1].content.includes("Create beta") ? "beta" : "alpha";
    const tools = input.messages.filter(({ role }) => role === "tool");
    if (!tools.length) {
      started.add(task);
      if (started.size === 2) release();
      await bothStarted;
    }
    const call = (name: string, args: Record<string, string>, id: string) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
    return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: tools.length
      ? [call("finish_task", { summary: `Edited ${task}` }, "finish")]
      : [call("write_file", { path: `${task}.txt`, content: `${task}\n` }, "new"),
        call("edit_file", { path: "base.txt", target: "original", replacement: `${task} change` }, "edit")] } }] });
  } });
  const dbPath = join(data, "synthetic-mcp.sqlite3");
  const db = openDb(dbPath);
  try {
    const args = { action: "start", batch_id: "test-batch", repo_path: repo, jobs: [
      { id: "alpha", kind: "agent", task: "Create alpha", acceptance_commands: ["test -f alpha.txt"] },
      { id: "beta", kind: "agent", task: "Create beta", acceptance_commands: ["test -f beta.txt"] },
    ] };
    const call = (id: number, name: string, args: object) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const frames = [call(1, "synthetic_fanout", args), call(2, "synthetic_fanout", args)];
    const env = { ...process.env, PONPOKO_SURFACE_DATA_DIR: data, SYNTHETIC_API_KEY: "fake-key", SYNTHETIC_API_BASE_URL: server.url.href };
    const proc = Bun.spawn([process.execPath, "src/mcp.ts"], {
      env, stdin: new Blob([frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n"]), stdout: "pipe", stderr: "inherit",
    });
    const timer = setTimeout(() => proc.kill(), 3_000);
    const lines = await new Response(proc.stdout).text().finally(() => clearTimeout(timer));
    const replies = lines.trim().split("\n").map((line) => JSON.parse(line));
    expect(await proc.exited).toBe(0);
    const start = JSON.parse(replies.find((r) => r.id === 1).result.content[0].text);
    const retried = JSON.parse(replies.find((r) => r.id === 2).result.content[0].text);
    expect(start.status).toBe("running");
    expect(start.jobs.map((job: { session_id: string }) => job.session_id)).toEqual(retried.jobs.map((job: { session_id: string }) => job.session_id));
    const conflict = Bun.spawnSync([process.execPath, "src/mcp.ts"], {
      env, stdin: Buffer.from(JSON.stringify(call(3, "synthetic_fanout", { ...args, max_turns: 5 })) + "\n"), stdout: "pipe",
    });
    expect(JSON.parse(conflict.stdout.toString()).result.isError).toBe(true);
    const finished = getFanoutStatus(db, args.batch_id);
    expect(finished.status).toBe("finished");
    expect(finished.base_commit).toBe(head);
    expect(finished.overlaps).toEqual([{ path: "base.txt", jobs: ["alpha", "beta"] }]);
    expect(started.size).toBe(2);
    expect(acceptedShellTool).toBe(false);
    expect(seenBodies.length).toBeGreaterThan(0);
    expect(seenBodies.every((body) => body.model === "syn:large:text" && body.max_tokens === 65536)).toBe(true);
    for (const job of finished.jobs) {
      expect(job.status).toBe("patch_ready");
      if (!("patch_path" in job) || !job.patch_path || !job.worktree) throw new Error("Missing patch receipt");
      expect(git(job.worktree, "rev-parse", "HEAD").trim()).toBe(head);
      expect(readFileSync(join(job.worktree, `${job.id}.txt`), "utf8")).toBe(`${job.id}\n`);
      git(repo, "apply", "--check", job.patch_path);
      expect(readFileSync(job.patch_path, "utf8")).toContain(`new file mode`);
    }
    expect(git(repo, "status", "--porcelain")).toBe("");
  } finally {
    server.stop(true);
    const sessionIds = db.query<{ session_id: string }, []>("SELECT session_id FROM fanout_jobs WHERE result_json IS NOT NULL").all();
    sessionIds.forEach(({ session_id }) => closeWorktreeSession(db, session_id, true));
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

describe("worker progress evidence", () => {
  it("tracks real content revisions and keeps late edits resumable after a soft signal", async () => {
    const requests: RequestBody[] = [];
    let noOpRevision = -1;
    let f!: ReturnType<typeof fixture>;
    f = fixture((body) => {
      requests.push(body);
      const call = requests.length;
      if (call === 1) return modelTool("write_file", { path: "result.txt", content: "v1\n" });
      if (call === 2) return modelTool("run_script", { script: "check" });
      if (call === 3 || call === 4) return modelTool("read_file", { path: "result.txt" });
      if (call === 5) return modelTool("write_file", { path: "result.txt", content: "v1\n" });
      if (call === 6) {
        const saved = f.db.query<{ progress_json: string }, []>("SELECT progress_json FROM l1_sessions LIMIT 1").get()!.progress_json;
        const progress = JSON.parse(saved) as { edit_revision: number };
        noOpRevision = progress.edit_revision;
        return modelTool("edit_file", { path: "result.txt", target: "v1", replacement: "v2" });
      }
      if (call === 7) return modelTool("run_script", { script: "check" });
      return modelTool("finish_task", { summary: "Finished after a legitimate late edit." });
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Verify and edit if required", scripts: { check: "printf 'warning\\nresult.txt:1:1\\nref changed\\n'" }, acceptance_commands: ["grep -q v2 result.txt"] }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).toBe("patch_ready");
    expect(noOpRevision).toBe(1);
    const progressRaw = f.db.query<{ progress_json: string }, [string]>("SELECT progress_json FROM l1_sessions WHERE id = ?").get(job.session_id)!.progress_json;
    const progress = JSON.parse(progressRaw) as { edit_revision: number; first_green_turn: number; green_turn: number; checks_by_script: Record<string, { revision: number; log_path: string }> };
    expect(progress.edit_revision).toBe(2);
    expect(progress.first_green_turn).toBe(2);
    expect(progress.green_turn).toBe(7);
    expect(progress.checks_by_script.check.revision).toBe(2);
    expect(progress.checks_by_script.check.log_path).toContain("fanout-tools");
    const nextAfterCheck = requests[2].messages.filter((message) => message.role === "tool").at(-1);
    expect(nextAfterCheck?.content).not.toContain("log=");
    expect(nextAfterCheck?.content?.startsWith("exit=0")).toBe(true);
    expect(nextAfterCheck?.content).toContain("Changed-file diagnostics");
    expect(nextAfterCheck?.content).toContain("ref changed");
    const afterNoOp = requests[5].messages.filter((message) => message.role === "user").at(-1);
    expect(afterNoOp?.content).toContain("Progress monitor");

    const loopRequests: RequestBody[] = [];
    let monitor = "";
    const loopFixture = fixture((body) => {
      loopRequests.push(body);
      const call = loopRequests.length;
      if (call === 1) return modelTool("write_file", { path: "result.txt", content: "v1\n" });
      if (call === 2) return modelTool("run_script", { script: "check" });
      if (call < 7) return modelTool(call % 2 ? "read_file" : "run_script", call % 2 ? { path: "result.txt" } : { script: "check" });
      monitor = body.messages.filter((message) => message.role === "user" && message.content?.includes("Progress monitor")).at(-1)?.content ?? "";
      return modelTool("finish_task", { summary: "Escaped the alternating loop." });
    });
    const loopBatch = await start(loopFixture, [{ id: "fix", kind: "agent", task: "Avoid repeated verification", scripts: { check: "true" }, acceptance_commands: ["test -f result.txt"] }]);
    expect((await settled(loopFixture, loopBatch.batch_id)).jobs[0].status).toBe("patch_ready");
    expect(monitor).toContain("alternating_action_observation");
  });
});

describe("live progress status", () => {
  it("keeps detailed check evidence in brief and compact heartbeat", async () => {
    const waiting = gate();
    let calls = 0;
    const f = fixture(() => {
      calls += 1;
      if (calls === 1) return modelTool("write_file", { path: "live.txt", content: "ok\n" });
      if (calls === 2) return modelTool("run_script", { script: "check" });
      return waiting.promise.then(() => modelTool("ask_master", { question: "Hold for inspection." }));
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Inspect live evidence", scripts: { check: "printf check-ok" } }]);
    let live: ReturnType<typeof getFanoutStatus> | undefined;
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      const snapshot = getFanoutStatus(f.db, batch.batch_id, true);
      if (snapshot.jobs[0].last_check) {
        live = snapshot;
        break;
      }
      await Bun.sleep(20);
    }
    expect(live?.jobs[0]).toMatchObject({
      last_edit_turn: 1,
      first_green_turn: 2,
      turns_since_green: 0,
      turns_since_first_green: 0,
      checks_passed_at_rev: "1/1",
      checks_green: true,
    });
    expect(live?.jobs[0].last_check.log_path).toContain("fanout-tools");
    expect(live?.jobs[0].last_check.turn).toBe(2);
    const heartbeat = await getFanoutStatusWhenChanged(f.db, batch.batch_id, 1, true, "batch_done");
    expect(heartbeat.state_changed).toBe(false);
    expect(heartbeat.jobs[0].last_check.log_path).toBe(live?.jobs[0].last_check.log_path);
    expect(heartbeat.jobs[0]).toMatchObject({
      last_edit_turn: 1,
      first_green_turn: 2,
      turns_since_green: 0,
      turns_since_first_green: 0,
      checks_passed_at_rev: "1/1",
      checks_green: true,
    });
    waiting.release();
    await settled(f, batch.batch_id);
  });

  it("hard-stops post-green idle and edit-polish loops as needs_review with verified patch and resumable worktree", async () => {
    let idleCalls = 0;
    const fIdle = fixture((body) => {
      idleCalls += 1;
      if (body.messages.some((m) => String(m.content ?? "").includes("## Resume"))) {
        if (body.messages.some((m) => m.role === "tool" && String(m.content).startsWith("Edited result.txt"))) {
          return modelTool("finish_task", { summary: "Finished after steer." });
        }
        return modelTool("edit_file", { path: "result.txt", target: "v1", replacement: "v2" });
      }
      if (idleCalls === 1) return modelTool("write_file", { path: "result.txt", content: "v1\n" });
      if (idleCalls === 2) return modelTool("run_script", { script: "check" });
      return modelTool("read_file", { path: "result.txt", start_line: 1, end_line: idleCalls });
    });
    const idleBatch = await start(fIdle, [{
      id: "idle",
      kind: "agent",
      task: "Write result.txt and verify",
      scripts: { check: "test -f result.txt" },
      acceptance_commands: ["test -f result.txt"],
    }]);
    const idleJob = (await settled(fIdle, idleBatch.batch_id)).jobs[0];
    expect(idleJob.status).toBe("needs_review");
    expect(idleJob.turns_used).toBe(7); // T1 write, T2 green, T3..T7 (5 idle turns) -> hard stop
    expect(idleJob.patch_path).toBeTruthy();
    expect(idleJob.summary).toContain("post_green_idle");
    expect(idleJob.checks.some((c: { exit_code: number }) => c.exit_code === 0)).toBe(true);

    // Worktree is preserved and resumable with a fresh green window via steer
    await executeFanoutAction(fIdle.db, { action: "steer", batch_id: idleBatch.batch_id, job_id: "idle", feedback: "Update to v2 and finish." }, fIdle.track, fIdle.env);
    const steered = (await settled(fIdle, idleBatch.batch_id)).jobs[0];
    expect(steered.status).toBe("patch_ready");

    // Post-green edit-polish loop (worker keeps tinkering/editing after first green)
    let polishCalls = 0;
    const fPolish = fixture(() => {
      polishCalls += 1;
      if (polishCalls === 1) return modelTool("write_file", { path: "code.txt", content: "v1\n" });
      if (polishCalls === 2) return modelTool("run_script", { script: "check" });
      if (polishCalls % 2 === 1) return modelTool("write_file", { path: "code.txt", content: `v${polishCalls}\n` });
      return modelTool("run_script", { script: "check" });
    });
    const polishBatch = await start(fPolish, [{
      id: "polish",
      kind: "agent",
      task: "Write code.txt and verify",
      scripts: { check: "test -f code.txt" },
      acceptance_commands: ["test -f code.txt"],
    }]);
    const polishJob = (await settled(fPolish, polishBatch.batch_id)).jobs[0];
    expect(polishJob.status).toBe("needs_review");
    expect(polishJob.turns_used).toBe(10); // T2 first green + 8 turns (green at T10) -> hard stop
    expect(polishJob.summary).toContain("post_green_overpolish");
    expect(polishJob.patch_path).toBeTruthy();
    expect(polishJob.post_green_edits).toBeGreaterThanOrEqual(3);
  });

  it("lands git_diff_check_failed whitespace patches as needs_review (not failed) and honors per-job model override + live allow_paths", async () => {
    const seenModels: string[] = [];
    let calls = 0;
    const f = fixture((body) => {
      seenModels.push(String(body.model ?? ""));
      calls += 1;
      if (calls === 1) return modelTool("write_file", { path: "result.txt", content: "trailing space   \n" });
      return modelTool("finish_task", { summary: "Done with trailing space." });
    });
    const batch = await start(f, [{
      id: "ws",
      kind: "agent",
      task: "Write result.txt",
      model: "hf:zai-org/GLM-5.3",
      reasoning_effort: "high",
      acceptance_commands: ["test -f result.txt"],
    }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).toBe("needs_review");
    expect(job.check).toBe("git_diff_check_failed");
    expect(job.patch_path).toBeTruthy();
    expect(job.model).toBe("hf:zai-org/GLM-5.3");
    expect(job.reasoning_effort).toBe("high");
    expect(seenModels.every((m) => m === "hf:zai-org/GLM-5.3")).toBe(true);
    expect(job.uncertainties.some((u: string) => u.includes("git diff --check"))).toBe(true);

    // Blocking fast:* model on per-job override
    let blockedErr: unknown;
    try {
      await start(f, [{ id: "bad-model", kind: "agent", task: "Do work", model: "fast:zai-org/GLM-5.3" }]);
    } catch (err) {
      blockedErr = err;
    }
    expect(String(blockedErr)).toContain("blocked because fast:*");
  });

  it("auto-retries mid-run 502 in fan-out and degrades exhausted 502 to resumable needs_guidance", async () => {
    let calls = 0;
    const fRecover = fixture(() => {
      calls += 1;
      if (calls === 1) return new Response("Bad Gateway", { status: 502 });
      if (calls === 2) return modelTool("write_file", { path: "ok.txt", content: "recovered\n" });
      return modelTool("finish_task", { summary: "Recovered from 502." });
    });
    fRecover.env.SYNTHETIC_RETRY_BASE_MS = "5";
    const batchRecover = await start(fRecover, [{ id: "rec", kind: "agent", task: "Write ok.txt", acceptance_commands: ["test -f ok.txt"] }]);
    const jobRecover = (await settled(fRecover, batchRecover.batch_id)).jobs[0];
    expect(jobRecover.status).toBe("patch_ready");
    expect(calls).toBe(3);

    const fAlways502 = fixture(() => new Response("Bad Gateway", { status: 502 }));
    fAlways502.env.SYNTHETIC_RETRY_BASE_MS = "5";
    const batch502 = await start(fAlways502, [{ id: "down", kind: "agent", task: "Write ok.txt" }]);
    const job502 = (await settled(fAlways502, batch502.batch_id)).jobs[0];
    expect(job502.status).toBe("needs_guidance");
    expect(job502.resumable).toBe(true);
    expect(job502.blocker).toContain("HTTP 502");
  });
});

