import type { Database } from "bun:sqlite";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { resolveApiKey } from "./credentials.ts";
import { getSettings, recordInvocation, setCache, type ReasoningEffort } from "./db.ts";
import {
  activateL3Version,
  deleteL2Memory,
  dismissL2Memories,
  getActiveL3Prompt,
  getPromotionCandidates,
  listL1Sessions,
  listL2Memories,
  listL3Prompts,
  promoteToL3,
  pruneMemory,
  recordL2Memory,
  retrieveRelevantL2,
  toggleL2Memory,
} from "./memory.ts";
import { MODEL_CALL_TIMEOUT_MS, chatCompletion, fetchQuota } from "./synthetic.ts";
import { collectTriageEvidence, type TriageInput, type TriageEvidence } from "./triage-evidence.ts";
import { parseTriageReport, TRIAGE_INSTRUCTIONS } from "./triage-report.ts";

function requireApiKey(env: NodeJS.ProcessEnv): string {
  const { apiKey } = resolveApiKey(env);
  if (!apiKey) {
    throw new Error("Synthetic API key is not configured. Open the Synthetic MCP surface in Ponpoko to save your API key (or set SYNTHETIC_API_KEY).");
  }
  return apiKey;
}

function requestedOutputTokens(requested: number | undefined, fallback: number, ceiling: number): number {
  if (requested === undefined) return Math.min(fallback, ceiling);
  if (!Number.isInteger(requested) || requested < 1) throw new Error("max_tokens must be a positive integer.");
  return Math.min(requested, ceiling);
}

export async function toolQuota(db: Database, env: NodeJS.ProcessEnv = process.env) {
  const apiKey = requireApiKey(env);
  const quota = await fetchQuota(apiKey, env);
  setCache(db, "quota", quota);
  return quota;
}

export async function toolTriage(
  db: Database,
  input: TriageInput & { model?: string; reasoning_effort?: ReasoningEffort },
  env: NodeJS.ProcessEnv = process.env,
) {
  if (input.focus !== undefined && (typeof input.focus !== "string" || input.focus.length > 2_000)) {
    throw new Error("focus must be text of at most 2000 characters.");
  }
  if (input.repo_path !== undefined && typeof input.repo_path !== "string") throw new Error("repo_path must be text.");
  if (input.log_text !== undefined && typeof input.log_text !== "string") throw new Error("log_text must be text.");
  const evidence = await collectTriageEvidence(input);
  const sources = evidence.map(({ source }) => source);
  const available = evidence.filter((item) => item.content.trim());
  if (!available.length) {
    return { status: "no_evidence", summary: "None of the requested sources contained readable evidence.", findings: [], sources, usage: { input_tokens: 0, output_tokens: 0 } };
  }

  const apiKey = requireApiKey(env);
  const settings = getSettings(db);
  const model = input.model?.trim() || settings.model;
  const preview = `Triage of ${sources.length} source(s)`;
  try {
    const res = await chatCompletion(apiKey, {
      model,
      messages: [
        { role: "system", content: TRIAGE_INSTRUCTIONS },
        { role: "user", content: JSON.stringify({ focus: input.focus, sources: available.map(({ source, content }: TriageEvidence) => ({ ...source, content })) }) },
      ],
      temperature: 0.1,
      max_tokens: settings.max_output_tokens,
      reasoning_effort: input.reasoning_effort ?? settings.reasoning_effort,
      blockFastMode: settings.block_fast_mode,
      timeoutMs: MODEL_CALL_TIMEOUT_MS,
    }, env);
    const report = parseTriageReport(res.finish_reason === "length" ? "" : res.content, available);
    const partial = report.issue || sources.some(({ status }) => status === "truncated" || status === "skipped");
    recordInvocation(db, {
      tool: "synthetic_triage", model: res.model, status: report.issue ? "error" : "ok",
      latency_ms: res.latency_ms, input_tokens: res.input_tokens, output_tokens: res.output_tokens,
      request_preview: preview, response_preview: report.summary, error_message: report.issue ?? null,
    });
    return {
      status: partial ? "partial" : "complete", summary: report.summary, findings: report.findings, sources,
      ...(report.issue ? { issue: report.issue } : {}), model: res.model,
      usage: { input_tokens: res.input_tokens, output_tokens: res.output_tokens }, latency_ms: res.latency_ms,
    };
  } catch (err) {
    recordInvocation(db, {
      tool: "synthetic_triage", model, status: "error", latency_ms: 0, input_tokens: 0, output_tokens: 0,
      request_preview: preview, response_preview: "", error_message: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

export async function toolAsk(
  db: Database,
  args: { prompt: string; system?: string; temperature?: number; max_tokens?: number; model?: string; reasoning_effort?: ReasoningEffort },
  env: NodeJS.ProcessEnv = process.env,
) {
  const apiKey = requireApiKey(env);
  const settings = getSettings(db);
  const model = args.model?.trim() || settings.model;
  const { max_output_tokens } = settings;
  const maxTokens = requestedOutputTokens(args.max_tokens, max_output_tokens, max_output_tokens);
  const messages = [
    ...(args.system ? [{ role: "system" as const, content: args.system }] : []),
    { role: "user" as const, content: args.prompt },
  ];

  try {
    const res = await chatCompletion(
      apiKey,
      {
        model,
        messages,
        temperature: args.temperature,
        max_tokens: maxTokens,
        reasoning_effort: args.reasoning_effort ?? settings.reasoning_effort,
        blockFastMode: settings.block_fast_mode,
        timeoutMs: MODEL_CALL_TIMEOUT_MS,
      },
      env,
    );
    recordInvocation(db, {
      tool: "synthetic_ask",
      model: res.model,
      status: "ok",
      latency_ms: res.latency_ms,
      input_tokens: res.input_tokens,
      output_tokens: res.output_tokens,
      request_preview: args.prompt,
      response_preview: res.content,
      error_message: null,
    });
    return {
      model: res.model,
      content: res.content,
      usage: {
        input_tokens: res.input_tokens,
        output_tokens: res.output_tokens,
        reasoning_tokens: res.reasoning_tokens,
      },
      first_token_ms: res.first_token_ms,
      latency_ms: res.latency_ms,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    recordInvocation(db, {
      tool: "synthetic_ask",
      model,
      status: "error",
      latency_ms: 0,
      input_tokens: 0,
      output_tokens: 0,
      request_preview: args.prompt,
      response_preview: "",
      error_message: message,
    });
    throw err;
  }
}

export async function toolSummarize(
  db: Database,
  args: { file_path?: string; file_paths?: string[]; text?: string; focus?: string; max_chars?: number; max_tokens?: number; model?: string },
  env: NodeJS.ProcessEnv = process.env,
) {
  const apiKey = requireApiKey(env);
  const settings = getSettings(db);
  const model = args.model?.trim() || settings.model;
  const maxTokens = requestedOutputTokens(args.max_tokens, 4096, settings.max_output_tokens);

  const cap = args.max_chars ?? 48_000;
  const requestedPaths = [
    ...(args.file_path ? [args.file_path] : []),
    ...(Array.isArray(args.file_paths) ? args.file_paths : []),
  ]
    .map((p) => p.trim())
    .filter(Boolean)
    .slice(0, 10);

  let content = "";
  let sourceLabel = "inline text";
  const filesRead: string[] = [];
  let truncated = false;

  if (requestedPaths.length > 0) {
    const chunks: string[] = [];
    let total = 0;
    for (const rawPath of requestedPaths) {
      const abs = resolve(rawPath);
      const buf = readFileSync(abs);
      if (buf.includes(0)) continue;
      const text = buf.toString("utf8");
      const remaining = cap - total;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const slice = text.length > remaining ? text.slice(0, remaining) : text;
      if (text.length > remaining) truncated = true;
      total += slice.length;
      filesRead.push(abs);
      chunks.push(requestedPaths.length > 1 ? `### ${abs}\n${slice}` : slice);
    }
    content = chunks.join("\n\n");
    if (truncated) {
      content += `\n\n...[truncated at ${cap} chars]`;
    }
    sourceLabel = filesRead.length === 1 ? filesRead[0] : `${filesRead.length} files`;
  } else if (args.text) {
    if (args.text.length > cap) {
      content = `${args.text.slice(0, cap)}\n\n...[truncated from ${args.text.length} chars]`;
      truncated = true;
    } else {
      content = args.text;
    }
  }

  if (!content.trim()) {
    throw new Error("Provide file_path, file_paths, or non-empty text to summarize.");
  }

  const focusLine = args.focus ? `Focus specifically on: ${args.focus}\n` : "";
  const prompt = `${focusLine}Summarize the following content concisely with key facts, errors/warnings, and exact symbols/line references where visible.\n\nSource: ${sourceLabel}\n\`\`\`\n${content}\n\`\`\``;

  try {
    const res = await chatCompletion(
      apiKey,
      {
        model,
        messages: [
          {
            role: "system",
            content:
              "You produce terse, high-signal technical summaries so the caller saves context tokens. Do not invoke tools or run commands; summarize only the provided text.",
          },
          { role: "user", content: prompt },
        ],
        temperature: 0.1,
        max_tokens: maxTokens,
        reasoning_effort: settings.reasoning_effort,
        blockFastMode: settings.block_fast_mode,
        timeoutMs: MODEL_CALL_TIMEOUT_MS,
      },
      env,
    );

    recordInvocation(db, {
      tool: "synthetic_summarize",
      model: res.model,
      status: "ok",
      latency_ms: res.latency_ms,
      input_tokens: res.input_tokens,
      output_tokens: res.output_tokens,
      request_preview: `${sourceLabel} (${content.length} chars)`,
      response_preview: res.content,
      error_message: null,
    });

    return {
      source: sourceLabel,
      files_read: filesRead,
      total_chars: content.length,
      truncated,
      model: res.model,
      summary: res.content,
      usage: { input_tokens: res.input_tokens, output_tokens: res.output_tokens },
      latency_ms: res.latency_ms,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    recordInvocation(db, {
      tool: "synthetic_summarize",
      model,
      status: "error",
      latency_ms: 0,
      input_tokens: 0,
      output_tokens: 0,
      request_preview: `${sourceLabel} (${content.length} chars)`,
      response_preview: "",
      error_message: message,
    });
    throw err;
  }
}

export { budgetDiffForReview, chunkDiffForReview, toolReviewDiff } from "./review.ts";

export function toolMemory(
  db: Database,
  args: {
    action: "record_l2" | "search_l2" | "list_l1" | "list_l2" | "list_l3" | "promote_l3" | "rollback_l3" | "toggle_l2" | "delete_l2" | "dismiss_l2" | "prune";
    scope?: string;
    signature?: string;
    root_cause?: string;
    resolution?: string;
    query?: string;
    files?: string[];
    content?: string;
    source_l2_ids?: number[];
    note?: string;
    version?: number;
    id?: number;
    enabled?: boolean;
  },
) {
  switch (args.action) {
    case "record_l2":
      return recordL2Memory(db, {
        id: args.id,
        scope: args.scope,
        signature: args.signature ?? "",
        root_cause: args.root_cause ?? "",
        resolution: args.resolution ?? "",
        enabled: args.enabled,
      });
    case "search_l2":
      return {
        results: retrieveRelevantL2(db, {
          scope: args.scope ?? "global",
          queryText: args.query ?? "",
          files: args.files,
        }),
        promotion_candidates: getPromotionCandidates(db, args.scope),
      };
    case "list_l1":
      return { sessions: listL1Sessions(db) };
    case "list_l2":
      return { entries: listL2Memories(db, args.scope), promotion_candidates: getPromotionCandidates(db, args.scope) };
    case "list_l3":
      return {
        active: getActiveL3Prompt(db, args.scope ?? "global"),
        versions: listL3Prompts(db, args.scope),
        max_tokens: getSettings(db).l3_max_tokens,
      };
    case "promote_l3":
      return {
        promoted: promoteToL3(db, {
          scope: args.scope,
          content: args.content ?? "",
          source_l2_ids: args.source_l2_ids,
          note: args.note,
        }),
      };
    case "rollback_l3":
      if (!args.version) throw new Error("version is required for rollback_l3");
      return { active: activateL3Version(db, args.version) };
    case "toggle_l2":
      if (!args.id) throw new Error("id is required for toggle_l2");
      toggleL2Memory(db, args.id, args.enabled ?? true);
      return { ok: true };
    case "delete_l2":
      if (!args.id) throw new Error("id is required for delete_l2");
      deleteL2Memory(db, args.id);
      return { ok: true };
    case "dismiss_l2": {
      const ids = [
        ...(typeof args.id === "number" ? [args.id] : []),
        ...(Array.isArray(args.source_l2_ids) ? args.source_l2_ids : []),
      ];
      if (!ids.length) throw new Error("id or source_l2_ids is required for dismiss_l2");
      return { dismissed: dismissL2Memories(db, ids) };
    }
    case "prune":
      return { pruned: pruneMemory(db) };
    default:
      throw new Error(`Unknown memory action: ${String(args.action)}`);
  }
}
