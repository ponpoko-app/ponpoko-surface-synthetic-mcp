import type { ChatCompletionResult, ToolCall } from "./synthetic.ts";

export function recordValue(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function intValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

export function textValue(value: unknown): string {
  return typeof value === "string" ? value : "";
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

export function finalizeCompletion(parts: CompletionParts, fallbackModel: string, startedAt: number, finishedAt: number): ChatCompletionResult {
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

export function completionFromJson(json: Record<string, unknown>, fallbackModel: string, startedAt: number, finishedAt: number): ChatCompletionResult {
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
