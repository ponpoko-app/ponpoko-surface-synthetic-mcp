import type { Database } from "bun:sqlite";
import type { FanoutJob } from "./fanout-contract.ts";
import { extendOwnedPaths } from "./ownership.ts";

interface OwnershipRow {
  job_id: string;
  request_json: string;
}

export function ownedPathsForSession(db: Database, sessionId: string, fallback?: string[]): string[] | undefined {
  const row = db.query<OwnershipRow, [string]>(
    "SELECT j.job_id, b.request_json FROM fanout_jobs j JOIN fanout_batches b ON b.id = j.batch_id WHERE j.session_id = ?",
  ).get(sessionId);
  if (!row) return fallback;
  const jobs = (JSON.parse(row.request_json).jobs ?? []) as FanoutJob[];
  const job = jobs.find((item) => item.id === row.job_id);
  return job?.kind === "agent" ? job.owned_paths ?? fallback : fallback;
}

export function grantOwnedPaths(db: Database, batchId: string, jobId: string, additions: string[]): void {
  if (!additions.length) return;
  const row = db.query<OwnershipRow, [string, string]>(
    "SELECT j.job_id, b.request_json FROM fanout_jobs j JOIN fanout_batches b ON b.id = j.batch_id WHERE b.id = ? AND j.job_id = ?",
  ).get(batchId, jobId);
  if (!row) throw new Error(`Job '${jobId}' was not found in batch '${batchId}'.`);
  const request = JSON.parse(row.request_json) as { jobs?: FanoutJob[] };
  const jobs = request.jobs ?? [];
  const job = jobs.find((item) => item.id === jobId);
  if (!job || job.kind !== "agent") throw new Error("Only agent jobs can expand owned_paths.");
  job.owned_paths = extendOwnedPaths(job.owned_paths, additions);
  db.query("UPDATE fanout_batches SET request_json = ? WHERE id = ?").run(JSON.stringify({ ...request, jobs }), batchId);
}
