import { compactMessagesForModel } from "./agent-context.ts";
import type { WorkerProgress } from "./agent-progress.ts";
import { MODEL_CALL_TIMEOUT_MS, ModelStreamStallError, chatCompletion, stepDownReasoningEffort, type ChatCompletionResult, type ChatMessage, type ReasoningEffort } from "./synthetic.ts";

export interface ModelCallInput {
  apiKey: string;
  env: NodeJS.ProcessEnv;
  model: string;
  messages: ChatMessage[];
  tools: unknown[];
  maxOutputTokens: number;
  blockFastMode: boolean;
  turnNumber: number;
  setActivity: (label: string) => void;
  sessionBudgetMs: number;
  runStarted: number;
  interactiveCallTimeoutMs: number;
  isFanout: boolean;
  signal: AbortSignal;
  progress: WorkerProgress;
  flushProgress: () => void;
  activeReasoningEffort: ReasoningEffort;
  stepDownCeiling: ReasoningEffort;
}

export interface ModelCallResult {
  result: ChatCompletionResult;
  activeReasoningEffort: ReasoningEffort;
  stepDownCeiling: ReasoningEffort;
}

export async function callModelWithRecovery(input: ModelCallInput): Promise<ModelCallResult> {
  let { activeReasoningEffort, stepDownCeiling } = input;
  const { turnNumber, setActivity } = input;
  const formatChars = (n: number) => (n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : `${n}`);
  const remainingMs = () => input.sessionBudgetMs - (Date.now() - input.runStarted);
  const callModel = (effort: ReasoningEffort): Promise<ChatCompletionResult> =>
    chatCompletion(
      input.apiKey,
      {
        model: input.model,
        messages: compactMessagesForModel(input.messages),
        tools: input.tools,
        tool_choice: "auto",
        max_tokens: input.maxOutputTokens,
        reasoning_effort: effort,
        blockFastMode: input.blockFastMode,
        timeoutMs: input.isFanout
          ? Math.max(1_000, Math.min(MODEL_CALL_TIMEOUT_MS, remainingMs()))
          : input.interactiveCallTimeoutMs,
        onStreamProgress: ({ phase, reasoningChars, contentChars, toolCalls }) => {
          if (phase === "thinking") {
            setActivity(`thinking (turn ${turnNumber}, ${formatChars(reasoningChars)} chars)`);
          } else {
            const detail = toolCalls > 0 ? `${toolCalls} tool call(s)` : `${formatChars(contentChars)} chars`;
            setActivity(`streaming output (turn ${turnNumber}, ${detail})`);
          }
        },
        signal: input.signal,
      },
      input.env,
    );

  let result: ChatCompletionResult;
  try {
    result = await callModel(activeReasoningEffort);
    if (result.reasoning_overflow && activeReasoningEffort !== "none" && !input.signal.aborted) {
      if (remainingMs() > 1_000) {
        activeReasoningEffort = "none";
        stepDownCeiling = "none";
        input.progress.reasoning_effort = "none";
        input.flushProgress();
        setActivity(`retrying after reasoning token overflow (turn ${turnNumber}, reasoning: none)`);
        result = await callModel("none");
      }
    }
  } catch (err) {
    if (err instanceof ModelStreamStallError && !input.signal.aborted && remainingMs() > 1_000) {
      const nextEffort = stepDownReasoningEffort(activeReasoningEffort);
      activeReasoningEffort = nextEffort;
      stepDownCeiling = nextEffort;
      input.progress.reasoning_effort = nextEffort;
      input.flushProgress();
      const stallKind = err.reason === "idle" ? "stream stall" : "thinking stall";
      setActivity(`retrying after ${stallKind} (turn ${turnNumber}, reasoning: ${nextEffort})`);
      try {
        result = await callModel(nextEffort);
      } catch (retryErr) {
        if (retryErr instanceof ModelStreamStallError) {
          throw new Error(
            `Model stream stalled twice on turn ${turnNumber} (including retry with reasoning_effort: ${nextEffort}; stage: model_call, model: ${retryErr.model}).`,
          );
        }
        throw retryErr;
      }
    } else {
      throw err;
    }
  }
  return { result, activeReasoningEffort, stepDownCeiling };
}
