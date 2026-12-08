import { createInterface } from "node:readline";
import { isCompiledSurfaceBinary, watchSelfBinary } from "./core/binary-watch.ts";
import { openDb } from "./core/db.ts";
import { executeFanoutAction } from "./core/fanout-control.ts";
import { getFanoutStatus, getFanoutStatusWhenChanged, interruptRunningBatches } from "./core/fanout.ts";
import { sweepOrphans } from "./core/gc.ts";
import { pruneMemory } from "./core/memory.ts";
import { EXIT_GRACE_MS, createShutdown } from "./core/shutdown.ts";
import { PayloadValidationError, validateFanoutPayload } from "./core/fanout-contract.ts";
import { toolAsk, toolMemory, toolQuota, toolReviewDiff, toolSummarize, toolTriage } from "./core/tools.ts";
import { MAX_AGENT_TURNS } from "./core/synthetic.ts";
import { SURFACE_VERSION } from "./core/version.ts";

const SERVER_INFO = { name: "synthetic-mcp", version: SURFACE_VERSION };
const PROTOCOL_VERSION = "2024-11-05";

const STRING_LIST = { type: "array", items: { type: "string" } };
const JOB_ITEM_SCHEMA = {
  type: "object",
  required: ["id", "kind"],
  properties: {
    id: { type: "string", description: "Unique job identifier (1-64 letters, digits, underscores, or hyphens)." },
    kind: { type: "string", enum: ["agent", "script"], description: "Use 'agent' for coding work (requires task) or 'script' for a shell command (requires command)." },
    task: { type: "string", description: "Agent job: one scoped coding outcome (required when kind='agent')." },
    files: { ...STRING_LIST, maxItems: 12, description: "Agent job: optional repository-relative file hints." },
    prefetch_files: { ...STRING_LIST, maxItems: 15, description: "Agent job: repository-relative file paths preloaded with line numbers into the worker's T1 prompt without spending a read turn." },
    constraints: { ...STRING_LIST, maxItems: 8, description: "Agent job: optional explicit task constraints." },
    owned_paths: { ...STRING_LIST, maxItems: 12, description: "Agent job: repository-relative paths or globs (for example src/*.tsx or src/**). Worker file writes outside this set stop before mutation and need frontier steering with allow_paths." },
    acceptance_commands: { ...STRING_LIST, maxItems: 3, description: "Agent job: host-side checks that must all exit 0." },
    scripts: { type: "object", additionalProperties: { type: "string" }, description: "Agent job: named commands available to this agent through run_script." },
    setup_command: { type: "string", description: "Agent job: command run once in the fresh worktree before the first model turn, for example an install step. It does not consume a turn." },
    share_paths: { ...STRING_LIST, maxItems: 8, description: "Optional per-job override for batch share_paths (pass [] to opt out of batch/remembered share_paths for this job)." },
    model: { type: "string", description: "Agent job: optional model override for this agent job (defaults to the configured model; fast:* and infinite:* remain blocked)." },
    reasoning_effort: { type: "string", enum: ["none", "low", "medium", "high"], description: "Agent job: optional reasoning effort override. Omit on initial start to respect the user's configured global reasoning_effort; only override when retrying or steering a difficult task that hit needs_guidance/failed." },
    auto_resume: { type: "integer", minimum: 0, maximum: 5, default: 0, description: "Agent job: automatic in-loop guard recoveries before escalating to needs_guidance." },
    command: { type: "string", description: "Script job: command executed concurrently without a model call (required when kind='script')." },
    cwd: { type: "string", description: "Script job: optional repository-relative working directory." },
    timeout_ms: { type: "integer", minimum: 100, maximum: 3600000, description: "Script job: optional execution timeout in milliseconds; defaults to the configured agent_command_timeout_ms setting." },
    max_output_chars: { type: "integer", minimum: 1000, maximum: 12000, default: 4000, description: "Script job: bounded output character cap." },
  },
};

const TOOLS = [
  {
    name: "synthetic_quota",
    description: "Check the percentage of Synthetic weekly quota remaining and the next credit refill.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "synthetic_ask",
    description: "Ask a focused question or draft code with the configured Synthetic model.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        system: { type: "string" },
        temperature: { type: "number" },
        max_tokens: { type: "integer", minimum: 1 },
        model: { type: "string", description: "Optional model override for this call." },
        reasoning_effort: { type: "string", enum: ["none", "low", "medium", "high"], description: "Optional reasoning effort override. Omit to respect the configured global reasoning_effort unless overriding for a harder or faster call." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "synthetic_summarize",
    description: "Read large files or logs and return a compact technical summary instead of loading them into the main context.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        file_paths: { type: "array", maxItems: 10, items: { type: "string" } },
        text: { type: "string" },
        focus: { type: "string" },
        max_chars: { type: "integer" },
        max_tokens: { type: "integer" },
        model: { type: "string", description: "Optional model override for this call." },
      },
    },
  },
  {
    name: "synthetic_review_diff",
    description: "Run an independent bug, edge-case, and security review before finalizing a non-trivial diff.",
    inputSchema: {
      type: "object",
      properties: {
        repo_path: { type: "string" },
        git_range: { type: "string" },
        diff: { type: "string" },
        focus: { type: "string" },
        include_untracked: { type: "boolean" },
        files: { ...STRING_LIST, description: "Optional repository-relative file paths to limit the diff review." },
        max_chars: { type: "integer" },
        max_tokens: { type: "integer", minimum: 1 },
        model: { type: "string", description: "Optional reviewer model override for this call." },
        fallback_model: { type: "string", description: "Optional one-time fallback used only after a retryable model stall or timeout, within the same latency budget." },
        reasoning_effort: { type: "string", enum: ["none", "low", "medium", "high"], description: "Optional reasoning effort override for this review (use 'none' for fastest non-thinking review)." },
      },
    },
  },
  {
    name: "synthetic_triage",
    description: "Use proactively on test or build failures. Combine selected files, literal searches, diffs, and logs into one evidence-checked report with at most three findings.",
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        focus: { type: "string", maxLength: 2000 },
        repo_path: { type: "string" },
        file_paths: { type: "array", maxItems: 4, items: { type: "string" } },
        log_paths: { type: "array", maxItems: 4, items: { type: "string" }, description: "Supports fan-out log_path values." },
        log_text: { type: "string" },
        search_terms: { type: "array", maxItems: 4, items: { type: "string", maxLength: 120 } },
        model: { type: "string", description: "Optional model override for this call." },
        reasoning_effort: { type: "string", enum: ["none", "low", "medium", "high"], description: "Optional reasoning effort override. Omit to respect the configured global reasoning_effort unless overriding for a harder or faster call." },
      },
      anyOf: [{ required: ["repo_path"] }, { required: ["file_paths"] }, { required: ["log_paths"] }, { required: ["log_text"] }],
    },
  },
  {
    name: "synthetic_validate",
    description: "Validate a synthetic_fanout payload for start, steer, cancel, or close without running commands, creating worktrees, making model calls, or using quota.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["tool_name", "arguments"],
      properties: {
        tool_name: { type: "string", enum: ["synthetic_fanout"] },
        arguments: { type: "object" },
      },
    },
  },
  {
    name: "synthetic_fanout",
    description: "Execute one to six explicit agent or script jobs concurrently at one committed HEAD. Agent jobs edit isolated worktrees and call named scripts. Script jobs run deterministically without model calls. Supports start, steer, cancel, and close.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["start", "steer", "cancel", "close"] },
        batch_id: { type: "string", description: "Optional retry key for start; generated when omitted. Required for control actions." },
        job_id: { type: "string", description: "Required for steer; optional selection for cancel and close." },
        repo_path: { type: "string", description: "Absolute Git repository path for start." },
        max_turns: { type: "integer", minimum: 1, maximum: MAX_AGENT_TURNS, description: "Optional batch turn-budget override; defaults to the configured agent_default_max_turns setting." },
        setup_command: { type: "string", description: "Default setup command for every agent job in this batch; a job's own setup_command wins." },
        share_paths: { ...STRING_LIST, maxItems: 8, description: "Default git-ignored directories materialized from the repo into every worktree (such as target). Can be overridden per job; standard dependency dirs like node_modules are auto-linked." },
        base: { type: "string", enum: ["head", "working_tree"], default: "head", description: "head starts from the last commit; working_tree also copies the uncommitted files of the repo into the worktree without touching its git history." },
        dry_run: { type: "boolean", description: "Validate start input without any execution or persisted batch." },
        jobs: { type: "array", minItems: 1, maxItems: 6, items: JOB_ITEM_SCHEMA },
        feedback: { type: "string", maxLength: 4000, description: "Correction injected into the next agent model turn." },
        extra_turns: { type: "integer", minimum: 0, maximum: MAX_AGENT_TURNS, description: "Turns added to the stopped worker's budget when steer resumes it." },
        allow_paths: { ...STRING_LIST, maxItems: 12, description: "Explicit additional owned_paths or globs approved by frontier for this agent job." },
        reasoning_effort: {
          type: "string",
          enum: ["none", "low", "medium", "high"],
          description: "For steer: optional reasoning effort override for resumed or subsequent turns (omit on initial start to respect configured default; pass low/medium/high on steer when a job stopped with needs_guidance/failed and needs deeper reasoning).",
        },
        cleanup_worktree: { type: "boolean", default: true, description: "Remove worktrees explicitly; needs_review, needs_guidance, failed, and interrupted work is retained by default." },
      },
    },
  },
  {
    name: "synthetic_fanout_status",
    description: "Read every job in one batch: agent patches and checks, script exits and bounded output, log paths, ownership warnings, overlaps, and closed state.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["batch_id"],
      properties: {
        batch_id: { type: "string" },
        wait_seconds: { type: "integer", minimum: 0, maximum: 600, default: 0, description: "Wait until the wait_for condition is met or this many seconds pass (up to 600; 90-120 recommended to stay safely under 180s MCP client timeouts), then return the status." },
        wait_for: { type: "string", enum: ["any_change", "batch_done"], default: "any_change", description: "any_change returns as soon as any job changes state; batch_done waits until every job stops running." },
        brief: { type: "boolean", default: false, description: "When true, return compact per-job fields; if state_changed is false after waiting, returns only a 1-line heartbeat per job." },
      },
    },
  },
  {
    name: "synthetic_memory",
    description: "Curated L1 sessions, L2 fix bank, and L3 standing prompt memory.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["record_l2", "search_l2", "list_l1", "list_l2", "list_l3", "promote_l3", "rollback_l3", "toggle_l2", "delete_l2", "dismiss_l2", "prune"] },
        scope: { type: "string" }, signature: { type: "string" }, root_cause: { type: "string" }, resolution: { type: "string" }, query: { type: "string" },
        files: STRING_LIST, content: { type: "string" }, source_l2_ids: { type: "array", items: { type: "integer" } }, note: { type: "string" },
        version: { type: "integer" }, id: { type: "integer" }, enabled: { type: "boolean" },
      },
      required: ["action"],
    },
  },
];

const db = openDb();
try {
  pruneMemory(db);
} catch {

}
void sweepOrphans(db).catch((err) => {
  process.stderr.write(`Orphan sweep skipped: ${err instanceof Error ? err.message : String(err)}\n`);
});

function send(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleRequest(req: { id?: unknown; method?: string; params?: Record<string, unknown> }): Promise<void> {
  const id = req.id;
  const method = req.method ?? "";
  const params = req.params ?? {};
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO } });
      return;
    }
    if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    }
    if (method === "tools/call") {
      const name = String(params.name ?? "");
      const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
      let payload: unknown;
      if (name === "synthetic_quota") payload = { ...(await toolQuota(db)), server_version: SURFACE_VERSION };
      else if (name === "synthetic_ask") payload = await toolAsk(db, args as Parameters<typeof toolAsk>[1]);
      else if (name === "synthetic_summarize") payload = await toolSummarize(db, args as Parameters<typeof toolSummarize>[1]);
      else if (name === "synthetic_review_diff") payload = await toolReviewDiff(db, args as Parameters<typeof toolReviewDiff>[1]);
      else if (name === "synthetic_triage") payload = await toolTriage(db, args as Parameters<typeof toolTriage>[1]);
      else if (name === "synthetic_validate") {
        if (args.tool_name !== "synthetic_fanout") payload = { valid: false, code: "UNSUPPORTED_TOOL", issues: [{ path: "tool_name", expected: "synthetic_fanout", received: args.tool_name ?? null, fix: "Set tool_name to synthetic_fanout." }] };
        else payload = validateFanoutPayload(args.arguments);
      }
      else if (name === "synthetic_fanout") payload = await executeFanoutAction(db, args, track);
      else if (name === "synthetic_fanout_status") {
        const waitFor = args.wait_for === "batch_done" ? "batch_done" : "any_change";
        payload = await getFanoutStatusWhenChanged(db, args.batch_id, Number(args.wait_seconds ?? 0), args.brief === true, waitFor);
      }
      else if (name === "synthetic_memory") payload = toolMemory(db, args as Parameters<typeof toolMemory>[1]);
      else {
        send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } });
        return;
      }
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] } });
      return;
    }
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (method === "tools/call") {
      const payload = err instanceof PayloadValidationError ? err.payload() : message;
      send({
        jsonrpc: "2.0", id,
        result: {
          isError: true,
          ...(err instanceof PayloadValidationError ? { structuredContent: payload } : {}),
          content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2) }],
        },
      });
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32000, message } });
    }
  }
}

const pending = new Set<Promise<void>>();
let binaryWatcher: ReturnType<typeof watchSelfBinary> = null;
const shutdown = createShutdown({
  graceMs: EXIT_GRACE_MS,
  pending: () => pending.size,
  interrupt: () => {
    try {
      interruptRunningBatches(db, "The MCP client closed before this job finished; the worktree was kept and the job can be resumed with steer.");
    } catch (err) {
      process.stderr.write(`Could not mark interrupted batches: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  },
  finish: () => {
    binaryWatcher?.close();
    db.close();
    process.exit(0);
  },
});

if (isCompiledSurfaceBinary(process.execPath)) {
  binaryWatcher = watchSelfBinary({
    execPath: process.execPath,
    onReplaced: () => {
      process.stderr.write("synthetic-mcp binary was updated or removed on disk; shutting down cleanly.\n");
      shutdown.request();
    },
  });
}

process.on("SIGTERM", () => shutdown.request());
process.on("SIGINT", () => shutdown.request());

function track(promise: Promise<void>): void {
  const tracked = promise.finally(() => {
    pending.delete(tracked);
    shutdown.check();
  });
  pending.add(tracked);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const parsed = JSON.parse(trimmed) as { id?: unknown; method?: string; params?: Record<string, unknown> };
    track(handleRequest(parsed));
  } catch (err) {
    process.stderr.write(`Invalid JSON-RPC frame: ${err instanceof Error ? err.message : String(err)}\n`);
  }
});

rl.on("close", () => {
  shutdown.request();
});
