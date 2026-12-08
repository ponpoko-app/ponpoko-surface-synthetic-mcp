import type { Database } from "bun:sqlite";
import { closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAX_AGENT_TURNS, runAgentSession } from "./agent.ts";
import { closeWorktreeSession, createGitWorktree, gitWorktreeEnvironment, parseWorkingTree, runGit, safePath, sharePaths, type WorkingTreeSnapshot } from "./agent-tools.ts";
import { resolveApiKey } from "./credentials.ts";
import { getSettings, isActiveFanoutSession, type AppSettings } from "./db.ts";
import { parseFanoutPayload, type AgentJob, type FanoutJob, type ScriptJob } from "./fanout-contract.ts";
import {
  getL1Session,
  getL3PromotionReady,
  getRepoSharePaths,
  recordL2Memory,
  recordRepoSharePaths,
} from "./memory.ts";
import { getDataDir } from "./paths.ts";
import { outsideOwnedPaths } from "./ownership.ts";
import { ownedPathsForSession } from "./ownership-store.ts";
import { executeScript, type ScriptExecution } from "./scripts.ts";
import { clearSessionSignal, registerSessionSignal } from "./session-signals.ts";
import { assertModelAllowed } from "./synthetic.ts";

function git(cwd: string, args: string[], outputFd?: number, stdin?: string | Uint8Array) {
  return runGit(cwd, args, { outputFd, stdin, timeout: 12_000, env: gitWorktreeEnvironment() });
}

function isExcludedPath(rel: string, excluded: string[]): boolean {
  const normalized = rel.replace(/\\/g, "/").replace(/\/+$/, "");
  return excluded.some((raw) => {
    const prefix = raw.replace(/\\/g, "/").replace(/\/+$/, "");
    return Boolean(prefix) && (normalized === prefix || normalized.startsWith(`${prefix}/`));
  });
}

function parsePorcelainPaths(raw: string): string[] {
  const tokens = raw.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const target = entry.slice(3);
    if (target) paths.push(target);
    if (status.includes("R") || status.includes("C")) {
      const origin = tokens[i + 1];
      if (origin) paths.push(origin);
      i += 1;
    }
  }
  return [...new Set(paths)];
}

async function repoIdentity(path: string) {
  const root = await git(path, ["rev-parse", "--show-toplevel"]);
  if (root.exitCode !== 0) throw new Error("repo_path must point to a Git working tree.");
  const repo = root.stdout.trim();
  const head = await git(repo, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (head.exitCode !== 0) throw new Error("Fan-out requires an existing HEAD commit.");
  return { repo, commit: head.stdout.trim() };
}

async function capturePatch(worktree: string, batchId: string, jobId: string, env: NodeJS.ProcessEnv, excluded: string[] = []) {
  const status = await git(worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (status.exitCode !== 0) throw new Error(`Could not inspect the worker's worktree: ${status.stderr.slice(0, 300)}`);
  const candidates = parsePorcelainPaths(status.stdout).filter((rel) => !isExcludedPath(rel, excluded));
  if (candidates.length) {
    const staged = await git(
      worktree,
      ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
      undefined,
      `${candidates.join("\0")}\0`,
    );
    if (staged.exitCode !== 0) throw new Error(`Could not stage the worker's patch: ${staged.stderr.slice(0, 300)}`);
  }
  const paths = await git(worktree, ["diff", "--cached", "--no-ext-diff", "--name-only", "-z", "HEAD"]);
  if (paths.exitCode !== 0) throw new Error("Could not list the files changed by the worker.");
  const changed_files = paths.stdout.split("\0").filter(Boolean);
  if (!changed_files.length) return { changed_files, diff_stat: "" };
  const folder = join(getDataDir(env), "fanout", batchId);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const patch_path = join(folder, `${jobId}.patch`);
  const tempPath = `${patch_path}.${process.pid}.tmp`;
  const fd = openSync(tempPath, "wx", 0o600);
  try {
    const patch = await git(worktree, ["diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv", "--binary", "HEAD"], fd);
    if (patch.exitCode !== 0) throw new Error("Could not export the staged patch.");
  } finally {
    closeSync(fd);
  }
  if (!statSync(tempPath).size) throw new Error("Git returned an empty patch for a changed worktree.");
  renameSync(tempPath, patch_path);
  const checkResult = await git(worktree, ["diff", "--cached", "--no-ext-diff", "--check", "HEAD"]);
  const check = checkResult.exitCode === 0
    ? "git_diff_check_passed" as const : "git_diff_check_failed" as const;
  const check_output = checkResult.exitCode === 0
    ? undefined
    : (checkResult.stdout || checkResult.stderr).trim().replace(/\s+/g, " ").slice(0, 300) || undefined;
  const stat = await git(worktree, ["diff", "--cached", "--no-ext-diff", "--stat=80", "HEAD"]);
  return { changed_files, patch_path, diff_stat: stat.stdout.trim().slice(0, 2_000), check, check_output };
}

async function snapshotWorkingTree(repo: string, batchId: string, env: NodeJS.ProcessEnv): Promise<WorkingTreeSnapshot> {
  const status = await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (status.exitCode !== 0) throw new Error(`Could not read the working tree: ${status.stderr.slice(0, 300)}`);
  const { tracked, untracked } = parseWorkingTree(status.stdout.split("\0").filter(Boolean));
  const stash = await git(repo, ["stash", "create"]);
  const sha = stash.stdout.trim();
  let patchPath: string | null = null;
  if (sha) {
    const folder = join(getDataDir(env), "fanout", batchId);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const target = join(folder, "working-tree.patch");
    const fd = openSync(target, "w", 0o600);
    try {
      const diff = await git(repo, ["diff", "--binary", "--no-color", "HEAD", sha], fd);
      if (diff.exitCode !== 0) throw new Error(`Could not snapshot the working tree: ${diff.stderr.slice(0, 300)}`);
    } finally {
      closeSync(fd);
    }
    if (statSync(target).size) patchPath = target;
    else rmSync(target, { force: true });
  }
  return { patchPath, untracked, changed_files: [...tracked, ...untracked] };
}

function resolveJobSharePaths(batchSharePaths: string[] | undefined, jobSharePaths: string[] | undefined): string[] | undefined {
  if (jobSharePaths !== undefined) return jobSharePaths.length ? jobSharePaths : undefined;
  return batchSharePaths;
}

async function finishAgentJob(
  db: Database,
  batch: Batch,
  job: AgentJob,
  session: string,
  apiKey: string,
  settings: AppSettings,
  maxTurns: number,
  env: NodeJS.ProcessEnv,
  feedback?: string,
  priorBlocker?: string,
  overrideEffort?: AgentJob["reasoning_effort"],
) {
  let receipt: Receipt;
  const jobSharePaths = resolveJobSharePaths(batch.share_paths, job.share_paths);
  const effectiveSettings: AppSettings = job.model ? { ...settings, model: job.model } : settings;
  const effectiveEffort = overrideEffort ?? job.reasoning_effort ?? settings.reasoning_effort;
  try {
    const constraints = job.constraints?.length ? `\n\n## Constraints\n${job.constraints.map((item) => `- ${item}`).join("\n")}` : "";
    const ownership = job.owned_paths?.length ? `\n\n## Owned Paths\n${job.owned_paths.map((item) => `- ${item}`).join("\n")}` : "";
    const result = await runAgentSession(db, apiKey, {
      action: "start", task: feedback ? feedback : `${job.task}${constraints}${ownership}`, files: job.files, workdir: batch.repo_path,
      use_worktree: true, max_turns: maxTurns,
      ...(feedback ? { resume_session_id: session } : {}),
    }, env, {
      id: session, baseCommit: batch.base_commit, settings: effectiveSettings,
      acceptanceCommands: job.acceptance_commands, requireVerification: true,
      scripts: job.scripts, reasoningEffort: effectiveEffort, explicitReasoningEffort: Boolean(overrideEffort),
      setupCommand: job.setup_command ?? batch.setup_command,
      sharePaths: jobSharePaths,
      prefetchFiles: job.prefetch_files,
      autoResume: job.auto_resume,
      ownedPaths: job.owned_paths,
      ...(batch.base === "working_tree" && batch.snapshot ? { seed: batch.snapshot } : {}),
    });
    const hasWorkdir = Boolean(result.workdir && existsSync(result.workdir));
    const captured = hasWorkdir
      ? await capturePatch(result.workdir, batch.id, job.id, env, sharePaths(jobSharePaths, batch.repo_path))
      : { changed_files: [] as string[], diff_stat: "", check_output: undefined as string | undefined };
    const { check_output: checkOutput, ...patch } = captured;
    const effectiveOwnedPaths = ownedPathsForSession(db, session, job.owned_paths);
    const outside = outsideOwnedPaths(patch.changed_files, effectiveOwnedPaths);
    let status: Receipt["status"] = "failed";
    if (result.status === "cancelled") status = "cancelled";
    else if (result.status === "needs_guidance") status = "needs_guidance";
    else if (result.status === "needs_review") status = "needs_review";
    else if (result.status === "completed" && !patch.patch_path) status = "no_changes";
    else if (result.status === "completed") {
      status = outside.length || patch.check === "git_diff_check_failed" ? "needs_review" : "patch_ready";
    }
    if (priorBlocker && feedback && (status === "patch_ready" || status === "completed")) {
      try {
        recordL2Memory(db, {
          scope: batch.repo_path,
          signature: priorBlocker.replace(/\s+/g, " ").trim().slice(0, 140),
          root_cause: priorBlocker.trim().slice(0, 400),
          resolution: feedback.trim().slice(0, 400),
        });
      } catch {}
    }
    const uncertainties = [...result.uncertainties];
    if (outside.length) uncertainties.push(`Changes outside owned_paths (produced outside direct worker edits): ${outside.join(", ")}`);
    if (patch.check === "git_diff_check_failed") {
      uncertainties.push(`git diff --check flagged patch whitespace/markers${checkOutput ? `: ${checkOutput}` : "."}`);
    }
    const blockerText = status === "needs_guidance" ? (result.question_for_master ?? result.summary).slice(0, 800) : undefined;
    const timeoutStageMatch = blockerText?.match(/stage:\s*([a-z_]+)/i);
    receipt = {
      kind: "agent", ...patch, status, model: effectiveSettings.model, reasoning_effort: result.reasoning_effort ?? effectiveEffort, worktree: hasWorkdir ? result.workdir : null, summary: result.summary.slice(0, 800), turns_used: result.turns_used,
      checks: result.checks, turn_trace: result.turn_trace,
      ...(result.linked_paths?.length ? { linked_paths: result.linked_paths } : {}),
      uncertainties, needs_review: result.needs_review || outside.length > 0 || patch.check === "git_diff_check_failed",
      ...(outside.length ? { outside_owned_paths: outside } : {}),
      ...(blockerText ? { blocker: blockerText, resumable: true } : {}),
      ...(timeoutStageMatch ? { timeout_stage: timeoutStageMatch[1] } : {}),
      ...(batch.base === "working_tree" ? { base: "working_tree" as const, preexisting_changed_files: batch.snapshot?.changed_files ?? [] } : {}),
    };
  } catch (err) {
    const existing = getL1Session(db, session);
    receipt = {
      kind: "agent", status: "failed", model: effectiveSettings.model, reasoning_effort: effectiveEffort, worktree: existing?.workdir ?? null, summary: String(err).slice(0, 800), turns_used: existing?.turns_used,
      checks: [], uncertainties: [String(err).slice(0, 800)], needs_review: true,
    };
  }
  db.query("UPDATE fanout_jobs SET result_json = ? WHERE session_id = ?").run(JSON.stringify(receipt), session);
}

async function finishScriptJob(db: Database, batch: Batch, job: ScriptJob, session: string, settings: AppSettings, env: NodeJS.ProcessEnv) {
  let receipt: Receipt;
  let worktree: string | null = null;
  let linkedPaths: string[] = [];
  let execution: ScriptExecution | undefined;
  const jobSharePaths = resolveJobSharePaths(batch.share_paths, job.share_paths);
  const controller = registerSessionSignal(session);
  const startedAt = new Date().toISOString();
  db.query(`INSERT INTO l1_sessions (id, repo_path, workdir, worktree_branch, use_worktree, task, verify_command, status, turns_used, max_turns, messages_json, last_diff, last_verify_output, last_error, linked_paths_json, current_activity, activity_started_at, created_at, updated_at)
    VALUES (?, ?, '', NULL, 1, ?, NULL, 'running', 0, 1, '[]', '', '', NULL, '[]', 'setting_up_worktree', ?, ?, ?)`)
    .run(session, batch.repo_path, `Run script: ${job.command}`, startedAt, startedAt, startedAt);
  const setActivity = (label: string) => {
    const ts = new Date().toISOString();
    db.query("UPDATE l1_sessions SET current_activity = ?, activity_started_at = ?, updated_at = ? WHERE id = ?")
      .run(label.slice(0, 160), label ? ts : null, ts, session);
  };
  try {
    const created = await createGitWorktree(batch.repo_path, session, batch.base_commit, jobSharePaths, {
      seed: batch.base === "working_tree" ? batch.snapshot : undefined,
      signal: controller.signal,
      onActivity: setActivity,
    });
    worktree = created.workdir;
    linkedPaths = created.linkedPaths;
    const now = new Date().toISOString();
    const activity = `running_script: ${job.command.slice(0, 80)}`;
    db.query("UPDATE l1_sessions SET workdir = ?, worktree_branch = ?, linked_paths_json = ?, current_activity = ?, activity_started_at = ?, updated_at = ? WHERE id = ?")
      .run(worktree, created.branch, JSON.stringify(linkedPaths), activity, now, now, session);
    const logPath = join(getDataDir(env), "fanout", batch.id, `${job.id}.log`);
    execution = await executeScript({
      cwd: safePath(worktree, job.cwd ?? ".", true),
      command: job.command,
      timeoutMs: job.timeout_ms ?? settings.agent_command_timeout_ms,
      maxOutputChars: job.max_output_chars ?? 4_000,
      logPath,
      signal: controller.signal,
    });
    const { check_output: _scriptCheckOut, ...patch } = await capturePatch(worktree, batch.id, job.id, env, sharePaths(jobSharePaths, batch.repo_path));
    const wasCancelled = controller.signal.aborted;
    const finalStatus = wasCancelled ? "cancelled" : execution.exit_code === 0 && !execution.timed_out ? "completed" : "failed";
    db.query("UPDATE l1_sessions SET status = ?, turns_used = 1, last_verify_output = ?, last_error = ?, current_activity = '', activity_started_at = NULL, updated_at = ? WHERE id = ?")
      .run(finalStatus, execution.output, finalStatus === "completed" ? null : execution.output, new Date().toISOString(), session);
    receipt = {
      kind: "script", ...patch,
      status: finalStatus,
      worktree,
      ...(linkedPaths.length ? { linked_paths: linkedPaths } : {}),
      summary: wasCancelled
        ? `${job.command} cancelled by frontier.`
        : `${job.command} finished with exit ${execution.exit_code}${execution.timed_out ? " after timing out" : ""}.`,
      turns_used: 1,
      checks: [execution],
      uncertainties: finalStatus === "completed" ? [] : [execution.output || `Script exited with ${execution.exit_code}.`],
      needs_review: finalStatus !== "completed",
      ...(execution.timed_out ? { timeout_stage: "run_script" } : {}),
      command: execution.command,
      exit_code: execution.exit_code,
      output: execution.output,
      timed_out: execution.timed_out,
      duration_ms: execution.duration_ms,
      log_path: execution.log_path,
    };
  } catch (err) {
    const finalStatus = controller.signal.aborted ? "cancelled" : "failed";
    db.query("UPDATE l1_sessions SET status = ?, last_error = ?, current_activity = '', activity_started_at = NULL, updated_at = ? WHERE id = ?")
      .run(finalStatus, String(err).slice(0, 800), new Date().toISOString(), session);
    receipt = {
      kind: "script", status: finalStatus, worktree,
      ...(linkedPaths.length ? { linked_paths: linkedPaths } : {}),
      summary: String(err).slice(0, 800), checks: [], uncertainties: [String(err).slice(0, 800)], needs_review: true,
      command: job.command, exit_code: execution?.exit_code ?? null, output: execution?.output ?? "", timed_out: execution?.timed_out ?? false,
      duration_ms: execution?.duration_ms ?? 0, log_path: execution?.log_path ?? null,
    };
  } finally {
    clearSessionSignal(session);
  }
  db.query("UPDATE fanout_jobs SET result_json = ? WHERE session_id = ?").run(JSON.stringify(receipt), session);
}

export { getFanoutStatus, getFanoutStatusWhenChanged } from "./fanout-status.ts";
import { getFanoutStatus } from "./fanout-status.ts";

export async function startFanout(db: Database, input: Record<string, unknown>, track: (promise: Promise<void>) => void, env = process.env) {
  const parsed = parseFanoutPayload(input, true);
  if (parsed.action !== "start") throw new Error("Expected a start action.");
  if (parsed.dry_run) return { valid: true, dry_run: true, action: "start", agent_jobs: parsed.jobs.filter((job) => job.kind === "agent").length, script_jobs: parsed.jobs.filter((job) => job.kind === "script").length };
  const id = parsed.batch_id ?? `batch-${crypto.randomUUID()}`;
  const path = parsed.repo_path;
  const settings = getSettings(db);
  const maxTurns = parsed.max_turns ?? settings.agent_default_max_turns;
  const jobs = parsed.jobs;
  const setupCommand = parsed.setup_command;
  const sharePathList = parsed.share_paths;
  const request = JSON.stringify({ path, maxTurns, setupCommand, sharePaths: sharePathList, base: parsed.base ?? "head", jobs });
  const matchesRequest = (row: Batch | null) => {
    if (!row) return false;
    const saved = JSON.parse(row.request_json);
    return JSON.stringify({ path: saved.path, maxTurns: saved.maxTurns, setupCommand: saved.setupCommand, sharePaths: saved.sharePaths, base: saved.base ?? "head", jobs: saved.jobs }) === request;
  };
  const existing = db.query<Batch, [string]>("SELECT * FROM fanout_batches WHERE id = ?").get(id);
  if (existing) {
    if (!matchesRequest(existing)) throw new Error("This batch_id already belongs to a different request.");
    return getFanoutStatus(db, id);
  }
  const agentJobs = jobs.filter((job): job is AgentJob => job.kind === "agent");
  if (agentJobs.length && !settings.agent_enabled) throw new Error("Synthetic coding workers are disabled in settings.");
  for (const agentJob of agentJobs) {
    if (agentJob.model) assertModelAllowed(agentJob.model, settings.block_fast_mode);
  }
  const apiKey = agentJobs.length ? resolveApiKey(env).apiKey : "";
  if (agentJobs.length && !apiKey) throw new Error("Configure a Synthetic API key in the surface before starting an agent batch.");
  const { repo, commit } = await repoIdentity(path);
  const base = parsed.base ?? "head";
  const hasPerJobSharePaths = jobs.some((job) => job.share_paths !== undefined);
  if (sharePathList?.length) recordRepoSharePaths(db, repo, sharePathList);
  const effectiveSharePaths = sharePathList !== undefined
    ? sharePathList
    : hasPerJobSharePaths
      ? []
      : getRepoSharePaths(db, repo);
  const snapshot = base === "working_tree" ? await snapshotWorkingTree(repo, id, env) : undefined;
  const batch = { id, request_json: request, repo_path: repo, base_commit: commit, heartbeat_ms: Date.now(), setup_command: setupCommand, share_paths: effectiveSharePaths.length ? effectiveSharePaths : undefined, base, snapshot };
  const sessions = jobs.map(() => crypto.randomUUID());
  const reserve = db.transaction(() => {
    const added = db.query("INSERT OR IGNORE INTO fanout_batches VALUES (?, ?, ?, ?, ?)").run(id, request, repo, commit, batch.heartbeat_ms);
    if (!added.changes) return false;
    const addJob = db.query("INSERT INTO fanout_jobs (batch_id, job_id, session_id) VALUES (?, ?, ?)");
    jobs.forEach((job, index) => addJob.run(id, job.id, sessions[index]));
    return true;
  });
  if (reserve.immediate()) {
    const heartbeat = setInterval(() => db.query("UPDATE fanout_batches SET heartbeat_ms = ? WHERE id = ?").run(Date.now(), id), 4_000);
    track(Promise.resolve().then(async () => {
      await Promise.allSettled(jobs.map((job, index) => job.kind === "agent"
        ? finishAgentJob(db, batch, job, sessions[index], apiKey, settings, maxTurns, env)
        : finishScriptJob(db, batch, job, sessions[index], settings, env)));
    }).finally(() => clearInterval(heartbeat)));
  } else if (!matchesRequest(db.query<Batch, [string]>("SELECT * FROM fanout_batches WHERE id = ?").get(id))) {
    throw new Error("This batch_id already belongs to a different request.");
  }
  const status = getFanoutStatus(db, id);
  const promotionReady = getL3PromotionReady(db, repo);
  return promotionReady ? { ...status, l3_promotion_ready: promotionReady } : status;
}

export async function resumeAgentJob(
  db: Database,
  batchId: string,
  jobId: string,
  feedback: string,
  track: (promise: Promise<void>) => void,
  env: NodeJS.ProcessEnv = process.env,
  extraTurns = 0,
  reasoningEffort?: AgentJob["reasoning_effort"],
) {
  const batchRow = db.query<Batch, [string]>("SELECT * FROM fanout_batches WHERE id = ?").get(batchId);
  if (!batchRow) throw new Error(`Batch '${batchId}' was not found.`);
  const record = db.query<JobRecord, [string, string]>("SELECT * FROM fanout_jobs WHERE batch_id = ? AND job_id = ?").get(batchId, jobId);
  if (!record) throw new Error(`Job '${jobId}' was not found in batch '${batchId}'.`);
  const receipt = record.result_json ? JSON.parse(record.result_json) as Receipt : null;
  const saved = JSON.parse(batchRow.request_json) as { path: string; maxTurns?: number; setupCommand?: string; jobs: FanoutJob[] };
  const job = saved.jobs.find((item) => item.id === jobId);
  if (!job || job.kind !== "agent") throw new Error("Only agent jobs can resume.");
  if (receipt && receipt.status !== "needs_guidance" && receipt.status !== "failed" && receipt.status !== "needs_review") {
    throw new Error(`A ${receipt.status} job is not resumable; start a new job instead.`);
  }
  if (!receipt && isActiveFanoutSession(db, record.session_id)) throw new Error("This job is still running; steer it instead of resuming it.");
  const settings = getSettings(db);
  if (!settings.agent_enabled) throw new Error("Synthetic coding workers are disabled in settings.");
  const apiKey = resolveApiKey(env).apiKey;
  if (!apiKey) throw new Error("Configure a Synthetic API key in the surface before resuming an agent job.");
  const savedShare = (saved as { sharePaths?: string[] }).sharePaths;
  const hasPerJobSharePaths = saved.jobs.some((item) => item.share_paths !== undefined);
  const mergedShare = savedShare !== undefined
    ? savedShare
    : hasPerJobSharePaths
      ? []
      : getRepoSharePaths(db, batchRow.repo_path);
  const batch: Batch = { ...batchRow, setup_command: saved.setupCommand, share_paths: mergedShare.length ? mergedShare : undefined };
  const maxTurns = Math.min(MAX_AGENT_TURNS, (saved.maxTurns ?? settings.agent_default_max_turns) + Math.max(0, extraTurns));
  const now = Date.now();
  db.query("UPDATE fanout_jobs SET result_json = NULL WHERE session_id = ?").run(record.session_id);
  db.query("UPDATE fanout_batches SET heartbeat_ms = ? WHERE id = ?").run(now, batchId);
  const heartbeat = setInterval(() => db.query("UPDATE fanout_batches SET heartbeat_ms = ? WHERE id = ?").run(Date.now(), batchId), 4_000);
  track(Promise.resolve()
    .then(() => finishAgentJob(
      db,
      batch,
      job,
      record.session_id,
      apiKey,
      settings,
      maxTurns,
      env,
      feedback || "Continue the task from where you stopped.",
      receipt?.blocker,
      reasoningEffort,
    ))
    .finally(() => clearInterval(heartbeat)));
  return getFanoutStatus(db, batchId);
}

export function interruptRunningBatches(db: Database, reason: string): string[] {
  const stale = db
    .query<{ id: string }, []>("SELECT DISTINCT b.id AS id FROM fanout_batches b JOIN fanout_jobs j ON j.batch_id = b.id WHERE j.result_json IS NULL AND b.heartbeat_ms > 0")
    .all()
    .map((row) => row.id);
  const now = new Date().toISOString();
  for (const id of stale) {
    db.query("UPDATE fanout_batches SET heartbeat_ms = 0 WHERE id = ?").run(id);
    db.query(
      `UPDATE l1_sessions SET status = 'needs_guidance', last_error = ?, updated_at = ?
       WHERE status = 'running' AND id IN (SELECT session_id FROM fanout_jobs WHERE batch_id = ? AND result_json IS NULL)`,
    ).run(reason.slice(0, 500), now, id);
  }
  return stale;
}

export function closeFanoutJob(db: Database, batchId: string, jobId: string, cleanup = true) {
  const row = db.query<{ session_id: string }, [string, string]>("SELECT session_id FROM fanout_jobs WHERE batch_id = ? AND job_id = ?").get(batchId, jobId);
  if (!row) throw new Error(`Job '${jobId}' was not found in batch '${batchId}'.`);
  closeWorktreeSession(db, row.session_id, cleanup);
  return getFanoutStatus(db, batchId);
}
