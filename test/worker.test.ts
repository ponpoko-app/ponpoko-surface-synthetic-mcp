import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeWorktreeSession } from "../src/core/agent-tools.ts";
import { executeFanoutAction } from "../src/core/fanout-control.ts";
import { PayloadValidationError } from "../src/core/fanout-contract.ts";
import { getFanoutStatus, startFanout } from "../src/core/fanout.ts";
import { SYNTHETIC_MCP_SKILL } from "../src/core/skill-template.ts";
import {
  addIgnoredDependencies, cleanupFixtures, dirs, fixture, gate, modelTool, modelTools,
  settled, start, waitForFiles, type RequestBody,
} from "./fanout-harness.ts";

afterEach(cleanupFixtures);

describe("unified fan-out execution", () => {
  it("uses one agent job for a verified isolated patch", async () => {
    const started = gate();
    const release = gate();
    let requests = 0;
    let firstPrompt = "";
    const f = fixture((body) => {
      requests++;
      if (requests === 1) {
        firstPrompt = String(body.messages[1]?.content ?? "");
        started.release();
        return release.promise.then(() => modelTool("write_file", { path: "result.txt", content: "fixed\n" }));
      }
      return modelTool("finish_task", { summary: "Implemented and verified." });
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Write the result", constraints: ["Preserve base.txt"], owned_paths: ["result.txt"], acceptance_commands: ["grep -q fixed result.txt"] }]);
    await started.promise;
    expect(batch.base_commit).toBe(f.head);
    expect(batch.jobs[0].status).toBe("running");
    expect(firstPrompt).toContain("Preserve base.txt");
    release.release();
    const result = await settled(f, batch.batch_id);
    const job = result.jobs[0];
    expect(job.status).toBe("patch_ready");
    expect(job.kind).toBe("agent");
    expect(job.changed_files).toEqual(["result.txt"]);
    expect(job.checks[0]).toMatchObject({ exit_code: 0 });
    expect(job.needs_review).toBe(false);
    expect(existsSync(join(f.repo, "result.txt"))).toBe(false);
    expect(Bun.spawnSync(["git", "apply", "--check", job.patch_path], { cwd: f.repo }).exitCode).toBe(0);
    const closed = await executeFanoutAction(f.db, { action: "close", batch_id: batch.batch_id }, f.track, f.env);
    expect(closed.jobs.every((item) => item.closed)).toBe(true);
    expect(existsSync(job.worktree)).toBe(false);
  });

  it("steers and cancels running agent jobs without changing their sessions", async () => {
    const secondStarted = gate();
    const releaseSecond = gate();
    let requests = 0;
    let thirdRequest: RequestBody | undefined;
    const f = fixture((body) => {
      requests++;
      if (requests === 1) return modelTool("write_file", { path: "result.txt", content: "initial\n" });
      if (requests === 2) {
        secondStarted.release();
        return releaseSecond.promise.then(() => modelTool("read_file", { path: "result.txt" }));
      }
      if (requests === 3) {
        thirdRequest = body;
        return modelTool("edit_file", { path: "result.txt", target: "initial", replacement: "corrected" });
      }
      return modelTool("finish_task", { summary: "Applied steering." });
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Implement result", acceptance_commands: ["grep -q corrected result.txt"] }]);
    await secondStarted.promise;
    const sessionId = batch.jobs[0].session_id;
    const steering = await executeFanoutAction(f.db, { action: "steer", batch_id: batch.batch_id, job_id: "fix", feedback: "Use the corrected value." }, f.track, f.env);
    expect(steering.steered_job_id).toBe("fix");
    releaseSecond.release();
    const result = await settled(f, batch.batch_id);
    expect(result.jobs[0].status).toBe("patch_ready");
    expect(result.jobs[0].session_id).toBe(sessionId);
    expect(thirdRequest!.messages.some((message) => message.role === "user" && message.content?.includes("Use the corrected value."))).toBe(true);

    const cancelGate = gate();
    const cancelServer = fixture((body) => {
      if (body.messages.some((message) => message.role === "tool")) return cancelGate.promise.then(() => modelTool("read_file", { path: "result.txt" }));
      return modelTool("write_file", { path: "result.txt", content: "partial\n" });
    });
    const other = await start(cancelServer, [{ id: "other", kind: "agent", task: "Make partial work" }]);
    await Bun.sleep(80);
    const cancelled = await executeFanoutAction(cancelServer.db, { action: "cancel", batch_id: other.batch_id, job_id: "other" }, cancelServer.track, cancelServer.env);
    expect(cancelled.cancel_requested_job_ids).toEqual(["other"]);
    cancelGate.release();
    const terminal = await settled(cancelServer, other.batch_id);
    expect(terminal.jobs[0].status).toBe("cancelled");
    expect(terminal.jobs[0].session_id).toBe(other.jobs[0].session_id);
  });

  it("requires review without acceptance and preserves failed-check diagnostics", async () => {
    const uncheckedFixture = fixture();
    const unverified = await start(uncheckedFixture, [{ id: "unchecked", kind: "agent", task: "Finish without checks" }]);
    const unverifiedResult = await settled(uncheckedFixture, unverified.batch_id);
    expect(unverifiedResult.jobs[0].status).toBe("needs_review");
    expect(unverifiedResult.jobs[0].checks).toEqual([]);

    let calls = 0;
    const failed = fixture(() => modelTool(calls++ === 0 ? "write_file" : "finish_task", calls === 1 ? { path: "wrong.txt", content: "wrong\n" } : { summary: "Claimed fixed." }));
    const failedBatch = await start(failed, [{ id: "bad", kind: "agent", task: "Write expected output", acceptance_commands: ["grep -q expected wrong.txt"] }], { max_turns: 2 });
    const failedResult = await settled(failed, failedBatch.batch_id);
    expect(failedResult.jobs[0].status).toBe("needs_guidance");
    expect(failedResult.jobs[0].blocker).toContain("turn budget");
    expect(failedResult.jobs[0].checks[0]).toMatchObject({ command: "grep -q expected wrong.txt", exit_code: 1 });
  });

  it("enforces declared scope and preserves needs_review worktrees for frontier steering", async () => {
    const requests: RequestBody[] = [];
    let calls = 0;
    const f = fixture((body) => {
      requests.push(body);
      if (body.messages.some((message) => String(message.content ?? "").includes("## Resume"))) {
        return body.messages.some((message) => message.role === "tool" && String(message.content).startsWith("Edited base.txt"))
          ? modelTool("finish_task", { summary: "Reverted as directed." })
          : modelTool("edit_file", { path: "base.txt", target: "outside", replacement: "base\n" });
      }
      calls++;
      if (calls === 1) return modelTool("write_file", { path: "allowed.txt", content: "allowed\n" });
      if (calls === 2) return modelTool("write_file", { path: "src/steps.tsx", content: "export const step = true;\n" });
      if (calls === 3) return modelTool("run_script", { script: "outside" });
      return modelTool("finish_task", { summary: "Ready for scope review." });
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Change only allowed output", owned_paths: ["allowed.*"], scripts: { outside: "printf outside > base.txt" }, acceptance_commands: ["test -f allowed.txt"] }]);
    const result = await settled(f, batch.batch_id);
    const job = result.jobs[0];
    expect(job.status).toBe("needs_review");
    expect(job.outside_owned_paths).toEqual(["base.txt"]);
    expect(requests[2].messages.some((message) => message.role === "tool" && String(message.content).includes("outside owned_paths") && String(message.content).includes("No file was written"))).toBe(true);
    expect(existsSync(join(job.worktree!, "src", "steps.tsx"))).toBe(false);
    const closed = await executeFanoutAction(f.db, { action: "close", batch_id: batch.batch_id }, f.track, f.env) as { cleaned_worktrees: string[] };
    expect(closed.cleaned_worktrees).toEqual([]);
    expect(existsSync(job.worktree)).toBe(true);
    await executeFanoutAction(f.db, { action: "steer", batch_id: batch.batch_id, job_id: "fix", feedback: "Revert base.txt and finish.", allow_paths: ["base.txt"] }, f.track, f.env);
    const resumed = (await settled(f, batch.batch_id)).jobs[0];
    expect(resumed.status).toBe("patch_ready");
    expect(resumed.changed_files).toEqual(["allowed.txt"]);
    expect(resumed.outside_owned_paths).toBeUndefined();
  });

  it("links the repo dependency tree into the worktree so dependency reads inside the patch succeed", async () => {
    const requests: RequestBody[] = [];
    const f = fixture((body) => {
      requests.push(body);
      return requests.length === 1
        ? modelTool("read_file", { path: "node_modules/@acme/sdk/index.d.ts" })
        : modelTool("finish_task", { summary: "Read dependency types." });
    });
    addIgnoredDependencies(f.repo);
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Read the dependency types", acceptance_commands: ["test -f base.txt"] }]);
    const result = await settled(f, batch.batch_id);
    const job = result.jobs[0];
    expect(job.status).toBe("no_changes");
    expect(job.checks[0].exit_code).toBe(0);
    const toolMessage = requests[1].messages.find((message) => message.role === "tool");
    expect(String(toolMessage?.content)).toContain("dependency-source");
    expect(existsSync(join(job.worktree!, "node_modules", "@acme", "sdk", "index.d.ts"))).toBe(true);
  });

  it("answers a path that does not exist with the worktree listing instead of a raw ENOENT", async () => {
    const requests: RequestBody[] = [];
    const f = fixture((body) => {
      requests.push(body);
      return requests.length === 1
        ? modelTool("list_files", { path: "test" })
        : modelTool("finish_task", { summary: "Located the test directory." });
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Find the tests", acceptance_commands: ["test -f base.txt"] }]);
    const result = await settled(f, batch.batch_id);
    expect(result.jobs[0].status).toBe("no_changes");
    const toolMessage = String(requests[1].messages.find((message) => message.role === "tool")?.content ?? "");
    expect(toolMessage).toContain("does not exist in this worktree yet");
    expect(toolMessage).toContain("base.txt");
    expect(toolMessage).not.toContain("ENOENT");
  });

  it("runs named scripts inside an agent loop alongside a script job", async () => {
    const requests: RequestBody[] = [];
    const f = fixture((body) => {
      requests.push(body);
      return requests.length === 1 ? modelTool("run_script", { script: "probe" }) : modelTool("finish_task", { summary: "Executed named tool." });
    });
    const batch = await start(f, [
      { id: "types", kind: "script", command: "printf types-ok" },
      { id: "fix", kind: "agent", task: "Use the probe", scripts: { probe: "printf fixed > result.txt; printf probe-output" }, acceptance_commands: ["test -f result.txt"] },
    ]);
    const result = await settled(f, batch.batch_id);
    const agent = result.jobs.find((job) => job.kind === "agent")!;
    const script = result.jobs.find((job) => job.kind === "script")!;
    expect(agent.status).toBe("patch_ready");
    expect(script.status).toBe("completed");
    expect(script.output).toContain("types-ok");
    expect(agent.checks.map((check) => check.command)).toEqual(["printf fixed > result.txt; printf probe-output", "test -f result.txt"]);
    expect(requests.every((body) => body.model === "syn:large:text" && body.reasoning_effort === "medium")).toBe(true);
    expect(requests[1].messages.some((message) => message.role === "tool" && message.content?.includes("probe-output"))).toBe(true);
  });

  it("runs setup_command before the first model turn and stops when it fails", async () => {
    const requests: RequestBody[] = [];
    const f = fixture((body) => {
      requests.push(body);
      return modelTool("finish_task", { summary: "Already installed." });
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Write the result", setup_command: "printf ready > .setup-marker", acceptance_commands: ["test -f base.txt"] }]);
    const result = await settled(f, batch.batch_id);
    const job = result.jobs[0];
    expect(job.turns_used).toBe(1);
    expect(job.checks[0]).toMatchObject({ command: "printf ready > .setup-marker", exit_code: 0 });
    expect(existsSync(join(job.worktree!, ".setup-marker"))).toBe(true);

    const failing = fixture(() => modelTool("finish_task", { summary: "Should never be called." }));
    const failedBatch = await start(failing, [{ id: "fix", kind: "agent", task: "Write the result", setup_command: "printf broken >&2; exit 3" }]);
    const failedJob = (await settled(failing, failedBatch.batch_id)).jobs[0];
    expect(failedJob.status).toBe("needs_guidance");
    expect(failedJob.turns_used).toBe(0);
    expect(failedJob.blocker).toContain("Setup command failed");
    expect(failedJob.resumable).toBe(true);
  });

  it("applies several file writes from one turn and keeps same-path calls ordered", async () => {
    const f = fixture((body) => {
      const toolMessages = body.messages.filter((message) => message.role === "tool");
      if (!toolMessages.length) {
        return modelTools([
          { name: "write_file", args: { path: "a.txt", content: "a" } },
          { name: "write_file", args: { path: "b.txt", content: "b" } },
          { name: "write_file", args: { path: "c.txt", content: "c" } },
        ]);
      }
      return modelTool("finish_task", { summary: "Wrote three files." });
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Write three files", acceptance_commands: ["test -f a.txt && test -f b.txt && test -f c.txt"] }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.status).toBe("patch_ready");
    expect(job.turns_used).toBe(2);
    expect(job.changed_files.sort()).toEqual(["a.txt", "b.txt", "c.txt"]);
  });

  it("stops on repeated failure symptoms instead of burning the turn budget", async () => {
    const repeated = fixture(() => modelTool("read_file", { path: "test/missing.test.ts" }));
    const repeatedJob = (await settled(repeated, (await start(repeated, [{ id: "fix", kind: "agent", task: "Read the tests" }])).batch_id)).jobs[0];
    expect(repeatedJob.status).toBe("needs_guidance");
    expect(repeatedJob.turns_used).toBe(2);
    expect(repeatedJob.blocker).toContain("same error repeated 2 times");

    let distinct = 0;
    const changing = fixture(() => modelTool("read_file", { path: `src/missing-${++distinct}.ts` }));
    const changingJob = (await settled(changing, (await start(changing, [{ id: "fix", kind: "agent", task: "Read the sources" }])).batch_id)).jobs[0];
    expect(changingJob.status).toBe("needs_guidance");
    expect(changingJob.turns_used).toBe(3);
    expect(changingJob.blocker).toContain("3 consecutive tool or check failures");

    const exploring = fixture(() => modelTool("list_files", { path: "." }));
    const exploringJob = (await settled(exploring, (await start(exploring, [{ id: "fix", kind: "agent", task: "Explore the repo" }])).batch_id)).jobs[0];
    expect(exploringJob.status).toBe("needs_guidance");
    expect(exploringJob.turns_used).toBe(8);
    expect(exploringJob.blocker).toContain("without writing any file");
  });

  it("keeps the stopped worktree and resumes the same session from a steer", async () => {
    let written = false;
    let resumedCalls = 0;
    const f = fixture((body) => {
      if (body.messages.some((message) => String(message.content ?? "").includes("## Resume"))) {
        resumedCalls++;
        return resumedCalls === 1 ? modelTool("write_file", { path: "done.txt", content: "done\n" }) : modelTool("finish_task", { summary: "Finished after steering." });
      }
      if (!written) {
        written = true;
        return modelTool("write_file", { path: "part.txt", content: "partial\n" });
      }
      return modelTool("read_file", { path: "test/missing.test.ts" });
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Write the result", acceptance_commands: ["test -f done.txt"] }]);
    const stopped = (await settled(f, batch.batch_id)).jobs[0];
    expect(stopped.status).toBe("needs_guidance");
    expect(stopped.changed_files).toEqual(["part.txt"]);
    expect(stopped.blocker).toContain("same error repeated 2 times");
    expect(existsSync(join(stopped.worktree!, "part.txt"))).toBe(true);

    const steered = await executeFanoutAction(f.db, { action: "steer", batch_id: batch.batch_id, job_id: "fix", feedback: "That path does not exist; write done.txt instead." }, f.track, f.env);
    expect((steered as Record<string, unknown>).resumed).toBe(true);
    const resumedJob = (await settled(f, batch.batch_id)).jobs[0];
    expect(resumedJob.status).toBe("patch_ready");
    expect(resumedJob.session_id).toBe(stopped.session_id);
    expect(resumedJob.worktree).toBe(stopped.worktree);
    expect(resumedJob.changed_files.sort()).toEqual(["done.txt", "part.txt"]);
    expect(readFileSync(join(resumedJob.worktree!, "part.txt"), "utf8")).toBe("partial\n");
  });

  it("starts independent scripts together without a model or API key", async () => {
    const f = fixture();
    const firstReady = join(f.root, "first.ready");
    const secondReady = join(f.root, "second.ready");
    const release = join(f.root, "release");
    const jobs = [
      { id: "first", kind: "script", timeout_ms: 2000, command: `touch "${firstReady}"; while [ ! -f "${release}" ]; do sleep 0.02; done; printf first-result` },
      { id: "second", kind: "script", timeout_ms: 2000, command: `touch "${secondReady}"; while [ ! -f "${release}" ]; do sleep 0.02; done; printf second-result` },
    ];
    const started = await start(f, jobs, {}, { PONPOKO_SURFACE_DATA_DIR: f.data });
    await waitForFiles([firstReady, secondReady]);
    writeFileSync(release, "go");
    const result = await settled(f, started.batch_id);
    expect(result.jobs.every((job) => job.status === "completed" && job.exit_code === 0)).toBe(true);
    expect(result.jobs.every((job) => job.kind === "script" && job.timed_out === false && job.duration_ms >= 0 && existsSync(job.log_path))).toBe(true);
    expect(readFileSync(result.jobs[0].log_path, "utf8")).toContain("first-result");
    expect(readFileSync(result.jobs[1].log_path, "utf8")).toContain("second-result");
  });
});

describe("fan-out payload contract", () => {
  it("returns actionable errors and makes validation and dry-run side-effect free", async () => {
    let modelCalls = 0;
    const f = fixture(() => {
      modelCalls++;
      return modelTool("finish_task", { summary: "Unexpected model call." });
    });
    let failure: PayloadValidationError | undefined;
    try {
      await start(f, [{ id: "broken", kind: "script" }]);
    } catch (error) {
      if (error instanceof PayloadValidationError) failure = error;
    }
    expect(failure).toBeInstanceOf(PayloadValidationError);
    const payload = failure!.payload();
    expect(payload.code).toBe("INVALID_PAYLOAD");
    expect(payload.issues[0]).toMatchObject({ path: "payload.jobs[0].command", expected: "non-empty string" });
    expect(payload.issues[0].fix).toContain("command");
    expect(payload.example.jobs[0].kind).toBe("script");
    const dryRun = await start(f, [{ id: "safe", kind: "script", command: `printf unexpected > "${join(f.root, "unexpected")}"` }], { dry_run: true });
    expect(dryRun).toMatchObject({ valid: true, dry_run: true, agent_jobs: 0, script_jobs: 1 });
    expect(modelCalls).toBe(0);
    expect(f.db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM fanout_batches").get()!.count).toBe(0);
    expect(existsSync(join(f.data, "fanout"))).toBe(false);
    expect(existsSync(join(f.root, "unexpected"))).toBe(false);
  });

  it("advertises only the unified tools with an English-only installed skill", async () => {
    expect(SYNTHETIC_MCP_SKILL).not.toMatch(/[^\x00-\x7F]/);
    expect(SYNTHETIC_MCP_SKILL).not.toMatch(/synthetic_agent/i);
    expect(SYNTHETIC_MCP_SKILL).toContain("INVALID_PAYLOAD");
    expect(SYNTHETIC_MCP_SKILL).toContain("run_script");
    expect(SYNTHETIC_MCP_SKILL).toContain("syn:large:text");
    expect(SYNTHETIC_MCP_SKILL).toContain("90-120");
    expect(SYNTHETIC_MCP_SKILL).not.toContain("180-300");
    const root = mkdtempSync(join(tmpdir(), "smcp-contract-"));
    dirs.push(root);
    const proc = Bun.spawn([process.execPath, "src/mcp.ts"], {
      stdin: new Blob([JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n"]), stdout: "pipe", stderr: "pipe",
      env: { ...process.env, PONPOKO_SURFACE_DATA_DIR: root },
    });
    const reply = JSON.parse((await new Response(proc.stdout).text()).trim());
    expect(await proc.exited).toBe(0);
    const names = reply.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain("synthetic_fanout");
    expect(names).toContain("synthetic_validate");
    expect(names).not.toContain("synthetic_agent");
    const fanout = reply.result.tools.find((tool: { name: string }) => tool.name === "synthetic_fanout");
    expect(fanout.inputSchema.properties.jobs.items.oneOf).toBeUndefined();
    expect(fanout.inputSchema.properties.jobs.items.properties.kind.enum).toEqual(["agent", "script"]);
    const statusTool = reply.result.tools.find((tool: { name: string }) => tool.name === "synthetic_fanout_status");
    expect(statusTool.inputSchema.properties.wait_seconds.description).toContain("90-120");
    expect(statusTool.inputSchema.properties.wait_seconds.description).not.toContain("180-300");
    expect(fanout.inputSchema.properties.allow_paths.type).toBe("array");
    const review = reply.result.tools.find((tool: { name: string }) => tool.name === "synthetic_review_diff");
    expect(review.inputSchema.properties.fallback_model.description).toContain("one-time fallback");
  });
});

describe("worker failure modes seen in the field logs", () => {
  it("rejects a write_file without a path instead of writing over the worktree root", async () => {
    const requests: RequestBody[] = [];
    const f = fixture((body) => {
      requests.push(body);
      if (requests.length === 1) return modelTool("write_file", { content: "orphan\n" });
      if (requests.length === 2) return modelTool("write_file", { path: "nested/out.txt", content: "ok\n" });
      return modelTool("finish_task", { summary: "Wrote the nested file." });
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Write nested/out.txt", acceptance_commands: ["test -f nested/out.txt"] }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    const firstTool = String(requests[1].messages.find((message) => message.role === "tool")?.content ?? "");
    expect(firstTool).toContain("needs a worktree-relative file path");
    expect(firstTool).not.toContain("EISDIR");
    expect(job.status).toBe("patch_ready");
    expect(job.changed_files).toEqual(["nested/out.txt"]);
    expect(readFileSync(join(job.worktree!, "base.txt"), "utf8")).toBe("base\n");
  });

  it("keeps reading turns after a write and a passing check", async () => {
    const requests: RequestBody[] = [];
    const f = fixture((body) => {
      requests.push(body);
      if (requests.length === 1) return modelTool("write_file", { path: "result.txt", content: "done\n" });
      if (requests.length === 2) return modelTool("run_script", { script: "check" });
      if (requests.length <= 6) return modelTool("read_file", { path: "result.txt" });
      return modelTool("finish_task", { summary: "Verified after reading back." });
    });
    const batch = await start(f, [{
      id: "fix", kind: "agent", task: "Write result.txt then re-read it",
      scripts: { check: "true" }, acceptance_commands: ["test -f result.txt"],
    }]);
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.turns_used).toBe(7);
    expect(job.status).toBe("patch_ready");
    expect(job.blocker).toBeUndefined();
    expect(JSON.stringify(job)).not.toContain("without writing any file");
  });

  it("searches a linked dependency instead of refusing the symlink", async () => {
    const requests: RequestBody[] = [];
    const f = fixture((body) => {
      requests.push(body);
      return requests.length === 1
        ? modelTool("search_text", { query: "dependency-source", path: "node_modules/@acme/sdk" })
        : modelTool("finish_task", { summary: "Searched the dependency." });
    });
    addIgnoredDependencies(f.repo);
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "Search the dependency types", acceptance_commands: ["test -f base.txt"] }]);
    await settled(f, batch.batch_id);
    const tool = String(requests[1].messages.find((message) => message.role === "tool")?.content ?? "");
    expect(tool).toContain("dependency-source");
    expect(tool).not.toContain("Symbolic links are outside");
  });

  it("answers list_files on a file with the reason instead of ENOTDIR", async () => {
    const requests: RequestBody[] = [];
    const f = fixture((body) => {
      requests.push(body);
      return requests.length === 1
        ? modelTool("list_files", { path: "base.txt" })
        : modelTool("finish_task", { summary: "Listed a file path." });
    });
    const batch = await start(f, [{ id: "fix", kind: "agent", task: "List base.txt", acceptance_commands: ["test -f base.txt"] }]);
    await settled(f, batch.batch_id);
    const tool = String(requests[1].messages.find((message) => message.role === "tool")?.content ?? "");
    expect(tool).toContain("is a file, not a directory");
    expect(tool).not.toContain("ENOTDIR");
  });

  it("reports the passing checks when the turn budget runs out after them", async () => {
    const f = fixture((body) => {
      const toolMessages = body.messages.filter((message) => message.role === "tool");
      return toolMessages.length === 0 ? modelTool("run_script", { script: "check" }) : modelTool("read_file", { path: "base.txt" });
    });
    const batch = await start(f, [{
      id: "fix", kind: "agent", task: "Run the check then keep reading",
      scripts: { check: "true" },
    }], { max_turns: 2 });
    const job = (await settled(f, batch.batch_id)).jobs[0];
    expect(job.turns_used).toBe(2);
    expect(job.status).toBe("needs_review");
    expect(job.summary).toContain("after every check it ran passed");
    expect(job.summary).not.toContain("without completing verification");
  });
});
