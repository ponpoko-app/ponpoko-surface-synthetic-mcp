import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, updateSettings } from "../src/core/db.ts";
import { runAgentSession } from "../src/core/agent.ts";
import { toolAsk, toolMemory, toolQuota, toolReviewDiff, toolSummarize } from "../src/core/tools.ts";

const tempDirs: string[] = [];
const servers: Array<{ stop: (closeActive?: boolean) => void }> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "smcp-mcp-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (servers.length) servers.pop()!.stop(true);
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("MCP tools and execution engine", () => {
  it("runs quota, ask, summarize, and review_diff", async () => {
    let agentCallCount = 0;
    const nextRegenAt = new Date(Date.now() + 3600_000).toISOString();
    const seenBodies: Array<Record<string, unknown>> = [];
    const mockServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v2/quotas") {
          return Response.json({
            data: { planWeeklyLimit: { percentRemaining: 87.64, nextRegenAt } },
            subscription: { limit: 135, requests: 12, renewsAt: nextRegenAt },
          });
        }
        if (url.pathname === "/openai/v1/chat/completions") {
          const body = (await req.json()) as { model: string; tools?: unknown[]; messages: Array<{ role: string; content: string }> };
          seenBodies.push(body);
          if (!body.tools) {
            return Response.json({
              model: body.model,
              usage: { prompt_tokens: 15, completion_tokens: 8 },
              choices: [{ finish_reason: "stop", message: { content: "Mocked OK response" } }],
            });
          }

          agentCallCount++;
          if (agentCallCount === 1) {
            return Response.json({
              model: "hf:zai-org/GLM-5.3-Flash",
              usage: { prompt_tokens: 30, completion_tokens: 12 },
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_1",
                        type: "function",
                        function: {
                          name: "ask_master",
                          arguments: JSON.stringify({ question: "Should greet return 'Hello'?" }),
                        },
                      },
                    ],
                  },
                },
              ],
            });
          }
          if (agentCallCount === 2) {
            return Response.json({
              model: "hf:zai-org/GLM-5.3-Flash",
              usage: { prompt_tokens: 35, completion_tokens: 18 },
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_2",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({ path: "greet.txt", content: "Hello\n" }),
                        },
                      },
                    ],
                  },
                },
              ],
            });
          }
          return Response.json({
            model: "hf:zai-org/GLM-5.3-Flash",
            usage: { prompt_tokens: 40, completion_tokens: 10 },
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "tc_3",
                      type: "function",
                      function: {
                        name: "finish_task",
                        arguments: JSON.stringify({ summary: "Wrote greet.txt and verified." }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    servers.push(mockServer);

    const dir = makeTempDir();
    const repoDir = join(dir, "repo");
    Bun.spawnSync(["git", "init", repoDir]);
    Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: repoDir });
    Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: repoDir });
    writeFileSync(join(repoDir, "greet.txt"), "Initial\n", "utf8");
    Bun.spawnSync(["git", "add", "."], { cwd: repoDir });
    Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: repoDir });

    const env: NodeJS.ProcessEnv = {
      PONPOKO_SURFACE_DATA_DIR: join(dir, "data"),
      SYNTHETIC_API_KEY: "test-key",
      SYNTHETIC_API_BASE_URL: `http://127.0.0.1:${mockServer.port}`,
    };

    const db = openDb(join(dir, "data", "synthetic-mcp.sqlite3"));
    try {
      const q = await toolQuota(db, env);
      expect(q).toEqual({ weekly: { percent_remaining: 87.6, next_regen_at: nextRegenAt } });

      const ask = await toolAsk(db, { prompt: "hi" }, env);
      expect(ask.content).toBe("Mocked OK response");
      expect(ask.model).toBe("syn:large:text");
      expect(seenBodies[0]).toMatchObject({ model: "syn:large:text", max_tokens: 65536 });

      const sum = await toolSummarize(db, { file_path: join(repoDir, "greet.txt") }, env);
      expect(sum.summary).toBe("Mocked OK response");

      const rev = await toolReviewDiff(db, { diff: "+const a = 1;" }, env);
      expect(rev.review).toBe("Mocked OK response");
      expect(seenBodies.every((body) => body.model === "syn:large:text")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("enforces verify_command when model replies without tool_calls and preserves $& in edit_file", async () => {
    let callNum = 0;
    const mockServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/openai/v1/chat/completions") {
          callNum++;
          if (callNum === 1) {
            return Response.json({
              model: "hf:zai-org/GLM-5.3-Flash",
              usage: { prompt_tokens: 10, completion_tokens: 5 },
              choices: [{ finish_reason: "stop", message: { content: "Done without tools!" } }],
            });
          }
          if (callNum === 2) {
            return Response.json({
              model: "hf:zai-org/GLM-5.3-Flash",
              usage: { prompt_tokens: 15, completion_tokens: 10 },
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_edit",
                        type: "function",
                        function: {
                          name: "edit_file",
                          arguments: JSON.stringify({ path: "code.txt", target: "OLD", replacement: "NEW_$&_$$_END" }),
                        },
                      },
                    ],
                  },
                },
              ],
            });
          }
          return Response.json({
            model: "hf:zai-org/GLM-5.3-Flash",
            usage: { prompt_tokens: 15, completion_tokens: 5 },
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "tc_fin",
                      type: "function",
                      function: { name: "finish_task", arguments: JSON.stringify({ summary: "Fixed" }) },
                    },
                  ],
                },
              },
            ],
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    servers.push(mockServer);

    const dir = makeTempDir();
    writeFileSync(join(dir, "code.txt"), "OLD\n", "utf8");
    const db = openDb(join(dir, "data.sqlite3"));
    const env: NodeJS.ProcessEnv = {
      SYNTHETIC_API_KEY: "test-key",
      SYNTHETIC_API_BASE_URL: `http://127.0.0.1:${mockServer.port}`,
    };

    try {
      const r1 = toolMemory(db, {
        action: "record_l2",
        scope: dir,
        signature: "code.txt",
        root_cause: "OLD placeholder remained",
        resolution: "Replace OLD with NEW_$&_$$_END",
      }) as { entry: { id: number } };
      toolMemory(db, {
        action: "record_l2",
        scope: dir,
        signature: "code.txt",
        root_cause: "OLD placeholder remained",
        resolution: "Replace OLD with NEW_$&_$$_END",
      });

      const res = await runAgentSession(
        db,
        "test-key",
        {
          action: "start",
          task: "Fix code.txt",
          workdir: dir,
          files: ["code.txt"],
          verify_command: "grep -Fq 'NEW_$&_$$_END' code.txt",
          max_turns: 4,
        },
        env,
      );
      expect(res.status).toBe("completed");
      expect(readFileSync(join(dir, "code.txt"), "utf8")).toBe("NEW_$&_$$_END\n");
      expect(res.l2_used.some((x) => x.id === r1.entry.id)).toBe(true);
      expect(res.promotion_candidates.length).toBeGreaterThanOrEqual(1);
    } finally {
      db.close();
    }
  });

  it("supports Synthetic reasoning field, reasoning_effort, multi-file summarize, and untracked/lockfile filtering in review_diff", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const mockServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/openai/v1/chat/completions") {
          const body = (await req.json()) as Record<string, unknown>;
          seenBodies.push(body);
          return Response.json({
            model: body.model,
            usage: { prompt_tokens: 20, completion_tokens: 10 },
            choices: [{ finish_reason: "stop", message: { content: "", reasoning: "Fallback reasoning summary" } }],
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    servers.push(mockServer);

    const dir = makeTempDir();
    const repoDir = join(dir, "repo");
    Bun.spawnSync(["git", "init", repoDir]);
    Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: repoDir });
    Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: repoDir });
    writeFileSync(join(repoDir, "a.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(join(repoDir, "Cargo.lock"), "old-lock\n", "utf8");
    Bun.spawnSync(["git", "add", "."], { cwd: repoDir });
    Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: repoDir });

    writeFileSync(join(repoDir, "a.ts"), "export const a = 2;\n", "utf8");
    writeFileSync(join(repoDir, "Cargo.lock"), "huge-noisy-lock\n", "utf8");
    writeFileSync(join(repoDir, "new-file.ts"), "export const fresh = true;\n", "utf8");

    const env: NodeJS.ProcessEnv = {
      SYNTHETIC_API_KEY: "test-key",
      SYNTHETIC_API_BASE_URL: `http://127.0.0.1:${mockServer.port}`,
    };

    const db = openDb(join(dir, "data.sqlite3"));
    try {
      const sum = await toolSummarize(
        db,
        { file_paths: [join(repoDir, "a.ts"), join(repoDir, "new-file.ts")] },
        env,
      );
      expect(sum.files_read.length).toBe(2);
      expect(sum.summary).toBe("Fallback reasoning summary");

      const rev = await toolReviewDiff(db, { repo_path: repoDir }, env);
      expect(rev.files_reviewed).toContain("a.ts");
      expect(rev.files_reviewed).toContain("new-file.ts");
      expect(rev.files_reviewed).not.toContain("Cargo.lock");
      expect(rev.review).toBe("Fallback reasoning summary");

      const lastBody = seenBodies[seenBodies.length - 1];
      expect(lastBody.reasoning_effort).toBe("medium");
      expect(lastBody.max_tokens).toBe(16384);
      const userPrompt = ((lastBody.messages as Array<{ content: string }>)[1]?.content) ?? "";
      expect(userPrompt).toContain("new-file.ts");
      expect(userPrompt).not.toContain("huge-noisy-lock");
    } finally {
      db.close();
    }
  });

  it("reviews multi-chunk diffs in parallel and returns partial results within the review latency budget", async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    let slowChunk = false;
    const mockServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { model: string; messages: Array<{ content: string }> };
        const userText = body.messages[1]?.content ?? "";
        const chunkMatch = userText.match(/\(chunk (\d+)\/(\d+)\)/);
        const chunkNum = Number(chunkMatch?.[1] ?? "1");
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          if (slowChunk && chunkNum === 3) {
            await Bun.sleep(600);
          } else {
            await Bun.sleep(140);
          }
          return Response.json({
            model: body.model,
            usage: { prompt_tokens: 10, completion_tokens: 5 },
            choices: [{ finish_reason: "stop", message: { content: `Reviewed chunk ${chunkNum}` } }],
          });
        } finally {
          inFlight -= 1;
        }
      },
    });
    servers.push(mockServer);

    const makeFileDiff = (name: string) =>
      `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n+${"x".repeat(900)}\n`;
    const bigDiff = [
      makeFileDiff("src/one.ts"),
      makeFileDiff("src/two.ts"),
      makeFileDiff("src/three.ts"),
    ].join("");

    const dir = makeTempDir();
    const db = openDb(join(dir, "data.sqlite3"));
    const env: NodeJS.ProcessEnv = {
      SYNTHETIC_API_KEY: "test-key",
      SYNTHETIC_API_BASE_URL: `http://127.0.0.1:${mockServer.port}`,
    };

    try {
      const started = performance.now();
      const parallelRev = await toolReviewDiff(db, { diff: bigDiff, max_chars: 1_200 }, env);
      const elapsed = performance.now() - started;

      expect(peakInFlight).toBeGreaterThanOrEqual(2);
      expect(elapsed).toBeLessThan(380);
      expect(parallelRev.chunks_reviewed).toBe(3);
      expect(parallelRev.review).toContain("### Chunk 1/3\nReviewed chunk 1");
      expect(parallelRev.review).toContain("### Chunk 2/3\nReviewed chunk 2");
      expect(parallelRev.review).toContain("### Chunk 3/3\nReviewed chunk 3");

      slowChunk = true;
      const partialRev = await toolReviewDiff(
        db,
        { diff: bigDiff, max_chars: 1_200 },
        { ...env, SYNTHETIC_REVIEW_DIFF_TIMEOUT_MS: "260" },
      ) as Record<string, unknown>;
      expect(partialRev.chunks_reviewed).toBe(2);
      expect(partialRev.chunks_total).toBe(3);
      expect(partialRev.partial).toBe(true);
      expect(partialRev.truncated).toBe(true);
      expect(String(partialRev.review)).toContain("Reviewed chunk 1");
      expect(String(partialRev.review)).toContain("Reviewed chunk 2");
      expect(String(partialRev.review)).toContain("[Skipped:");
    } finally {
      db.close();
    }
  });

});
