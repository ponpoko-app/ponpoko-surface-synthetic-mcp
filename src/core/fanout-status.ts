import type { Database } from "bun:sqlite";
import { createWorkerProgress, summarizeWorkerProgress } from "./agent-progress.ts";
import { FANOUT_LEASE_MS } from "./db.ts";
import type { FanoutJob } from "./fanout-contract.ts";
import type { Batch, JobRecord, Receipt } from "./fanout-types.ts";
import { getL1Session, getPromotionCandidates, getWorktreeIncludeSuggestions } from "./memory.ts";
import { SURFACE_VERSION } from "./version.ts";

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
}

export function getFanoutStatus(db: Database, id: unknown, brief = false) {
  if (!identifier(id)) throw new Error("Provide a valid batch_id.");
  const batch = db.query<Batch, [string]>("SELECT * FROM fanout_batches WHERE id = ?").get(id);
  if (!batch) throw new Error(`Batch '${id}' was not found.`);
  const records = db.query<JobRecord, [string]>("SELECT * FROM fanout_jobs WHERE batch_id = ? ORDER BY rowid").all(id);
  const definitions = (JSON.parse(batch.request_json).jobs ?? []) as FanoutJob[];
  const alive = Date.now() - batch.heartbeat_ms < FANOUT_LEASE_MS;
  const owners = new Map<string, string[]>();
  const jobs = records.map((record) => {
    const result = record.result_json ? JSON.parse(record.result_json) as Receipt : null;
    const session = getL1Session(db, record.session_id);
    const kind = result?.kind ?? definitions.find((job) => job.id === record.job_id)?.kind;
    const status = result?.status ?? (alive ? "running" : "interrupted");
    const closed = session?.status === "closed";
    const liveTrace = session ? JSON.parse(session.turn_trace || "[]") as string[] : [];
    const liveChangedFiles = session?.changed_files_json ? JSON.parse(session.changed_files_json) as string[] : [];
    const liveLinkedPaths = session?.linked_paths_json ? JSON.parse(session.linked_paths_json) as string[] : [];
    const effectiveChangedFiles = result?.changed_files ?? liveChangedFiles;
    for (const path of effectiveChangedFiles) {
      const members = owners.get(path) ?? [];
      members.push(record.job_id);
      owners.set(path, members);
    }
    const effectiveLinkedPaths = result?.linked_paths ?? liveLinkedPaths;
    const effectiveTrace = result?.turn_trace ?? liveTrace;
    const lastTurnSummary = effectiveTrace.length ? effectiveTrace[effectiveTrace.length - 1] : undefined;
    const definition = definitions.find((job) => job.id === record.job_id);
    const declaredScripts = definition?.kind === "agent" ? Object.keys(definition.scripts ?? {}) : [];
    const turnsUsed = result?.turns_used ?? session?.turns_used ?? 0;
    const progress = createWorkerProgress(session?.progress_json);
    const progressView = summarizeWorkerProgress(progress, turnsUsed, declaredScripts);
    const fallbackChecks = result?.checks ?? [];
    const fallbackCheck = !progressView.last_check && fallbackChecks.length ? fallbackChecks[fallbackChecks.length - 1] : undefined;
    const effectiveReasoningEffort = result?.reasoning_effort ?? progress.reasoning_effort;
    if (brief) {
      return {
        id: record.job_id,
        session_id: record.session_id,
        kind,
        status,
        ...(result?.model ? { model: result.model } : {}),
        ...(effectiveReasoningEffort ? { reasoning_effort: effectiveReasoningEffort } : {}),
        turns_used: turnsUsed,
        ...progressView,
        ...(fallbackCheck ? { last_check: fallbackCheck } : {}),
        changed_files: effectiveChangedFiles,
        changed_files_count: effectiveChangedFiles.length,
        ...(effectiveLinkedPaths.length ? { linked_paths: effectiveLinkedPaths } : {}),
        ...(lastTurnSummary ? { last_turn_summary: lastTurnSummary } : {}),
        ...(status === "running" && session?.current_activity ? { current_activity: session.current_activity } : {}),
        ...(status === "running" && session?.activity_started_at ? { activity_started_at: session.activity_started_at } : {}),
        ...(status === "running" && session?.updated_at ? { updated_at: session.updated_at } : {}),
        ...(result?.blocker ? { blocker: result.blocker } : {}),
        ...(result?.timeout_stage ? { timeout_stage: result.timeout_stage } : {}),
        ...(result?.patch_path ? { patch_path: result.patch_path } : {}),
        ...(result?.diff_stat ? { diff_stat: result.diff_stat } : {}),
        ...(result?.outside_owned_paths?.length ? { outside_owned_paths: result.outside_owned_paths } : {}),
        closed,
      };
    }
    return {
      id: record.job_id, session_id: record.session_id,
      kind,
      ...(result ?? {
        status,
        worktree: session?.workdir ?? null,
        turns_used: session?.turns_used ?? 0,
        changed_files: liveChangedFiles,
        changed_files_count: liveChangedFiles.length,
        ...(liveLinkedPaths.length ? { linked_paths: liveLinkedPaths } : {}),
        ...(lastTurnSummary ? { last_turn_summary: lastTurnSummary } : {}),
        ...(session?.current_activity ? { current_activity: session.current_activity } : {}),
        ...(session?.activity_started_at ? { activity_started_at: session.activity_started_at } : {}),
        ...(session?.updated_at ? { updated_at: session.updated_at } : {}),
      }),
      ...progressView,
      ...(fallbackCheck ? { last_check: fallbackCheck } : {}),
      ...(result ? {} : { turn_trace: liveTrace }),
      closed,
    };
  });
  const worktreeSuggestions = getWorktreeIncludeSuggestions(db, batch.repo_path);
  const promotionCandidates = getPromotionCandidates(db, batch.repo_path);
  return {
    batch_id: id, repo_path: batch.repo_path, base_commit: batch.base_commit,
    server_version: SURFACE_VERSION,
    status: jobs.some((job) => job.status === "running") ? "running" : jobs.some((job) => job.status === "interrupted") ? "interrupted" : "finished",
    overlaps: [...owners].filter(([, members]) => members.length > 1).map(([path, members]) => ({ path, jobs: members })),
    ...(worktreeSuggestions.length ? { worktreeinclude_suggestions: worktreeSuggestions } : {}),
    ...(promotionCandidates.length
      ? {
          promotion_candidates: promotionCandidates.slice(0, 5).map((entry) => ({
            id: entry.id,
            scope: entry.scope,
            signature: entry.signature,
            occurrences: entry.occurrences,
          })),
        }
      : {}),
    jobs,
  };
}

function compactProgress(job: Record<string, unknown>): Record<string, unknown> {
  const fields = [
    "last_edit_turn",
    "turns_since_edit",
    "last_check_turn",
    "turns_since_check",
    "unverified_edit_turns",
    "stale_scripts",
    "net_lines_delta",
    "largest_growth_file",
    "reasoning_effort",
    "first_green_turn",
    "turns_since_green",
    "turns_since_first_green",
    "post_green_edits",
    "checks_passed_at_rev",
    "checks_green",
    "last_check",
    "stall_reason",
  ];
  return Object.fromEntries(fields.filter((field) => field in job).map((field) => [field, job[field]]));
}

function jobSignature(state: ReturnType<typeof getFanoutStatus>): string {
  return state.jobs.map((job) => `${job.session_id}:${job.status}`).join(",");
}

export async function getFanoutStatusWhenChanged(
  db: Database,
  id: unknown,
  waitSeconds: number,
  brief = false,
  waitFor: "any_change" | "batch_done" = "any_change",
) {
  const started = getFanoutStatus(db, id, brief);
  const waitMs = Math.max(0, Math.min(600, Math.round(Number(waitSeconds) || 0))) * 1_000;
  if (!waitMs || started.status !== "running") return { ...started, waited_ms: 0, state_changed: false };
  const initial = jobSignature(started);
  const startedAt = Date.now();
  const deadline = startedAt + waitMs;
  let current = started;
  while (Date.now() < deadline) {
    await Bun.sleep(200);
    current = getFanoutStatus(db, id, brief);
    if (current.status !== "running") break;
    if (waitFor === "any_change" && jobSignature(current) !== initial) break;
  }
  const stateChanged = jobSignature(current) !== initial;
  const waitedMs = Math.min(waitMs, Date.now() - startedAt);
  if (brief && !stateChanged) {
    const compactJobs = current.jobs.map((job) => {
      const record = job as Record<string, unknown>;
      return {
        id: job.id,
        status: job.status,
        turns_used: record.turns_used ?? 0,
        changed_files_count: record.changed_files_count ?? 0,
        ...(record.current_activity ? { current_activity: record.current_activity } : {}),
        ...(record.last_turn_summary ? { last_turn_summary: record.last_turn_summary } : {}),
        ...compactProgress(record),
      };
    });
    return {
      batch_id: current.batch_id,
      server_version: SURFACE_VERSION,
      status: current.status,
      waited_ms: waitedMs,
      state_changed: false,
      ...(current.overlaps.length ? { overlaps: current.overlaps } : {}),
      jobs: compactJobs,
    };
  }
  return { ...current, waited_ms: waitedMs, state_changed: stateChanged };
}

