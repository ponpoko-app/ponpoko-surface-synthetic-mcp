import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, updateSettings } from "../src/core/db.ts";
import { toolReviewDiff } from "../src/core/review.ts";
import { afterEach, describe, expect, it } from "bun:test";
import { ChatStreamAssembler, ModelStreamStallError, TransientUpstreamError, chatCompletion, type ChatCompletionResult } from "../src/core/synthetic.ts";

const servers: Array<{ stop: (closeActive?: boolean) => void }> = [];
const tempDirs: string[] = [];

afterEach(() => {
  while (servers.length) servers.pop()!.stop(true);
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function deltaEvent(delta: Record<string, unknown>, usage?: Record<string, unknown>): string {
  return sse({
    id: "chatcmpl-test",
    model: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
    choices: [{ index: 0, delta, finish_reason: null }],
    ...(usage ? { usage } : {}),
  });
}

function buildTranscript(): string {
  return [
    deltaEvent({ role: "assistant" }),
    deltaEvent({ reasoning: "think" }, { prompt_tokens: 12, completion_tokens: 1, completion_tokens_details: { reasoning_tokens: 1 } }),
    deltaEvent({ content: "Hi " }, { prompt_tokens: 12, completion_tokens: 2, completion_tokens_details: { reasoning_tokens: 1 } }),
    deltaEvent({ content: "there" }),
    deltaEvent({ tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read_file" } }] }),
    deltaEvent({ tool_calls: [{ index: 0, function: { arguments: '{"path": "a' } }] }),
    deltaEvent({ tool_calls: [{ index: 0, function: { arguments: '.ts"}' } }] }),
    deltaEvent({ tool_calls: [{ index: 1, id: "call_b", function: { name: "finish_task", arguments: '{"summary":"ok"}' } }] }),
    sse({
      id: "chatcmpl-test",
      model: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 12, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 4 } },
    }),
    "data: [DONE]",
  ].join("");
}

function stable(result: ChatCompletionResult) {
  return {
    content: result.content,
    reasoning_content: result.reasoning_content,
    tool_calls: result.tool_calls,
    model: result.model,
    input_tokens: result.input_tokens,
    output_tokens: result.output_tokens,
    reasoning_tokens: result.reasoning_tokens,
    finish_reason: result.finish_reason,
  };
}

function assembleAt(transcript: string, splits: number[]): ChatCompletionResult {
  const assembler = new ChatStreamAssembler(0);
  let previous = 0;
  for (const split of [...splits, transcript.length]) {
    assembler.push(transcript.slice(previous, split));
    previous = split;
  }
  assembler.end();
  return assembler.result("fallback-model", 1_000);
}

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

describe("SSE assembly", () => {
  it("assembles the same completion no matter where the byte boundaries fall", () => {
    const transcript = buildTranscript();
    const whole = stable(assembleAt(transcript, []));

    for (let split = 1; split < transcript.length; split++) {
      expect(stable(assembleAt(transcript, [split]))).toEqual(whole);
    }

    const next = seeded(20_261_130);
    for (let sample = 0; sample < 200; sample++) {
      const first = 1 + Math.floor(next() * (transcript.length - 1));
      const second = first + Math.floor(next() * (transcript.length - first));
      expect(stable(assembleAt(transcript, [first, second]))).toEqual(whole);
    }
  });

  it("keeps streamed tool-call fragments in index order and takes the final usage", () => {
    const result = assembleAt(buildTranscript(), []);

    expect(result.content).toBe("Hi there");
    expect(result.reasoning_content).toBe("think");
    expect(result.reasoning_tokens).toBe(4);
    expect(result.input_tokens).toBe(12);
    expect(result.output_tokens).toBe(9);
    expect(result.finish_reason).toBe("tool_calls");
    expect(result.tool_calls).toEqual([
      { id: "call_a", type: "function", function: { name: "read_file", arguments: '{"path": "a.ts"}' } },
      { id: "call_b", type: "function", function: { name: "finish_task", arguments: '{"summary":"ok"}' } },
    ]);
  });

  it("reports a streamed error payload instead of an empty completion", () => {
    const assembler = new ChatStreamAssembler(0);
    assembler.push(sse({ error: { message: "inference backend failed" } }));
    assembler.end();
    expect(assembler.error).toBe("inference backend failed");
  });
});

async function serve(body: (controller: ReadableStreamDefaultController<Uint8Array>) => Promise<void>) {
  const server = Bun.serve({
    port: 0,
    fetch() {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          void body(controller).finally(() => {
            try {
              controller.close();
            } catch {}
          });
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  servers.push(server);
  return { url: server.url.href };
}

function send(controller: ReadableStreamDefaultController<Uint8Array>) {
  const encoder = new TextEncoder();
  return (text: string) => controller.enqueue(encoder.encode(text));
}

describe("chatCompletion over HTTP", () => {
  it("reads a live SSE stream and reports the first token before the last", async () => {
    const { url } = await serve(async (controller) => {
      const write = send(controller);
      write(deltaEvent({ reasoning: "consider" }));
      await Bun.sleep(30);
      write(deltaEvent({ content: "streamed " }));
      write(deltaEvent({ content: "answer" }));
      await Bun.sleep(50);
      write(deltaEvent({ tool_calls: [{ index: 0, id: "call_x", function: { name: "read_file", arguments: '{"path":"' } }] }));
      write(deltaEvent({ tool_calls: [{ index: 0, function: { arguments: 'b.ts"}' } }] }));
      write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 40, completion_tokens: 12, completion_tokens_details: { reasoning_tokens: 5 } } }));
      write("data: [DONE]");
    });

    const started = performance.now();
    const result = await chatCompletion("test-key", {
      model: "syn:large:text",
      messages: [{ role: "user", content: "hello" }],
    }, { SYNTHETIC_API_BASE_URL: url } as NodeJS.ProcessEnv);
    const elapsed = Math.round(performance.now() - started);

    expect(result.content).toBe("streamed answer");
    expect(result.reasoning_content).toBe("consider");
    expect(result.tool_calls[0]?.function.arguments).toBe('{"path":"b.ts"}');
    expect(result.input_tokens).toBe(40);
    expect(result.output_tokens).toBe(12);
    expect(result.reasoning_tokens).toBe(5);
    expect(result.finish_reason).toBe("tool_calls");
    expect(result.first_token_ms).toBeLessThan(result.latency_ms);
    expect(result.latency_ms).toBeLessThanOrEqual(elapsed + 1);
  });

  it("still reads a provider that answers with one JSON body instead of a stream", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({
          model: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
          usage: { prompt_tokens: 7, completion_tokens: 3, completion_tokens_details: { reasoning_tokens: 2 } },
          choices: [{ finish_reason: "stop", message: { content: "plain answer", tool_calls: [] } }],
        }),
    });
    servers.push(server);

    const result = await chatCompletion("test-key", {
      model: "syn:large:text",
      messages: [{ role: "user", content: "hello" }],
    }, { SYNTHETIC_API_BASE_URL: server.url.href } as NodeJS.ProcessEnv);

    expect(result.content).toBe("plain answer");
    expect(result.model).toBe("deepseek-ai/DeepSeek-V4.1-Flash-1017");
    expect(result.input_tokens).toBe(7);
    expect(result.output_tokens).toBe(3);
    expect(result.reasoning_tokens).toBe(2);
    expect(result.finish_reason).toBe("stop");
  });

  it("aborts a stalled SSE stream on idle timeout even when keepalive comments arrive", async () => {
    const { url } = await serve(async (controller) => {
      const write = send(controller);
      write(deltaEvent({ reasoning: "initial thought" }));
      for (let i = 0; i < 8; i += 1) {
        await Bun.sleep(40);
        try {
          write(": keepalive\n\n");
        } catch {
          break;
        }
      }
    });

    const started = performance.now();
    let caught: unknown;
    try {
      await chatCompletion("test-key", {
        model: "syn:large:text",
        messages: [{ role: "user", content: "hello" }],
        timeoutMs: 5_000,
        streamIdleTimeoutMs: 120,
      }, { SYNTHETIC_API_BASE_URL: url } as NodeJS.ProcessEnv);
    } catch (err) {
      caught = err;
    }
    const elapsed = performance.now() - started;

    expect(caught).toBeInstanceOf(ModelStreamStallError);
    expect((caught as Error).message).toContain("mid-stream");
    expect((caught as Error).message).toContain("stage: model_call");
    expect(elapsed).toBeLessThan(1_000);
  });

  it("keeps an active slow stream alive past streamIdleTimeoutMs as long as tokens arrive", async () => {
    const { url } = await serve(async (controller) => {
      const write = send(controller);
      for (const word of ["one ", "two ", "three ", "four ", "five"]) {
        write(deltaEvent({ content: word }));
        await Bun.sleep(45);
      }
      write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 5 } }));
      write("data: [DONE]");
    });

    const result = await chatCompletion("test-key", {
      model: "syn:large:text",
      messages: [{ role: "user", content: "count" }],
      timeoutMs: 5_000,
      streamIdleTimeoutMs: 120,
    }, { SYNTHETIC_API_BASE_URL: url } as NodeJS.ProcessEnv);

    expect(result.content).toBe("one two three four five");
    expect(result.finish_reason).toBe("stop");
  });

  it("aborts a runaway thinking-only SSE stream when reasoning exceeds maxReasoningDurationMs without emitting output", async () => {
    const { url } = await serve(async (controller) => {
      const write = send(controller);
      for (let i = 0; i < 20; i += 1) {
        try {
          write(deltaEvent({ reasoning: `thinking step ${i} ` }));
        } catch {
          break;
        }
        await Bun.sleep(25);
      }
    });

    const started = performance.now();
    let caught: unknown;
    try {
      await chatCompletion("test-key", {
        model: "syn:large:text",
        messages: [{ role: "user", content: "solve" }],
        timeoutMs: 5_000,
        streamIdleTimeoutMs: 2_000,
        maxReasoningDurationMs: 120,
      }, { SYNTHETIC_API_BASE_URL: url } as NodeJS.ProcessEnv);
    } catch (err) {
      caught = err;
    }
    const elapsed = performance.now() - started;

    expect(caught).toBeInstanceOf(ModelStreamStallError);
    expect((caught as ModelStreamStallError).reason).toBe("thinking_timeout");
    expect((caught as Error).message).toContain("thinking phase");
    expect(elapsed).toBeLessThan(1_000);
  });

  it("aborts a repetitive thinking loop immediately once the same reasoning phrase repeats", async () => {
    const { url } = await serve(async (controller) => {
      const write = send(controller);
      const phrase = "Wait, let me double check the sandbox API signature and verify whether the policy struct requires another lifetime parameter before proceeding. ";
      for (let i = 0; i < 60; i += 1) {
        try {
          write(deltaEvent({ reasoning: phrase }));
        } catch {
          break;
        }
        await Bun.sleep(5);
      }
    });

    let caught: unknown;
    try {
      await chatCompletion("test-key", {
        model: "syn:large:text",
        messages: [{ role: "user", content: "solve" }],
        timeoutMs: 5_000,
        streamIdleTimeoutMs: 2_000,
        maxReasoningDurationMs: 4_000,
      }, { SYNTHETIC_API_BASE_URL: url } as NodeJS.ProcessEnv);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ModelStreamStallError);
    expect((caught as ModelStreamStallError).reason).toBe("thinking_loop");
    expect((caught as Error).message).toContain("repetitive thinking loop");
  });

  it("auto-retries transient upstream 502/503/504 responses and succeeds when upstream recovers", async () => {
    let attempts = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        attempts += 1;
        if (attempts === 1) return new Response("Bad Gateway", { status: 502 });
        if (attempts === 2) return new Response("Service Unavailable", { status: 503 });
        return Response.json({
          model: "hf:zai-org/GLM-5.3",
          usage: { prompt_tokens: 10, completion_tokens: 5 },
          choices: [{ finish_reason: "stop", message: { content: "recovered after 502+503", tool_calls: [] } }],
        });
      },
    });
    servers.push(server);

    const result = await chatCompletion("test-key", {
      model: "hf:zai-org/GLM-5.3",
      messages: [{ role: "user", content: "hello" }],
      retryBaseDelayMs: 5,
    }, { SYNTHETIC_API_BASE_URL: server.url.href } as NodeJS.ProcessEnv);

    expect(attempts).toBe(3);
    expect(result.content).toBe("recovered after 502+503");
  });

  it("emits onStreamProgress transitions from thinking to output during SSE streaming", async () => {
    const events: Array<{ phase: string; reasoningChars: number; contentChars: number; toolCalls: number }> = [];
    const { url } = await serve(async (controller) => {
      const write = send(controller);
      write(deltaEvent({ reasoning: "step one " }));
      write(deltaEvent({ reasoning: "step two" }));
      await Bun.sleep(15);
      write(deltaEvent({ content: "final answer" }));
      write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 8, completion_tokens: 4 } }));
      write("data: [DONE]");
    });

    const result = await chatCompletion("test-key", {
      model: "syn:large:text",
      messages: [{ role: "user", content: "think then answer" }],
      onStreamProgress: (info) => events.push(info),
    }, { SYNTHETIC_API_BASE_URL: url } as NodeJS.ProcessEnv);

    expect(result.content).toBe("final answer");
    expect(events.map((e) => e.phase)).toEqual(["thinking", "output"]);
    expect(events[0]!.reasoningChars).toBeGreaterThan(0);
    expect(events[1]!.contentChars).toBe("final answer".length);
  });

  it("throws TransientUpstreamError after exhausting 502 retries and does not retry 400", async () => {
    let badGatewayAttempts = 0;
    const server502 = Bun.serve({
      port: 0,
      fetch() {
        badGatewayAttempts += 1;
        return new Response("upstream 502", { status: 502 });
      },
    });
    servers.push(server502);

    let caught502: unknown;
    try {
      await chatCompletion("test-key", {
        model: "hf:zai-org/GLM-5.3-Flash",
        messages: [{ role: "user", content: "hi" }],
        maxRetries: 2,
        retryBaseDelayMs: 5,
      }, { SYNTHETIC_API_BASE_URL: server502.url.href } as NodeJS.ProcessEnv);
    } catch (err) {
      caught502 = err;
    }
    expect(badGatewayAttempts).toBe(3);
    expect(caught502).toBeInstanceOf(TransientUpstreamError);
    expect((caught502 as TransientUpstreamError).status).toBe(502);
    expect((caught502 as TransientUpstreamError).attempts).toBe(3);

    let badReqAttempts = 0;
    const server400 = Bun.serve({
      port: 0,
      fetch() {
        badReqAttempts += 1;
        return new Response("invalid request", { status: 400 });
      },
    });
    servers.push(server400);

    let caught400: unknown;
    try {
      await chatCompletion("test-key", {
        model: "hf:zai-org/GLM-5.3-Flash",
        messages: [{ role: "user", content: "hi" }],
        maxRetries: 3,
        retryBaseDelayMs: 5,
      }, { SYNTHETIC_API_BASE_URL: server400.url.href } as NodeJS.ProcessEnv);
    } catch (err) {
      caught400 = err;
    }
    expect(badReqAttempts).toBe(1);
    expect(caught400).not.toBeInstanceOf(TransientUpstreamError);
    expect(String(caught400)).toContain("400");
  });
});

describe("review model routing", () => {
  it("includes large untracked files when files + include_untracked=true are passed and retries stalled review chunks on low reasoning", async () => {
    const seenEfforts: string[] = [];
    const seenModels: string[] = [];
    let attempt = 0;
    const mockServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { model: string; reasoning_effort?: string };
        seenEfforts.push(body.reasoning_effort ?? "");
        seenModels.push(body.model);
        attempt += 1;
        if (attempt === 1) {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const interval = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning: "still thinking... " }, finish_reason: null }] })}\n\n`));
                } catch {
                  clearInterval(interval);
                }
              }, 25);
              req.signal.addEventListener("abort", () => {
                clearInterval(interval);
                try { controller.close(); } catch {}
              });
            },
          });
          return new Response(stream, { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({
          model: body.model,
          usage: { prompt_tokens: 20, completion_tokens: 10 },
          choices: [{ finish_reason: "stop", message: { content: "Reviewed code_mode.rs and design.rs cleanly." } }],
        });
      },
    });
    servers.push(mockServer);

    const dir = mkdtempSync(join(tmpdir(), "smcp-review-"));
    tempDirs.push(dir);
    const repoDir = join(dir, "repo");
    Bun.spawnSync(["git", "init", repoDir]);
    Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: repoDir });
    Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: repoDir });
    mkdirSync(join(repoDir, "app", "src-tauri", "src", "agent"), { recursive: true });
    writeFileSync(join(repoDir, "app", "src-tauri", "src", "agent", "design.rs"), "pub fn init() {}\n", "utf8");
    writeFileSync(join(repoDir, "app", "src-tauri", "src", "agent", "unchanged.rs"), "pub fn same() {}\n", "utf8");
    Bun.spawnSync(["git", "add", "."], { cwd: repoDir });
    Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: repoDir });

    writeFileSync(join(repoDir, "app", "src-tauri", "src", "agent", "design.rs"), "pub fn init() { let _x = 1; }\n", "utf8");
    const bigUntracked = `pub fn code_mode_entry() {}\n${"// line of code\n".repeat(1_500)}`;
    expect(bigUntracked.length).toBeGreaterThan(20_000);
    writeFileSync(join(repoDir, "app", "src-tauri", "src", "agent", "code_mode.rs"), bigUntracked, "utf8");

    const db = openDb(join(dir, "data.sqlite3"));
    updateSettings(db, { reasoning_effort: "medium" });
    const env: NodeJS.ProcessEnv = {
      SYNTHETIC_API_KEY: "test-key",
      SYNTHETIC_API_BASE_URL: `http://127.0.0.1:${mockServer.port}`,
      SYNTHETIC_MAX_REASONING_DURATION_MS: "120",
    };

    try {
      const rev = await toolReviewDiff(
        db,
        {
          repo_path: repoDir,
          git_range: "HEAD",
          include_untracked: true,
          model: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
          fallback_model: "hf:zai-org/GLM-5.3-Flash",
          files: [
            "./app/src-tauri/src/agent/code_mode.rs",
            "app/src-tauri/src/agent/design.rs",
            "app/src-tauri/src/agent/unchanged.rs",
          ],
        },
        env,
      ) as Record<string, unknown>;

      expect(rev.files_reviewed).toContain("app/src-tauri/src/agent/code_mode.rs");
      expect(rev.files_reviewed).toContain("app/src-tauri/src/agent/design.rs");
      expect(rev.skipped_files).toEqual([
        { file: "app/src-tauri/src/agent/unchanged.rs", reason: "no diff changes" },
      ]);
      expect(seenEfforts).toEqual(["medium", "low"]);
      expect(seenModels).toEqual(["deepseek-ai/DeepSeek-V4.1-Flash-1017", "hf:zai-org/GLM-5.3-Flash"]);
      expect(rev).toMatchObject({
        requested_model: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
        model: "hf:zai-org/GLM-5.3-Flash",
        fallback_model: "hf:zai-org/GLM-5.3-Flash",
        fallback_used: true,
        model_calls: 2,
      });
      expect(String(rev.review)).toContain("Reviewed code_mode.rs");
    } finally {
      db.close();
    }
  });

  it("retries with reasoning_effort=none when review_diff hits reasoning token overflow at low effort", async () => {
    const seenEfforts: string[] = [];
    let attempt = 0;
    const mockServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { model: string; reasoning_effort?: string };
        seenEfforts.push(body.reasoning_effort ?? "");
        attempt += 1;
        if (attempt === 1) {
          return Response.json({
            model: body.model,
            usage: { prompt_tokens: 100, completion_tokens: 16384 },
            choices: [{ finish_reason: "length", message: { content: "", reasoning: "endless reasoning...", tool_calls: [] } }],
          });
        }
        return Response.json({
          model: body.model,
          usage: { prompt_tokens: 100, completion_tokens: 200 },
          choices: [{ finish_reason: "stop", message: { content: "Clean non-thinking review after overflow.", tool_calls: [] } }],
        });
      },
    });
    servers.push(mockServer);

    const dir = mkdtempSync(join(tmpdir(), "smcp-overflow-"));
    tempDirs.push(dir);
    const db = openDb(join(dir, "data.sqlite3"));
    updateSettings(db, { reasoning_effort: "low" });
    try {
      const rev = await toolReviewDiff(
        db,
        { diff: "+const x = 1;\n", model: "syn:large:text" },
        { SYNTHETIC_API_KEY: "test-key", SYNTHETIC_API_BASE_URL: `http://127.0.0.1:${mockServer.port}` },
      ) as Record<string, unknown>;
      expect(seenEfforts).toEqual(["low", "none"]);
      expect(rev.model_calls).toBe(2);
      expect(String(rev.review)).toContain("Clean non-thinking review after overflow.");
    } finally {
      db.close();
    }
  });
});
