import { afterEach, describe, expect, it } from "bun:test";
import { updateSettings } from "../src/core/db.ts";
import { parseFanoutPayload } from "../src/core/fanout-contract.ts";
import { cleanupFixtures, fixture, modelTool, start, settled } from "./fanout-harness.ts";

afterEach(cleanupFixtures);

describe("fanout settings precedence", () => {
  it("keeps omitted limits unresolved until runtime settings can supply them", () => {
    const parsed = parseFanoutPayload({
      action: "start",
      repo_path: "/tmp/repo",
      jobs: [{ id: "job", kind: "script", command: "true" }],
    }, true);
    expect(parsed.action).toBe("start");
    if (parsed.action !== "start") return;
    expect(parsed.max_turns).toBeUndefined();
    expect(parsed.jobs[0].kind).toBe("script");
    if (parsed.jobs[0].kind !== "script") return;
    expect(parsed.jobs[0].timeout_ms).toBeUndefined();
  });

  it("resolves model, reasoning effort, and turn budget as job or input, settings, then defaults", async () => {
    const requests: Array<{ task: string; model: string; reasoning_effort: string }> = [];
    const counts = new Map<string, number>();
    const f = fixture((body) => {
      const task = body.messages.some((message) => String(message.content ?? "").includes("Use job overrides")) ? "override" : "global";
      const count = (counts.get(task) ?? 0) + 1;
      counts.set(task, count);
      requests.push({ task, model: body.model, reasoning_effort: body.reasoning_effort });
      if (count === 1) return modelTool("write_file", { path: `${task}.txt`, content: "ok\n" });
      return modelTool("ask_master", { question: "Stop after the resolved turn budget." });
    });
    updateSettings(f.db, { model: "hf:global/Model", reasoning_effort: "none", agent_default_max_turns: 1 });

    const globalBatch = await start(f, [{ id: "global", kind: "agent", task: "Use global settings" }]);
    const globalJob = (await settled(f, globalBatch.batch_id)).jobs[0];
    const overrideBatch = await start(f, [{
      id: "override",
      kind: "agent",
      task: "Use job overrides",
      model: "hf:job/Model",
      reasoning_effort: "high",
    }], { max_turns: 2 });
    const overrideJob = (await settled(f, overrideBatch.batch_id)).jobs[0];

    expect(globalJob).toMatchObject({ model: "hf:global/Model", reasoning_effort: "none", turns_used: 1 });
    expect(overrideJob).toMatchObject({ model: "hf:job/Model", reasoning_effort: "high", turns_used: 2 });
    expect(f.db.query<{ max_turns: number }, [string]>("SELECT max_turns FROM l1_sessions WHERE id = ?").get(globalJob.session_id)?.max_turns).toBe(1);
    expect(f.db.query<{ max_turns: number }, [string]>("SELECT max_turns FROM l1_sessions WHERE id = ?").get(overrideJob.session_id)?.max_turns).toBe(2);
    expect(requests.filter((request) => request.task === "global")).toEqual([
      { task: "global", model: "hf:global/Model", reasoning_effort: "none" },
    ]);
    expect(requests.filter((request) => request.task === "override")).toEqual([
      { task: "override", model: "hf:job/Model", reasoning_effort: "high" },
      { task: "override", model: "hf:job/Model", reasoning_effort: "high" },
    ]);
  });

  it("uses the configured command timeout for omitted script timeouts and lets the job override win", async () => {
    const f = fixture();
    updateSettings(f.db, { agent_command_timeout_ms: 2_000 });
    const batch = await start(f, [
      { id: "from-settings", kind: "script", command: "sleep 2.2; printf unexpected" },
      { id: "from-job", kind: "script", timeout_ms: 4_000, command: "sleep 2.2; printf override-ok" },
    ]);
    const jobs = (await settled(f, batch.batch_id)).jobs;
    const fromSettings = jobs.find((job) => job.id === "from-settings")!;
    const fromJob = jobs.find((job) => job.id === "from-job")!;
    expect(fromSettings).toMatchObject({ status: "failed", timed_out: true });
    expect(fromJob).toMatchObject({ status: "completed", timed_out: false, output: "override-ok" });
  });
});
