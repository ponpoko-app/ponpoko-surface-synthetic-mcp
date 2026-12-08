import type { ChatMessage, ToolCall } from "./synthetic.ts";

interface CallMeta {
  name: string;
  path: string;
  turnIndex: number;
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function compactMessagesForModel(
  messages: ChatMessage[],
  options?: { keepRecentTurns?: number },
): ChatMessage[] {
  const keepRecentTurns = Math.max(1, options?.keepRecentTurns ?? 6);
  const totalAssistantTurns = messages.reduce((count, msg) => count + (msg.role === "assistant" ? 1 : 0), 0);
  if (totalAssistantTurns <= keepRecentTurns) {
    return messages;
  }

  const cutoffTurn = totalAssistantTurns - keepRecentTurns;
  const callMetaById = new Map<string, CallMeta>();
  const latestEditTurnByPath = new Map<string, number>();

  let turnCursor = 0;
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    turnCursor += 1;
    for (const tc of msg.tool_calls ?? []) {
      const args = parseArgs(tc.function.arguments);
      const path = typeof args.path === "string" ? args.path.trim() : "";
      callMetaById.set(tc.id, { name: tc.function.name, path, turnIndex: turnCursor });
      if ((tc.function.name === "write_file" || tc.function.name === "edit_file") && path) {
        latestEditTurnByPath.set(path, turnCursor);
      }
    }
  }

  let assistantTurn = 0;
  return messages.map((msg, index) => {
    if (index <= 1 || msg.role === "system" || msg.role === "user") {
      return msg;
    }

    if (msg.role === "assistant") {
      assistantTurn += 1;
      if (assistantTurn > cutoffTurn || !msg.tool_calls?.length) {
        return msg;
      }
      let changed = false;
      const compactedCalls: ToolCall[] = msg.tool_calls.map((tc) => {
        if (tc.function.name === "write_file" && tc.function.arguments.length > 2_000) {
          const args = parseArgs(tc.function.arguments);
          const path = typeof args.path === "string" ? args.path : "";
          const content = typeof args.content === "string" ? args.content : "";
          changed = true;
          return {
            ...tc,
            function: {
              ...tc.function,
              arguments: JSON.stringify({
                path,
                content: `[compacted write_file body: ${content.length} chars from T${assistantTurn}]`,
              }),
            },
          };
        }
        return tc;
      });
      return changed ? { ...msg, tool_calls: compactedCalls } : msg;
    }

    // msg.role === "tool"
    const meta = msg.tool_call_id ? callMetaById.get(msg.tool_call_id) : undefined;
    const msgTurn = meta?.turnIndex ?? assistantTurn;
    if (msgTurn > cutoffTurn) {
      return msg;
    }

    const content = typeof msg.content === "string" ? msg.content : "";
    const toolName = meta?.name ?? msg.name ?? "";
    const path = meta?.path ?? "";

    if (toolName === "read_file" && content.length > 600) {
      const latestEdit = path ? latestEditTurnByPath.get(path) : undefined;
      const superseded = latestEdit !== undefined && latestEdit > msgTurn;
      return {
        ...msg,
        content: `[Compacted read_file '${path || "file"}' from T${msgTurn} (${content.length} chars${superseded ? "; superseded by later edit" : ""}) — call read_file if you need current lines]`,
      };
    }

    if (toolName === "run_script" && content.length > 1_200) {
      const firstNl = content.indexOf("\n");
      const firstLine = firstNl === -1 ? "" : content.slice(0, firstNl + 1);
      const rest = firstNl === -1 ? content : content.slice(firstNl + 1);
      const head = rest.slice(0, 400);
      const tail = rest.slice(-300);
      const omitted = Math.max(0, rest.length - head.length - tail.length);
      return {
        ...msg,
        content: `${firstLine}${head}\n[...compacted ${omitted} chars from T${msgTurn}...]\n${tail}`,
      };
    }

    if ((toolName === "search_text" || toolName === "list_files") && content.length > 1_000) {
      const head = content.slice(0, 400);
      const omitted = Math.max(0, content.length - head.length);
      return {
        ...msg,
        content: `${head}\n[...compacted ${omitted} chars from T${msgTurn}]`,
      };
    }

    if (toolName === "edit_file" && content.length > 800) {
      const lines = content.split("\n");
      const firstLine = lines[0] ?? "";
      const notes = lines.slice(1).filter((line) => line.startsWith("["));
      return {
        ...msg,
        content: [firstLine, ...notes, "[snippet compacted]"].join("\n"),
      };
    }

    return msg;
  });
}
