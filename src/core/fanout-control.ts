import type { Database } from "bun:sqlite";
import { isActiveFanoutSession, queueWorkerControl } from "./db.ts";
import { closeFanoutJob, getFanoutStatus, resumeAgentJob, startFanout } from "./fanout.ts";
import { parseFanoutPayload, type FanoutControl } from "./fanout-contract.ts";
import { getL3PromotionReady, pruneMemory } from "./memory.ts";
import { abortSession } from "./session-signals.ts";
import { grantOwnedPaths } from "./ownership-store.ts";

type Track = (promise: Promise<void>) => void;

function jobView(db: Database, batchId: string, jobId: string) {
  const state = getFanoutStatus(db, batchId, true);
  const job = state.jobs.find((item) => item.id === jobId);
  if (!job) throw new Error(`Job '${jobId}' was not found in batch '${batchId}'.`);
  return { state, job };
}

function compactSteerSummary(db: Database, batchId: string, jobId: string, resumed: boolean, reasoningEffort?: FanoutControl["reasoning_effort"]) {
  const after = getFanoutStatus(db, batchId, true);
  return {
    batch_id: batchId,
    status: after.status,
    steered_job_id: jobId,
    ...(resumed ? { resumed: true } : {}),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    jobs: after.jobs.map((item) => ({
      id: item.id,
      status: item.status,
      turns_used: item.turns_used,
      closed: item.closed,
    })),
  };
}

async function steer(db: Database, input: FanoutControl, track: Track, env: NodeJS.ProcessEnv) {
  if (!input.job_id) throw new Error("job_id is required for steer.");
  const { job } = jobView(db, input.batch_id, input.job_id);
  if (job.kind !== "agent") throw new Error("Only agent jobs can be steered.");
  if (input.allow_paths?.length) grantOwnedPaths(db, input.batch_id, input.job_id, input.allow_paths);
  if (job.status === "running") {
    queueWorkerControl(db, job.session_id, "steer", input.feedback ?? "", input.reasoning_effort);
    return compactSteerSummary(db, input.batch_id, input.job_id, false, input.reasoning_effort);
  }
  if (job.status === "needs_guidance" || job.status === "failed" || job.status === "interrupted" || job.status === "needs_review") {
    await resumeAgentJob(db, input.batch_id, input.job_id, input.feedback ?? "", track, env, input.extra_turns ?? 0, input.reasoning_effort);
    return compactSteerSummary(db, input.batch_id, input.job_id, true, input.reasoning_effort);
  }
  throw new Error(`A ${job.status} job cannot be steered; start a new job instead.`);
}

async function cancel(db: Database, input: FanoutControl) {
  const state = getFanoutStatus(db, input.batch_id);
  const candidates = state.jobs.filter((job) => (!input.job_id || job.id === input.job_id) && job.status === "running");
  if (input.job_id && !state.jobs.some((job) => job.id === input.job_id)) throw new Error(`Job '${input.job_id}' was not found.`);
  for (const job of candidates) {
    abortSession(job.session_id);
    try {
      queueWorkerControl(db, job.session_id, "cancel");
    } catch {}
  }
  if (candidates.length) {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && candidates.some((job) => isActiveFanoutSession(db, job.session_id))) {
      await Bun.sleep(25);
    }
  }
  return { ...getFanoutStatus(db, input.batch_id, true), cancel_requested_job_ids: candidates.map((job) => job.id) };
}

async function close(db: Database, input: FanoutControl) {
  const state = getFanoutStatus(db, input.batch_id);
  const jobs = state.jobs.filter((job) => !input.job_id || job.id === input.job_id);
  if (!jobs.length) throw new Error(`Job '${input.job_id}' was not found in batch '${input.batch_id}'.`);
  const closedJobs: string[] = [];
  const cleanedWorktrees: string[] = [];
  for (const job of jobs) {
    if (isActiveFanoutSession(db, job.session_id)) {
      const deadline = Date.now() + 2_500;
      while (Date.now() < deadline && isActiveFanoutSession(db, job.session_id)) {
        await Bun.sleep(50);
      }
    }
    const fresh = getFanoutStatus(db, input.batch_id, true).jobs.find((item) => item.id === job.id) ?? job;
    const resumable = fresh.status === "needs_guidance" || fresh.status === "failed" || fresh.status === "needs_review";
    const cleanup = input.cleanup_worktree ?? !resumable;
    closeFanoutJob(db, input.batch_id, job.id, cleanup);
    closedJobs.push(job.id);
    if (cleanup) cleanedWorktrees.push(job.id);
  }
  const after = getFanoutStatus(db, input.batch_id, true);
  try {
    pruneMemory(db);
  } catch {}
  const promotionReady = getL3PromotionReady(db, after.repo_path);
  return {
    batch_id: input.batch_id,
    status: after.status,
    closed_jobs: closedJobs,
    cleaned_worktrees: cleanedWorktrees,
    jobs: after.jobs.map((item) => ({ id: item.id, status: item.status, closed: item.closed })),
    ...(promotionReady ? { l3_promotion_ready: promotionReady } : {}),
  };
}

export async function executeFanoutAction(
  db: Database,
  input: Record<string, unknown>,
  track: Track,
  env: NodeJS.ProcessEnv = process.env,
) {
  const parsed = parseFanoutPayload(input);
  if (parsed.action === "start") return startFanout(db, input, track, env);
  if (parsed.action === "steer") return steer(db, parsed, track, env);
  if (parsed.action === "cancel") return cancel(db, parsed);
  return close(db, parsed);
}
