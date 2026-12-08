import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { closeWorktreeSession, createGitWorktree, dependencyRoots, getGitDiff, sharePaths } from "./agent-tools.ts";
import { executeAgentLoop } from "./agent-loop.ts";
import { createWorkerProgress, resetProgressForSteer } from "./agent-progress.ts";
import { settleFinalState } from "./agent-report.ts";
import type { AgentResult } from "./agent-types.ts";
export type { AgentResult } from "./agent-types.ts";
import { buildSystemPrompt, buildWorkerInstructions, packFilesContextWithMeta } from "./agent-prompts.ts";
import { getSettings, recordInvocation, type AppSettings, type L1SessionRecord, type L2MemoryRecord } from "./db.ts";
import { getL1Session, getPromotionCandidates } from "./memory.ts";
import { getDataDir } from "./paths.ts";
import { executeScript } from "./scripts.ts";
import { clearSessionSignal, registerSessionSignal } from "./session-signals.ts";
import {
  MAX_AGENT_TURNS,
  ModelStreamStallError,
  TransientUpstreamError,
  type ChatMessage,
  type ReasoningEffort,
} from "./synthetic.ts";
import type { VerificationCheck } from "./verification.ts";

export const FANOUT_SESSION_BUDGET_MS = 7_200_000;
export { MAX_AGENT_TURNS };
export const INTERACTIVE_CALL_TIMEOUT_MS = 55_000;

/** finisher-hygiene-allow: an interactive session stays short so a single MCP call returns. */
const INTERACTIVE_SESSION_BUDGET_MS = 48_000;

export { closeWorktreeSession };

export interface AgentStartInput {
  action: "start";
  task: string;
  workdir: string;
  files?: string[];
  verify_command?: string;
  setup_command?: string;
  resume_session_id?: string;
  use_worktree?: boolean;
  max_turns?: number;
}

export type AgentInput = AgentStartInput;

export interface FanoutSession {
  id: string;
  baseCommit: string;
  settings: AppSettings;
  acceptanceCommands?: string[];
  requireVerification?: boolean;
  scripts?: Record<string, string>;
  reasoningEffort?: ReasoningEffort;
  explicitReasoningEffort?: boolean;
  setupCommand?: string;
  sharePaths?: string[];
  prefetchFiles?: string[];
  autoResume?: number;
  ownedPaths?: string[];
  seed?: { patchPath: string | null; untracked: string[]; changed_files?: string[] };
}

export async function runAgentSession(
  db: Database,
  apiKey: string,
  input: AgentInput,
  env: NodeJS.ProcessEnv = process.env,
  fanout?: FanoutSession,
): Promise<AgentResult> {
  const settings = fanout?.settings ?? getSettings(db);
  if (!settings.agent_enabled) {
    throw new Error("Synthetic fan-out agents are disabled in settings.");
  }

  let session: L1SessionRecord;
  let messages: ChatMessage[] = [];
  let turnBudget: number;
  let l2Hits: L2MemoryRecord[] = [];
  let turnTrace: string[] = [];
  let linkedPaths: string[] = [];
  const { model, max_output_tokens } = settings;

  const repoPath = resolve(input.workdir);
  if (!existsSync(repoPath)) throw new Error(`workdir does not exist: ${repoPath}`);
  const resumeId = input.resume_session_id;
  const id = resumeId ?? fanout?.id ?? crypto.randomUUID();
  const resumed = resumeId ? getL1Session(db, resumeId) : null;
  if (resumeId) {
    if (!resumed) throw new Error(`Session '${resumeId}' was not found; start a new job instead of resuming it.`);
    if (!existsSync(resumed.workdir)) throw new Error(`The worktree for session '${resumeId}' is gone; start a new job.`);
  }
  const useWorktree = Boolean(input.use_worktree);
  const maxTurns = Math.max(1, Math.min(MAX_AGENT_TURNS, input.max_turns ?? settings.agent_default_max_turns));
  turnBudget = maxTurns;

  const sessionController = registerSessionSignal(id);
  const createdAt = new Date().toISOString();
  const initialActivity = !resumed && useWorktree ? "setting_up_worktree" : "initializing";
  if (resumed) {
    linkedPaths = resumed.linked_paths_json ? (JSON.parse(resumed.linked_paths_json) as string[]) : [];
    db.query("UPDATE l1_sessions SET status = 'running', max_turns = ?, current_activity = ?, activity_started_at = ?, updated_at = ? WHERE id = ?").run(
      maxTurns, initialActivity, createdAt, createdAt, id,
    );
  } else {
    db.query(
      `INSERT INTO l1_sessions (id, repo_path, workdir, worktree_branch, use_worktree, task, verify_command, status, turns_used, max_turns, messages_json, last_diff, last_verify_output, last_error, linked_paths_json, current_activity, activity_started_at, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?, ?, 'running', 0, ?, '[]', '', '', NULL, '[]', ?, ?, ?, ?)`,
    ).run(
      id,
      repoPath,
      useWorktree ? "" : repoPath,
      useWorktree ? 1 : 0,
      input.task,
      input.verify_command ?? null,
      maxTurns,
      initialActivity,
      createdAt,
      createdAt,
      createdAt,
    );
  }
  session = getL1Session(db, id)!;

  const setActivity = (label: string) => {
    const ts = new Date().toISOString();
    db.query("UPDATE l1_sessions SET current_activity = ?, activity_started_at = ?, updated_at = ? WHERE id = ?")
      .run(label.slice(0, 160), label ? ts : null, ts, id);
  };

  let turnsThisRun = 0;
  let totalIn = 0;
  let totalOut = 0;
  let totalLatency = 0;
  let finalStatus: L1SessionRecord["status"] = "failed";
  let summary = "";
  let questionForMaster: string | undefined;
  let verifyOutput = session.last_verify_output;
  let checks: VerificationCheck[] = [];
  const scriptChecks: VerificationCheck[] = [];
  let lastError: string | null = null;
  let thrownErr: Error | null = null;
  const runStarted = Date.now();
  let blocker: string | null = null;
  let sameErrorSignature = "";
  let sameErrorStreak = 0;
  let verifyErrorSignature = "";
  let verifyErrorStreak = 0;
  let failureStreak = 0;
  let exploreStreak = 0;
  let autoResumesUsed = 0;
  const progress = createWorkerProgress(resumed?.progress_json);
  if (resumed) resetProgressForSteer(progress);
  let activeReasoningEffort: ReasoningEffort = fanout?.explicitReasoningEffort && fanout.reasoningEffort
    ? fanout.reasoningEffort
    : resumed && /stream stalled/i.test(resumed.last_error ?? "")
      ? "low"
      : resumed && progress.reasoning_effort
        ? progress.reasoning_effort
        : (fanout?.reasoningEffort ?? settings.reasoning_effort);
  progress.reasoning_effort = activeReasoningEffort;
  const changedFilesSet = new Set<string>(
    resumed && resumed.changed_files_json
      ? (JSON.parse(resumed.changed_files_json) as string[])
      : [],
  );
  const flushProgress = () => {
    db.query("UPDATE l1_sessions SET progress_json = ?, updated_at = ? WHERE id = ?").run(
      JSON.stringify(progress), new Date().toISOString(), id,
    );
  };
  const flushChangedFiles = () => {
    db.query("UPDATE l1_sessions SET changed_files_json = ?, updated_at = ? WHERE id = ?").run(
      JSON.stringify([...changedFilesSet]),
      new Date().toISOString(),
      id,
    );
    flushProgress();
  };
  let wroteFiles = Boolean(resumed) && (changedFilesSet.size > 0);
  const acceptanceCommands = [...new Set([
    ...(session.verify_command ? [session.verify_command] : []),
    ...(fanout?.acceptanceCommands ?? []),
  ])];
  const requireVerification = fanout?.requireVerification ?? false;


  try {
    const wt = resumed
      ? { workdir: resumed.workdir, branch: resumed.worktree_branch, linkedPaths }
      : useWorktree
        ? await createGitWorktree(repoPath, id, fanout?.baseCommit, fanout?.sharePaths, {
            seed: fanout?.seed,
            signal: sessionController.signal,
            onActivity: setActivity,
          })
        : { workdir: repoPath, branch: null, linkedPaths: [] };
    linkedPaths = wt.linkedPaths;

    const linkedRoots = fanout ? dependencyRoots(repoPath, fanout?.sharePaths) : [];
    const built = buildSystemPrompt(db, repoPath, input.task, input.files ?? []);
    l2Hits = built.l2Hits;
    let prefetchedCompleteFiles = new Set<string>();
    if (resumed) {
      messages = JSON.parse(resumed.messages_json) as ChatMessage[];
      turnTrace = JSON.parse(resumed.turn_trace || "[]") as string[];
      messages.push({ role: "user", content: `## Resume\nYour worktree still holds every change you made. Frontier steering:\n${input.task}` });
      wroteFiles = wroteFiles || messages.some(
        (msg) => msg.role === "tool" && (msg.name === "write_file" || msg.name === "edit_file") && !String(msg.content ?? "").startsWith("Error:"),
      );
    } else {
      const packed = packFilesContextWithMeta(wt.workdir, input.files ?? [], Boolean(fanout), linkedRoots, fanout?.prefetchFiles ?? []);
      const fileContext = packed.text;
      prefetchedCompleteFiles = new Set(packed.completeFiles);
      const verifyNote = input.verify_command ? `\n\n## Verify Command\n\`${input.verify_command}\`` : "";
      const workerInstructions = fanout
        ? `\n\n${buildWorkerInstructions({
            workdir: wt.workdir,
            sharedPaths: sharePaths(fanout.sharePaths, repoPath),
            ownedPaths: fanout.ownedPaths,
            prefetchedCompleteFiles: packed.completeFiles,
            scripts: fanout.scripts,
          })}`
        : "";
      messages = [
        { role: "system", content: built.systemPrompt + workerInstructions },
        { role: "user", content: `## Task\n${input.task}${verifyNote}${fileContext}` },
      ];
    }

    db.query("UPDATE l1_sessions SET workdir = ?, worktree_branch = ?, linked_paths_json = ?, messages_json = ?, updated_at = ? WHERE id = ?").run(
      wt.workdir,
      wt.branch,
      JSON.stringify(linkedPaths),
      JSON.stringify(messages),
      new Date().toISOString(),
      id,
    );
    session = getL1Session(db, id)!;

    const setupCommand = fanout?.setupCommand ?? input.setup_command;
    if (setupCommand) {
      setActivity(`setup_command: ${setupCommand.slice(0, 80)}`);
      const setup = await executeScript({
        cwd: session.workdir,
        command: setupCommand,
        timeoutMs: settings.agent_command_timeout_ms,
        maxOutputChars: 8_000,
        logPath: join(getDataDir(env), "fanout-tools", session.id, "setup.log"),
        signal: sessionController.signal,
      });
      scriptChecks.push({ command: setup.command, exit_code: setup.exit_code, output: setup.output });
      if (sessionController.signal.aborted) {
        finalStatus = "cancelled";
        summary = "Worker cancelled by frontier.";
        lastError = summary;
        blocker = summary;
      } else if (setup.exit_code !== 0 || setup.timed_out) {
        blocker = `Setup command failed (${setup.timed_out ? `timed out after ${Math.round(settings.agent_command_timeout_ms / 1000)}s, stage: setup_command` : `exit ${setup.exit_code}`}): ${setupCommand}\n${setup.output.slice(0, 1_500)}`;
        finalStatus = "needs_guidance";
        summary = blocker;
        lastError = blocker.slice(0, 1_000);
      }
    }

    const loopState = await executeAgentLoop({
      db, apiKey, input, env, fanout, settings, session, model, max_output_tokens,
      turnBudget, acceptanceCommands, requireVerification, sessionController, runStarted, messages,
      linkedRoots, changedFilesSet, flushChangedFiles, flushProgress, progress, setActivity, scriptChecks,
      prefetchedCompleteFiles,
      sessionBudgetMs: fanout ? FANOUT_SESSION_BUDGET_MS : INTERACTIVE_SESSION_BUDGET_MS,
      interactiveCallTimeoutMs: INTERACTIVE_CALL_TIMEOUT_MS,
      state: {
        turnsThisRun, totalIn, totalOut, totalLatency, finalStatus, summary, questionForMaster,
        verifyOutput, checks, lastError, blocker, sameErrorSignature, sameErrorStreak,
        verifyErrorSignature, verifyErrorStreak, failureStreak, exploreStreak, autoResumesUsed,
        activeReasoningEffort, wroteFiles, turnTrace,
      },
    });
    ({
      turnsThisRun, totalIn, totalOut, totalLatency, finalStatus, summary, questionForMaster,
      verifyOutput, checks, lastError, blocker, sameErrorSignature, sameErrorStreak,
      verifyErrorSignature, verifyErrorStreak, failureStreak, exploreStreak, autoResumesUsed,
      activeReasoningEffort, wroteFiles, turnTrace,
    } = loopState);
  } catch (err) {
    if (sessionController.signal.aborted) {
      finalStatus = "cancelled";
      summary = "Worker cancelled by frontier.";
      lastError = summary;
      thrownErr = null;
    } else {
      const errorObj = err instanceof Error ? err : new Error(String(err));
      const isTransientUpstream = errorObj instanceof TransientUpstreamError;
      const isTimeout = errorObj instanceof ModelStreamStallError || errorObj.name === "TimeoutError" || /timed out|stalled/i.test(errorObj.message);
      if (fanout && (isTimeout || isTransientUpstream)) {
        const msg = /stage:/i.test(errorObj.message)
          ? errorObj.message
          : `Model call timed out at turn ${session.turns_used + turnsThisRun} (stage: model_call): ${errorObj.message}`;
        finalStatus = "needs_guidance";
        blocker = msg;
        questionForMaster = `${msg} Every change already made stays in the worktree; steer this worker to resume.`;
        summary = msg;
        lastError = msg.slice(0, 1_000);
        thrownErr = null;
      } else {
        thrownErr = errorObj;
        finalStatus = "failed";
        lastError = thrownErr.message.slice(0, 1000);
        summary = thrownErr.message;
      }
    }
  } finally {
    clearSessionSignal(session.id);
  }

  const settled = settleFinalState({
    status: finalStatus, summary, blocker, questionForMaster, lastError,
    checks, scriptChecks, turnBudget, turnsThisRun, fanout: Boolean(fanout),
  });
  finalStatus = settled.status;
  summary = settled.summary;
  blocker = settled.blocker;
  questionForMaster = settled.questionForMaster;
  lastError = settled.lastError;
  const uncertainties = settled.uncertainties;

  const diff = fanout ? "" : getGitDiff(session.workdir);
  const totalTurns = session.turns_used + turnsThisRun;
  const maxTurnsTotal = turnBudget;
  const now = new Date().toISOString();

  db.query(
    `UPDATE l1_sessions
     SET status = ?, turns_used = ?, max_turns = ?, messages_json = ?, last_diff = ?, last_verify_output = ?, last_error = ?, turn_trace = ?, changed_files_json = ?, progress_json = ?, current_activity = '', activity_started_at = NULL, updated_at = ?
     WHERE id = ?`,
  ).run(
    finalStatus,
    totalTurns,
    maxTurnsTotal,
    JSON.stringify(messages),
    diff,
    verifyOutput,
    finalStatus === "completed" ? null : lastError,
    JSON.stringify(turnTrace),
    JSON.stringify([...changedFilesSet]),
    JSON.stringify(progress),
    now,
    session.id,
  );

  recordInvocation(db, {
    tool: "synthetic_fanout",
    model,
    status: finalStatus === "failed" ? "error" : "ok",
    latency_ms: totalLatency,
    input_tokens: totalIn,
    output_tokens: totalOut,
    request_preview: input.task,
    response_preview: summary,
    error_message: finalStatus === "failed" ? lastError : null,
  });

  if (thrownErr && !fanout) {
    throw thrownErr;
  }

  return {
    session_id: session.id,
    status: finalStatus,
    workdir: session.workdir,
    repo_path: session.repo_path,
    worktree_branch: session.worktree_branch,
    turns_used: totalTurns,
    max_turns: maxTurnsTotal,
    summary,
    question_for_master: questionForMaster,
    diff,
    verify_output: verifyOutput,
    l2_used: l2Hits.map((h) => ({ id: h.id, signature: h.signature })),
    promotion_candidates: getPromotionCandidates(db),
    checks: [...scriptChecks, ...checks],
    turn_trace: turnTrace,
    linked_paths: linkedPaths,
    uncertainties,
    needs_review: finalStatus !== "completed",
    reasoning_effort: activeReasoningEffort,
    error: finalStatus === "failed" ? lastError ?? undefined : undefined,
  };
}
