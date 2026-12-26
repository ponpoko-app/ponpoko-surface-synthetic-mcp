export interface PendingCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  parseError?: string;
}

export interface RawToolCall {
  id: string;
  function: { name: string; arguments?: string };
}

export function parsePendingCalls(rawCalls: RawToolCall[]): PendingCall[] {
  return rawCalls.map((tc) => {
    let args: Record<string, unknown> = {};
    let parseError: string | undefined;
    const rawArgs = tc.function.arguments ?? "";
    if (rawArgs.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        } else {
          parseError = "arguments must be a JSON object";
        }
      } catch (err) {
        parseError = err instanceof Error ? err.message : String(err);
      }
    }
    return { id: tc.id, name: tc.function.name, args, parseError };
  });
}

export function invalidArgumentsOutput(call: PendingCall): string {
  return `Error: Invalid JSON arguments for tool '${call.name}' (${call.parseError}). The tool call may have been truncated or unescaped characters — retry with valid JSON (or smaller edits).`;
}
