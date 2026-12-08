export type ReasoningEffort = "none" | "low" | "medium" | "high";
export const DEFAULT_MODEL = "syn:large:text";

export function stepDownReasoningEffort(current: ReasoningEffort): ReasoningEffort {
  if (current === "high" || current === "medium") return "low";
  return "none";
}

const EFFORT_RANK: Record<ReasoningEffort, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
};

export function stepUpReasoningEffort(
  current: ReasoningEffort,
  ceiling: ReasoningEffort = "medium",
): ReasoningEffort {
  if (EFFORT_RANK[current] >= EFFORT_RANK[ceiling]) return current;
  if (current === "none") return "low";
  if (current === "low") return "medium";
  return current;
}
export const DEFAULT_OUTPUT_TOKENS = 65_536;
export const MAX_OUTPUT_TOKENS = 65_536;
export const MIN_OUTPUT_TOKENS = 256;
export const MAX_AGENT_TURNS = 500;
export const MODEL_CALL_TIMEOUT_MS = 300_000;
export const STREAM_IDLE_TIMEOUT_MS = 75_000;
export const REASONING_PHASE_TIMEOUT_MS = 180_000;
export const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
export const MAX_UPSTREAM_RETRIES = 3;
export const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
export const MAX_RETRY_DELAY_MS = 15_000;

export type StreamStallReason = "idle" | "thinking_timeout" | "thinking_loop";

export class TransientUpstreamError extends Error {
  readonly stage = "model_call";
  readonly retryable = true;
  readonly status: number | null;
  readonly attempts: number;
  readonly model: string;

  constructor(model: string, status: number | null, attempts: number, detail: string) {
    const code = status !== null ? `HTTP ${status}` : "network error";
    const suffix = detail ? `: ${detail}` : "";
    super(`Synthetic upstream failed after ${attempts} attempt(s) (${code}; stage: model_call, model: ${model})${suffix}`);
    this.name = "TransientUpstreamError";
    this.status = status;
    this.attempts = attempts;
    this.model = model;
  }
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_RETRY_DELAY_MS, Math.round(seconds * 1_000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, dateMs - Date.now()));
  }
  return null;
}

function computeRetryDelayMs(
  attempt: number,
  baseDelayMs: number,
  retryAfterHeader: string | null,
  remainingMs: number,
): number | null {
  const minReserveMs = baseDelayMs >= 100 ? 500 : 20;
  if (remainingMs <= minReserveMs) return null;
  const fromHeader = parseRetryAfterMs(retryAfterHeader);
  const exp = Math.min(MAX_RETRY_DELAY_MS, baseDelayMs * 2 ** (attempt - 1));
  const jitter = baseDelayMs >= 50 ? Math.round(Math.random() * baseDelayMs * 0.25) : 0;
  const target = fromHeader !== null ? fromHeader : exp + jitter;
  if (target > remainingMs - minReserveMs) return null;
  return Math.max(0, target);
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("Request aborted."));
    }
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Request aborted."));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("Request aborted."));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class ModelStreamStallError extends Error {
  readonly stage = "model_call";
  readonly idleTimeoutMs: number;
  readonly model: string;
  readonly hadFirstToken: boolean;
  readonly reason: StreamStallReason;

  constructor(model: string, idleTimeoutMs: number, hadFirstToken: boolean, reason: StreamStallReason = "idle") {
    const duration = idleTimeoutMs >= 1_000 ? `${Math.round(idleTimeoutMs / 1000)}s` : `${Math.round(idleTimeoutMs)}ms`;
    const detail =
      reason === "thinking_timeout"
        ? `stuck in thinking phase for ${duration} with no content or tool calls`
        : reason === "thinking_loop"
          ? `detected repetitive thinking loop after ${duration} with no content or tool calls`
          : `${hadFirstToken ? "mid-stream" : "waiting for first token"}, no new tokens for ${duration}`;
    super(`Model stream stalled (${detail}; stage: model_call, model: ${model}).`);
    this.name = "ModelStreamStallError";
    this.idleTimeoutMs = idleTimeoutMs;
    this.model = model;
    this.hadFirstToken = hadFirstToken;
    this.reason = reason;
  }
}

export interface QuotaInfo {
  weekly: {
    percent_remaining: number | null;
    next_regen_at: string | null;
  } | null;
}

export interface SyntheticModelInfo {
  id: string;
  owned_by: string;
  context_length: number | null;
  supports_vision: boolean;
  is_infinite: boolean;
  is_fast: boolean;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  name?: string;
  tool_calls?: ToolCall[];
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatCompletionResult {
  content: string;
  reasoning_content?: string;
  tool_calls: ToolCall[];
  model: string;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  first_token_ms: number;
  latency_ms: number;
  finish_reason: string | null;
  reasoning_overflow?: boolean;
}

export function getBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.SYNTHETIC_API_BASE_URL?.trim() || "https://api.synthetic.new").replace(/\/+$/, "");
}

export function assertModelAllowed(model: string, blockFastMode: boolean): void {
  const trimmed = model.trim();
  if (!trimmed) throw new Error("Model must not be empty");
  if (blockFastMode && trimmed.startsWith("fast:")) {
    throw new Error(`Model '${trimmed}' is blocked because fast:* mode consumes 2x quota.`);
  }
  if (trimmed.startsWith("infinite:")) {
    throw new Error(`Model '${trimmed}' uses infinite:* mode, which is disabled in this build.`);
  }
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function intValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function textValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

interface ToolCallDraft {
  id: string;
  name: string;
  arguments: string;
}

interface CompletionParts {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  model: string | null;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  finishReason: string | null;
  firstTokenAt: number | null;
}

function finalizeCompletion(parts: CompletionParts, fallbackModel: string, startedAt: number, finishedAt: number): ChatCompletionResult {
  const reasoning_content = parts.reasoning.length ? parts.reasoning : undefined;
  const reasoning_overflow = !parts.content.length && !parts.toolCalls.length && Boolean(reasoning_content) && parts.finishReason === "length";
  const content = parts.content.length
    ? parts.content
    : !parts.toolCalls.length && reasoning_content
      ? parts.finishReason === "length"
        ? `[Model hit token limit during reasoning; partial output]\n${reasoning_content.slice(0, 1500)}`
        : reasoning_content
      : "";
  return {
    content,
    reasoning_content,
    tool_calls: parts.toolCalls,
    model: parts.model ?? fallbackModel,
    input_tokens: parts.promptTokens,
    output_tokens: parts.completionTokens,
    reasoning_tokens: parts.reasoningTokens,
    first_token_ms: Math.round((parts.firstTokenAt ?? finishedAt) - startedAt),
    latency_ms: Math.round(finishedAt - startedAt),
    finish_reason: parts.finishReason,
    ...(reasoning_overflow ? { reasoning_overflow: true } : {}),
  };
}

function completionFromJson(json: Record<string, unknown>, fallbackModel: string, startedAt: number, finishedAt: number): ChatCompletionResult {
  const choices = Array.isArray(json.choices) ? json.choices : [];
  const choice = recordValue(choices[0]);
  const message = recordValue(choice?.message) ?? {};
  const usage = recordValue(json.usage);
  const details = usage ? recordValue(usage.completion_tokens_details) : null;
  const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const toolCalls: ToolCall[] = rawCalls.map((raw, index) => {
    const call = recordValue(raw) ?? {};
    const fn = recordValue(call.function) ?? {};
    return {
      id: textValue(call.id) || `call_${index}`,
      type: "function" as const,
      function: { name: textValue(fn.name), arguments: textValue(fn.arguments) },
    };
  }).filter((call) => call.function.name.length > 0);
  return finalizeCompletion({
    content: textValue(message.content),
    reasoning: textValue(message.reasoning_content) || textValue(message.reasoning),
    toolCalls,
    model: textValue(json.model) || null,
    promptTokens: usage ? intValue(usage.prompt_tokens) : 0,
    completionTokens: usage ? intValue(usage.completion_tokens) : 0,
    reasoningTokens: details ? intValue(details.reasoning_tokens) : 0,
    finishReason: textValue(choice?.finish_reason) || null,
    firstTokenAt: null,
  }, fallbackModel, startedAt, finishedAt);
}

export class ChatStreamAssembler {
  private buffer = "";
  private content = "";
  private reasoning = "";
  private readonly drafts = new Map<number, ToolCallDraft>();
  private promptTokens = 0;
  private completionTokens = 0;
  private reasoningTokens = 0;
  private resolvedModel: string | null = null;
  private finishReason: string | null = null;
  private failure: string | null = null;
  private firstDeltaAt: number | null = null;
  private progress = 0;

  constructor(private readonly startedAt: number) {}

  get error(): string | null {
    return this.failure;
  }

  get progressCount(): number {
    return this.progress;
  }

  get hasFirstToken(): boolean {
    return this.firstDeltaAt !== null;
  }

  get hasReasoning(): boolean {
    return this.reasoning.length > 0;
  }

  get reasoningLength(): number {
    return this.reasoning.length;
  }

  get contentLength(): number {
    return this.content.length;
  }

  get toolCallCount(): number {
    return this.drafts.size;
  }

  get hasOutput(): boolean {
    return this.content.length > 0 || this.drafts.size > 0 || this.finishReason !== null;
  }

  hasPendingData(): boolean {
    return this.buffer.split("\n").some((line) => line.startsWith("data:") && line.slice(5).trim().length > 0);
  }

  hasReasoningLoop(): boolean {
    if (this.hasOutput || this.reasoning.length < 6_000) return false;
    const window = this.reasoning.slice(-4_000).trimEnd();
    if (window.length < 640) return false;
    const sample = window.slice(-160);
    if (sample.replace(/\s+/g, "").length < 30) return false;
    let count = 0;
    let pos = 0;
    while (pos <= window.length - sample.length) {
      const idx = window.indexOf(sample, pos);
      if (idx === -1) break;
      count += 1;
      if (count >= 4) return true;
      pos = idx + sample.length;
    }
    return false;
  }

  push(chunk: string): void {
    this.buffer += chunk;
    let separator = this.buffer.indexOf("\n\n");
    while (separator !== -1) {
      this.consume(this.buffer.slice(0, separator));
      this.buffer = this.buffer.slice(separator + 2);
      separator = this.buffer.indexOf("\n\n");
    }
  }

  end(): void {
    const trailing = this.buffer;
    this.buffer = "";
    if (trailing.trim()) this.consume(trailing);
  }

  result(fallbackModel: string, finishedAt: number): ChatCompletionResult {
    const toolCalls: ToolCall[] = [...this.drafts.entries()]
      .sort(([left], [right]) => left - right)
      .filter(([, draft]) => draft.name.length > 0)
      .map(([index, draft]) => ({
        id: draft.id || `call_${index}`,
        type: "function",
        function: { name: draft.name, arguments: draft.arguments },
      }));
    return finalizeCompletion({
      content: this.content,
      reasoning: this.reasoning,
      toolCalls,
      model: this.resolvedModel,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      reasoningTokens: this.reasoningTokens,
      finishReason: this.finishReason,
      firstTokenAt: this.firstDeltaAt,
    }, fallbackModel, this.startedAt, finishedAt);
  }

  private consume(block: string): void {
    const payload = block
      .split("\n")
      .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("");
    if (!payload || payload === "[DONE]") return;

    let event: Record<string, unknown>;
    try {
      const parsed = JSON.parse(payload);
      const record = recordValue(parsed);
      if (!record) return;
      event = record;
    } catch {
      return;
    }

    const eventError = recordValue(event.error);
    if (eventError) {
      this.failure = textValue(eventError.message) || JSON.stringify(eventError).slice(0, 400);
      this.progress += 1;
      return;
    }
    if (typeof event.model === "string" && event.model) this.resolvedModel = event.model;

    const usage = recordValue(event.usage);
    if (usage) {
      this.promptTokens = Math.max(this.promptTokens, intValue(usage.prompt_tokens));
      this.completionTokens = Math.max(this.completionTokens, intValue(usage.completion_tokens));
      const details = recordValue(usage.completion_tokens_details);
      if (details) this.reasoningTokens = Math.max(this.reasoningTokens, intValue(details.reasoning_tokens));
    }

    const choices = Array.isArray(event.choices) ? event.choices : [];
    const choice = recordValue(choices[0]);
    if (!choice) return;
    if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
      this.finishReason = choice.finish_reason;
      this.progress += 1;
    }

    const delta = recordValue(choice.delta) ?? {};
    const contentText = textValue(delta.content);
    const reasoningText = textValue(delta.reasoning) || textValue(delta.reasoning_content);
    const callDeltas = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    if (contentText || reasoningText || callDeltas.length) {
      if (this.firstDeltaAt === null) this.firstDeltaAt = performance.now();
      this.progress += 1;
    }
    this.content += contentText;
    this.reasoning += reasoningText;
    for (const rawDelta of callDeltas) {
      const record = recordValue(rawDelta);
      if (!record) continue;
      const index = typeof record.index === "number" ? record.index : this.drafts.size;
      const draft = this.drafts.get(index) ?? { id: "", name: "", arguments: "" };
      const id = textValue(record.id);
      if (id) draft.id = id;
      const fn = recordValue(record.function);
      if (fn) {
        const name = textValue(fn.name);
        if (name) draft.name = name;
        if (typeof fn.arguments === "string") draft.arguments += fn.arguments;
      }
      this.drafts.set(index, draft);
    }
  }
}

export async function fetchQuota(apiKey: string, env: NodeJS.ProcessEnv = process.env): Promise<QuotaInfo> {
  const res = await fetch(`${getBaseUrl(env)}/v2/quotas`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Synthetic /v2/quotas failed (${res.status}): ${body.slice(0, 300)}`);
  }
  const data = (await res.json()) as Record<string, unknown>;
  const wrapped = recordValue(data.data);
  const weeklyRaw = recordValue(data.planWeeklyLimit)
    ?? recordValue(wrapped?.planWeeklyLimit)
    ?? recordValue(data.weeklyTokenLimit)
    ?? recordValue(wrapped?.weeklyTokenLimit);
  if (!weeklyRaw) return { weekly: null };
  const remaining = weeklyRaw.percentRemaining;
  return { weekly: {
    percent_remaining: typeof remaining === "number" && Number.isFinite(remaining)
      ? Math.min(100, Math.max(0, Math.round(remaining * 10) / 10)) : null,
    next_regen_at: typeof weeklyRaw.nextRegenAt === "string" ? weeklyRaw.nextRegenAt : null,
  } };
}

export async function fetchModels(apiKey: string, env: NodeJS.ProcessEnv = process.env): Promise<SyntheticModelInfo[]> {
  const res = await fetch(`${getBaseUrl(env)}/openai/v1/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Synthetic /openai/v1/models failed (${res.status}): ${body.slice(0, 300)}`);
  }
  const data = (await res.json()) as { data?: Array<Record<string, unknown>> };
  const list = Array.isArray(data.data) ? data.data : [];

  return list
    .map((m): SyntheticModelInfo => {
      const id = String(m.id ?? "");
      const lower = id.toLowerCase();
      const ctx =
        typeof m.context_length === "number"
          ? m.context_length
          : typeof m.max_context_length === "number"
            ? m.max_context_length
            : null;
      return {
        id,
        owned_by: String(m.owned_by ?? "synthetic"),
        context_length: ctx,
        supports_vision: lower.includes("vision") || Boolean(m.supports_vision),
        is_infinite: lower.startsWith("infinite:"),
        is_fast: lower.startsWith("fast:"),
      };
    })
    .filter((m) => m.id.length > 0 && !m.is_infinite && !m.is_fast)
    .sort((a, b) => a.id.localeCompare(b.id));
}

export async function chatCompletion(
  apiKey: string,
  options: {
    model: string;
    messages: ChatMessage[];
    tools?: ToolDefinition[];
    tool_choice?: "auto" | "none";
    temperature?: number;
    max_tokens?: number;
    reasoning_effort?: ReasoningEffort;
    blockFastMode?: boolean;
    timeoutMs?: number;
    streamIdleTimeoutMs?: number;
    maxReasoningDurationMs?: number;
    maxRetries?: number;
    retryBaseDelayMs?: number;
    onStreamProgress?: (info: { phase: "thinking" | "output"; reasoningChars: number; contentChars: number; toolCalls: number }) => void;
    signal?: AbortSignal;
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<ChatCompletionResult> {
  assertModelAllowed(options.model, options.blockFastMode ?? true);
  const started = performance.now();
  const timeoutMs = options.timeoutMs ?? MODEL_CALL_TIMEOUT_MS;
  const maxRetries = Math.max(0, Math.min(5, Math.trunc(options.maxRetries ?? MAX_UPSTREAM_RETRIES)));
  const envRetryBase = Number(env.SYNTHETIC_RETRY_BASE_MS);
  const retryBaseDelayMs = options.retryBaseDelayMs
    ?? (Number.isFinite(envRetryBase) && envRetryBase >= 0 ? envRetryBase : DEFAULT_RETRY_BASE_DELAY_MS);
  const envIdle = Number(env.SYNTHETIC_STREAM_IDLE_TIMEOUT_MS);
  const idleTimeoutMs = options.streamIdleTimeoutMs
    ?? (Number.isFinite(envIdle) && envIdle > 0 ? envIdle : STREAM_IDLE_TIMEOUT_MS);
  const useIdleTimeout = idleTimeoutMs > 0 && idleTimeoutMs < timeoutMs;

  const envReasoning = Number(env.SYNTHETIC_MAX_REASONING_DURATION_MS);
  const reasoningTimeoutMs = options.maxReasoningDurationMs
    ?? (Number.isFinite(envReasoning) && envReasoning > 0 ? envReasoning : REASONING_PHASE_TIMEOUT_MS);
  const useReasoningTimeout = reasoningTimeoutMs > 0 && reasoningTimeoutMs < timeoutMs;

  const assembler = new ChatStreamAssembler(started);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const stallController = new AbortController();
  let stallError: ModelStreamStallError | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let reasoningTimer: ReturnType<typeof setTimeout> | null = null;
  let reasoningTimerArmed = false;

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };
  const clearReasoningTimer = () => {
    if (reasoningTimer !== null) {
      clearTimeout(reasoningTimer);
      reasoningTimer = null;
    }
  };
  const clearAllTimers = () => {
    clearIdleTimer();
    clearReasoningTimer();
  };
  const triggerStall = (err: ModelStreamStallError) => {
    if (stallError) return;
    stallError = err;
    clearAllTimers();
    stallController.abort(err);
  };
  const resetIdleTimer = () => {
    if (!useIdleTimeout || stallError) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      triggerStall(new ModelStreamStallError(options.model, idleTimeoutMs, assembler.hasFirstToken, "idle"));
    }, idleTimeoutMs);
  };
  const armReasoningTimerIfNeeded = () => {
    if (!useReasoningTimeout || stallError) return;
    if (assembler.hasOutput) {
      clearReasoningTimer();
      return;
    }
    if (!reasoningTimerArmed && assembler.hasReasoning) {
      reasoningTimerArmed = true;
      reasoningTimer = setTimeout(() => {
        if (!assembler.hasOutput) {
          triggerStall(new ModelStreamStallError(options.model, reasoningTimeoutMs, true, "thinking_timeout"));
        }
      }, reasoningTimeoutMs);
    }
  };

  const signals: AbortSignal[] = [timeoutSignal, stallController.signal];
  if (options.signal) signals.push(options.signal);
  const combinedSignal = AbortSignal.any(signals);

  const body: Record<string, unknown> = {
    model: options.model,
    messages: options.messages,
    temperature: options.temperature ?? 0.2,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (options.max_tokens !== undefined) body.max_tokens = options.max_tokens;
  if (options.reasoning_effort) body.reasoning_effort = options.reasoning_effort;
  if (options.tools?.length) {
    body.tools = options.tools;
    body.tool_choice = options.tool_choice ?? "auto";
  }

  let res!: Response;
  const totalAttempts = 1 + maxRetries;
  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    resetIdleTimer();
    try {
      res = await fetch(`${getBaseUrl(env)}/openai/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify(body),
        signal: combinedSignal,
      });
    } catch (err) {
      clearAllTimers();
      if (stallError && !options.signal?.aborted) {
        throw stallError;
      }
      if (timeoutSignal.aborted && !options.signal?.aborted) {
        throw new Error(`Model call timed out after ${Math.round(timeoutMs / 1000)}s (stage: model_call, model: ${options.model}).`);
      }
      if (options.signal?.aborted) {
        throw err;
      }
      const detail = err instanceof Error ? err.message : String(err);
      if (attempt < totalAttempts) {
        const remainingMs = timeoutMs - (performance.now() - started);
        const delayMs = computeRetryDelayMs(attempt, retryBaseDelayMs, null, remainingMs);
        if (delayMs !== null) {
          try {
            await sleepWithSignal(delayMs, combinedSignal);
            continue;
          } catch (sleepErr) {
            if (timeoutSignal.aborted && !options.signal?.aborted) {
              throw new Error(`Model call timed out after ${Math.round(timeoutMs / 1000)}s (stage: model_call, model: ${options.model}).`);
            }
            throw sleepErr;
          }
        }
      }
      throw new TransientUpstreamError(options.model, null, attempt, detail.slice(0, 400));
    }

    if (res.ok) {
      break;
    }

    clearAllTimers();
    const errText = (await res.text().catch(() => "")).slice(0, 400);
    if (RETRYABLE_HTTP_STATUSES.has(res.status)) {
      if (attempt < totalAttempts) {
        const remainingMs = timeoutMs - (performance.now() - started);
        const delayMs = computeRetryDelayMs(attempt, retryBaseDelayMs, res.headers.get("retry-after"), remainingMs);
        if (delayMs !== null) {
          try {
            await sleepWithSignal(delayMs, combinedSignal);
            continue;
          } catch (sleepErr) {
            if (timeoutSignal.aborted && !options.signal?.aborted) {
              throw new Error(`Model call timed out after ${Math.round(timeoutMs / 1000)}s (stage: model_call, model: ${options.model}).`);
            }
            throw sleepErr;
          }
        }
      }
      throw new TransientUpstreamError(options.model, res.status, attempt, errText || res.statusText);
    }

    throw new Error(`Synthetic chat/completions failed (${res.status}): ${errText}`);
  }
  if (!res.body) {
    clearAllTimers();
    throw new Error("Synthetic chat/completions returned no response body.");
  }

  const decoder = new TextDecoder();
  let mode: "sse" | "json" | null = null;
  let pending = "";
  let lastProgressEmitAt = 0;
  let lastProgressPhase: "thinking" | "output" | null = null;
  const emitStreamProgress = () => {
    if (!options.onStreamProgress) return;
    const phase: "thinking" | "output" | null = assembler.hasOutput
      ? "output"
      : assembler.hasReasoning
        ? "thinking"
        : null;
    if (!phase) return;
    const now = performance.now();
    if (phase !== lastProgressPhase || now - lastProgressEmitAt >= 3_000) {
      lastProgressPhase = phase;
      lastProgressEmitAt = now;
      try {
        options.onStreamProgress({
          phase,
          reasoningChars: assembler.reasoningLength,
          contentChars: assembler.contentLength,
          toolCalls: assembler.toolCallCount,
        });
      } catch {}
    }
  };
  const observe = (text: string): void => {
    const prevProgress = assembler.progressCount;
    if (mode === "sse") {
      assembler.push(text);
    } else {
      pending += text;
      if (mode !== "json") {
        const head = pending.trimStart();
        if (head.length) {
          mode = head.startsWith("data:") || head.startsWith(":") ? "sse" : "json";
          if (mode === "sse") {
            assembler.push(pending);
            pending = "";
          }
        }
      }
    }
    if (mode === "json") {
      if (text.length > 0) resetIdleTimer();
    } else if (mode === "sse") {
      armReasoningTimerIfNeeded();
      if (assembler.hasReasoningLoop()) {
        triggerStall(new ModelStreamStallError(options.model, Math.round(performance.now() - started), true, "thinking_loop"));
        return;
      }
      if (assembler.progressCount > prevProgress || (text.trim().length > 0 && assembler.hasPendingData())) {
        resetIdleTimer();
      }
      if (assembler.progressCount > prevProgress) {
        emitStreamProgress();
      }
    }
  };
  const reader = res.body.getReader();
  const onAbortStream = () => {
    void reader.cancel().catch(() => {});
  };
  if (combinedSignal.aborted) {
    onAbortStream();
  } else {
    combinedSignal.addEventListener("abort", onAbortStream, { once: true });
  }
  try {
    while (true) {
      if (combinedSignal.aborted) {
        throw combinedSignal.reason instanceof Error ? combinedSignal.reason : new Error("Request aborted.");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value) observe(decoder.decode(value, { stream: true }));
    }
    if (combinedSignal.aborted) {
      throw combinedSignal.reason instanceof Error ? combinedSignal.reason : new Error("Request aborted.");
    }
    observe(decoder.decode());
  } catch (err) {
    if (stallError && !options.signal?.aborted) {
      throw stallError;
    }
    if (timeoutSignal.aborted && !options.signal?.aborted) {
      throw new Error(`Model call timed out during stream after ${Math.round(timeoutMs / 1000)}s (stage: model_call, model: ${options.model}).`);
    }
    throw err;
  } finally {
    clearAllTimers();
    combinedSignal.removeEventListener("abort", onAbortStream);
    reader.releaseLock();
  }

  if (mode === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(pending);
    } catch {
      throw new Error(`Synthetic chat/completions returned unreadable body: ${pending.slice(0, 300)}`);
    }
    const record = recordValue(parsed);
    if (!record) throw new Error("Synthetic chat/completions returned a non-object body.");
    return completionFromJson(record, options.model, started, performance.now());
  }

  assembler.end();
  if (assembler.error) throw new Error(`Synthetic stream failed: ${assembler.error}`);
  return assembler.result(options.model, performance.now());
}
