import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGENT_TOOLS, CONTROL_TOOLS, RUN_SCRIPT_TOOL, fileTarget, missingPathHint, scheduleToolWaves } from "./agent-tools.ts";
import { applyUniqueEdit, checkDelimiterBalance } from "./agent-edit.ts";
import {
  BLOAT_GROWTH_RATIO,
  BLOAT_MIN_ADDED_LINES,
  BLOAT_MIN_EDITS,
  BLOAT_MIN_INITIAL_LINES,
  CONSECUTIVE_FAILED_CHECKS_NUDGE,
  DELIMITER_IMBALANCE_STEP_UP_STREAK,
  EXPLORE_NUDGE_TURNS,
  EXPLORE_STOP_TURNS,
  FAILED_CHECKS_STEP_UP_LOW,
  FAILED_CHECKS_STEP_UP_MEDIUM,
  NO_SCRIPTS_UNVERIFIED_EDIT_NUDGE_TURNS,
  NO_SCRIPTS_UNVERIFIED_EDIT_STOP_TURNS,
  NO_SCRIPTS_UNVERIFIED_EDIT_WARN_TURNS,
  OUT_OF_SCOPE_DIAG_STOP,
  PARTIAL_CHECK_NUDGE_TURNS,
  PARTIAL_CHECK_STOP_TURNS,
  PARTIAL_CHECK_WARN_TURNS,
  POST_GREEN_REGRESSION_STOP,
  POST_RESUME_EXPLORE_STOP_TURNS,
  POST_WRITE_EXPLORE_NUDGE_TURNS,
  POST_WRITE_EXPLORE_STOP_TURNS,
  PREFETCH_EXPLORE_NUDGE_TURNS,
  SAME_FILE_CHURN_NOTICE_EDITS,
  SYNTAX_ERROR_STEP_UP_STREAK,
  UNVERIFIED_EDITS_STEP_UP_LOW,
  UNVERIFIED_EDITS_STEP_UP_MEDIUM,
  UNVERIFIED_EDIT_NUDGE_TURNS,
  UNVERIFIED_EDIT_STOP_TURNS,
  UNVERIFIED_EDIT_WARN_TURNS,
  coarseVerifySignature,
  countsAsExplore,
  formatToolActivity,
  formatTurnTrace,
  hasSyntaxErrorOutput,
  lintTestFileQuality,
  normalizeVerifyErrorSignature,
  semanticTurnSignature,
  stopSymptom,
} from "./agent-guards.ts";
import { ObservationLoopDetector, checksAreGreen, markProgressNudge, postGreenDecision, recordActualEdit, recordScriptProgress, resetProgressForSteer, type WorkerProgress } from "./agent-progress.ts";
import { classifyDiagnosticPaths } from "./diagnostics.ts";
import { runGit } from "./agent-git.ts";
import { isOutsideOwnedPaths } from "./ownership.ts";
import { ownedPathsForSession } from "./ownership-store.ts";
import type { FanoutSession } from "./agent.ts";
import { consumeWorkerControls, type AppSettings, type L1SessionRecord } from "./db.ts";
import { getDataDir } from "./paths.ts";
import { executeScript } from "./scripts.ts";
import { stepUpReasoningEffort, type ChatMessage, type ReasoningEffort } from "./synthetic.ts";
import type { VerificationCheck } from "./verification.ts";
import { callModelWithRecovery } from "./agent-model-call.ts";
import { invalidArgumentsOutput, parsePendingCalls, type PendingCall } from "./agent-tool-calls.ts";
import { recordVerifyOutcome, runVerification, type VerifyState } from "./agent-verify.ts";
import { createLineMetricsTracker } from "./agent-line-metrics.ts";
import { runReadOnlyTool, type ReadToolContext } from "./agent-read-tools.ts";
import { buildTurnGuides } from "./agent-nudges.ts";

export interface AgentLoopState {
  turnsThisRun: number;
  totalIn: number;
  totalOut: number;
  totalLatency: number;
  finalStatus: L1SessionRecord["status"];
  summary: string;
  questionForMaster: string | undefined;
  verifyOutput: string;
  checks: VerificationCheck[];
  lastError: string | null;
  blocker: string | null;
  sameErrorSignature: string;
  sameErrorStreak: number;
  verifyErrorSignature: string;
  verifyErrorStreak: number;
  failureStreak: number;
  exploreStreak: number;
  autoResumesUsed: number;
  activeReasoningEffort: ReasoningEffort;
  wroteFiles: boolean;
  turnTrace: string[];
}

export interface AgentLoopContext {
  db: Database;
  apiKey: string;
  input: { task: string };
  env: NodeJS.ProcessEnv;
  fanout?: FanoutSession;
  settings: AppSettings;
  session: L1SessionRecord;
  model: string;
  max_output_tokens: number;
  turnBudget: number;
  acceptanceCommands: string[];
  requireVerification: boolean;
  sessionController: AbortController;
  runStarted: number;
  linkedRoots: string[];
  changedFilesSet: Set<string>;
  flushChangedFiles: () => void;
  flushProgress: () => void;
  progress: WorkerProgress;
  setActivity: (label: string) => void;
  scriptChecks: VerificationCheck[];
  prefetchedCompleteFiles?: Set<string>;
  messages: ChatMessage[];
  sessionBudgetMs: number;
  interactiveCallTimeoutMs: number;
  state: AgentLoopState;
}

export async function executeAgentLoop(context: AgentLoopContext): Promise<AgentLoopState> {
  const {
    db, apiKey, env, fanout, settings, session, model, max_output_tokens, turnBudget,
    acceptanceCommands, requireVerification, sessionController, runStarted, linkedRoots,
    changedFilesSet, flushChangedFiles, flushProgress, progress, setActivity, scriptChecks,
    prefetchedCompleteFiles, sessionBudgetMs, interactiveCallTimeoutMs,
  } = context;
  const readCtx: ReadToolContext = {
    workdir: session.workdir,
    fanout,
    linkedRoots,
    prefetchedCompleteFiles,
    changedFilesSet,
    db,
    sessionId: session.id,
    outOfScope: { reads: 0 },
  };
  let failedCheckStreak = 0;
  let coarseVerifySignatureVal = "";
  let coarseVerifyStreak = 0;
  let outOfScopeDiagStreak = 0;
  let outOfScopePaths: string[] = [];
  let hasUnverifiedEdit = false;
  let unverifiedEditTurns = 0;
  let unverifiedEditCount = 0;
  let editsSinceLastPass = 0;
  let syntaxErrorStreak = 0;
  let delimiterImbalanceStreak = 0;
  let stepDownCeiling: ReasoningEffort = "medium";
  const unverifiedEditsByFile = new Map<string, number>();
  const ranScriptsInCycle = new Set<string>();
  let someScriptPassedInCycle = false;
  let partialCheckTurns = 0;
  const lineMetrics = createLineMetricsTracker(progress);
  const updateLiveLineMetrics = lineMetrics.update;
  const normalizeRel = (raw: string) => raw.trim().replace(/^\.\//, "").replace(/\\/g, "/");
  let {
    turnsThisRun, totalIn, totalOut, totalLatency, finalStatus, summary, questionForMaster,
    verifyOutput, checks, lastError, blocker, sameErrorSignature, sameErrorStreak,
    verifyErrorSignature, verifyErrorStreak, failureStreak, exploreStreak, autoResumesUsed,
    activeReasoningEffort, wroteFiles, turnTrace,
  } = context.state;
  const messages = context.messages;
  const tools = [...AGENT_TOOLS, ...(fanout?.scripts ? [RUN_SCRIPT_TOOL] : [])];
  const declaredScripts = Object.keys(fanout?.scripts ?? {});
  const loopDetector = new ObservationLoopDetector();
  if (context.input.task) resetProgressForSteer(progress);
  const maybeStepUpEffort = (reason: string): string => {
    const next = stepUpReasoningEffort(activeReasoningEffort, stepDownCeiling);
    if (next === activeReasoningEffort) return "";
    const prev = activeReasoningEffort;
    activeReasoningEffort = next;
    progress.reasoning_effort = next;
    flushProgress();
    return `\n[Harness reasoning step-up: ${prev} -> ${next}] ${reason}`;
  };
  const verify = async (): Promise<boolean> => {
    const verifyState: VerifyState = {
      checks, verifyOutput, hasUnverifiedEdit, unverifiedEditTurns, unverifiedEditCount,
      editsSinceLastPass, syntaxErrorStreak, delimiterImbalanceStreak,
      unverifiedEditsByFile, verifyErrorSignature, verifyErrorStreak,
    };
    const passed = await runVerification({
      workdir: session.workdir,
      acceptanceCommands,
      timeoutMs: settings.agent_command_timeout_ms,
      signal: sessionController.signal,
      turnsUsed: session.turns_used,
      turnsThisRun,
      progress,
      state: verifyState,
      setActivity,
      stepUp: (reason: string) => { maybeStepUpEffort(reason); },
    });
    checks = verifyState.checks;
    verifyOutput = verifyState.verifyOutput;
    hasUnverifiedEdit = verifyState.hasUnverifiedEdit;
    unverifiedEditTurns = verifyState.unverifiedEditTurns;
    unverifiedEditCount = verifyState.unverifiedEditCount;
    editsSinceLastPass = verifyState.editsSinceLastPass;
    syntaxErrorStreak = verifyState.syntaxErrorStreak;
    delimiterImbalanceStreak = verifyState.delimiterImbalanceStreak;
    verifyErrorSignature = verifyState.verifyErrorSignature;
    verifyErrorStreak = verifyState.verifyErrorStreak;
    return passed;
  };

    while (!blocker && turnsThisRun < turnBudget) {
      const controls = consumeWorkerControls(db, session.id);
      const steeringControls = controls.filter((control) => control.action === "steer");
      const nextEffort = [...steeringControls].reverse().find((control) => control.reasoning_effort)?.reasoning_effort;
      if (nextEffort === "none" || nextEffort === "low" || nextEffort === "medium" || nextEffort === "high") {
        activeReasoningEffort = nextEffort;
        stepDownCeiling = "medium";
        progress.reasoning_effort = nextEffort;
      }
      const steering = steeringControls.filter((control) => control.message);
      if (steering.length) {
        resetProgressForSteer(progress);
        loopDetector.reset();
        failedCheckStreak = 0;
        coarseVerifySignatureVal = "";
        coarseVerifyStreak = 0;
        outOfScopeDiagStreak = 0;
        outOfScopePaths = [];
        hasUnverifiedEdit = false;
        unverifiedEditTurns = 0;
        unverifiedEditCount = 0;
        editsSinceLastPass = 0;
        syntaxErrorStreak = 0;
        delimiterImbalanceStreak = 0;
        unverifiedEditsByFile.clear();
        ranScriptsInCycle.clear();
        someScriptPassedInCycle = false;
        partialCheckTurns = 0;
        messages.push({ role: "user", content: steering.map((control) => `## Frontier steering\n${control.message}`).join("\n\n") });
      }
      if (controls.some((control) => control.action === "cancel") || sessionController.signal.aborted) {
        finalStatus = "cancelled";
        summary = "Worker cancelled by frontier.";
        lastError = summary;
        break;
      }
      const remainingMs = sessionBudgetMs - (Date.now() - runStarted);
      if (turnsThisRun > 0 && remainingMs < 1_000) {
        finalStatus = "needs_guidance";
        questionForMaster = "The worker reached its session time limit (stage: session_budget). Review any partial patch before starting another batch.";
        summary = questionForMaster;
        break;
      }
      turnsThisRun++;
      const turnNumber = session.turns_used + turnsThisRun;
      setActivity(`thinking (turn ${turnNumber})`);
      const callOutcome = await callModelWithRecovery({
        apiKey,
        env,
        model,
        messages,
        tools,
        maxOutputTokens: max_output_tokens,
        blockFastMode: settings.block_fast_mode,
        turnNumber,
        setActivity,
        sessionBudgetMs,
        runStarted,
        interactiveCallTimeoutMs,
        isFanout: Boolean(fanout),
        signal: sessionController.signal,
        progress,
        flushProgress,
        activeReasoningEffort,
        stepDownCeiling,
      });
      activeReasoningEffort = callOutcome.activeReasoningEffort;
      stepDownCeiling = callOutcome.stepDownCeiling;
      const res = callOutcome.result;
      totalIn += res.input_tokens;
      totalOut += res.output_tokens;
      totalLatency += res.latency_ms;

      messages.push({
        role: "assistant",
        content: res.content || null,
        tool_calls: res.tool_calls.length ? res.tool_calls : undefined,
      });

      if (!res.tool_calls.length) {
        summary = res.content || "Worker finished.";
        if (acceptanceCommands.length && !await verify()) {
          lastError = `Acceptance checks failed:\n${verifyOutput}`.slice(0, 1000);
          failureStreak += 1;
          db.query("UPDATE l1_sessions SET turns_used = ?, updated_at = ? WHERE id = ?").run(
            session.turns_used + turnsThisRun,
            new Date().toISOString(),
            session.id,
          );
          const verifySymptom = stopSymptom({
            sameErrorStreak,
            sameErrorSignature,
            verifyErrorStreak,
            verifyErrorSignature,
            failureStreak,
            exploreStreak,
            wroteFiles,
            lastFailure: lastError,
          });
          if (verifySymptom) {
            blocker = verifySymptom;
            finalStatus = "needs_guidance";
            questionForMaster = `${verifySymptom} Every change already made stays in the worktree; steer this worker to continue from there.`;
            summary = verifySymptom;
            lastError = verifySymptom.slice(0, 1_000);
            break;
          }
          if (turnsThisRun < turnBudget) {
            messages.push({ role: "user", content: `${lastError}\nFix the issue and call finish_task once every acceptance command passes.` });
            continue;
          }
          summary = lastError;
          finalStatus = "failed";
          break;
        }
        if (!acceptanceCommands.length && requireVerification) {
          finalStatus = "needs_review";
        } else {
          finalStatus = "completed";
        }
        break;
      }

      const calls: PendingCall[] = parsePendingCalls(res.tool_calls);

      const runCall = async (call: PendingCall): Promise<{ output: string; stop: boolean; failed: boolean; errorSignature?: string }> => {
        if (call.parseError) {
          return { output: invalidArgumentsOutput(call), stop: false, failed: true };
        }
        const fn = call.name;
        const args = call.args;
        try {
          const readOutcome = runReadOnlyTool(fn, args, readCtx);
          if (readOutcome) return readOutcome;
          if (fn === "write_file") {
            const abs = fileTarget(session.workdir, String(args.path ?? ""), Boolean(fanout), linkedRoots);
            if (isOutsideOwnedPaths(String(args.path ?? ""), ownedPathsForSession(db, session.id, fanout?.ownedPaths))) {
              throw new Error(`Path '${args.path}' is outside owned_paths. No file was written. Call ask_master so frontier can steer with allow_paths if this change is required.`);
            }
            if (existsSync(abs) && statSync(abs).isDirectory()) {
              const clean = String(args.path ?? "").replace(/\/+$/, "");
              throw new Error(`Path '${args.path}' is an existing directory, not a file. Specify a file path inside it (for example '${clean}/file.ts'), or use edit_file on an existing file.`);
            }
            const nextContent = String(args.content ?? "");
            const priorContent = existsSync(abs) ? readFileSync(abs, "utf8") : null;
            if (priorContent === nextContent) return { output: `No content change ${args.path}`, stop: false, failed: false };
            const normPath = normalizeRel(String(args.path ?? ""));
            lineMetrics.rememberInitial(normPath, priorContent);
            mkdirSync(dirname(abs), { recursive: true });
            writeFileSync(abs, nextContent, "utf8");
            wroteFiles = true;
            hasUnverifiedEdit = true;
            unverifiedEditCount += 1;
            editsSinceLastPass += 1;
            unverifiedEditsByFile.set(normPath, (unverifiedEditsByFile.get(normPath) ?? 0) + 1);
            delimiterImbalanceStreak = 0;
            updateLiveLineMetrics(normPath, nextContent);
            recordActualEdit(progress, turnNumber);
            if (failedCheckStreak === 0) loopDetector.reset();
            if (args.path) {
              changedFilesSet.add(String(args.path).trim());
              flushChangedFiles();
            }
            let stepUpNote = "";
            if (activeReasoningEffort === "none" && editsSinceLastPass >= UNVERIFIED_EDITS_STEP_UP_LOW) {
              stepUpNote = maybeStepUpEffort("Extended unverified editing at reasoning_effort=none; stepping up to plan and verify cleanly.");
            } else if (activeReasoningEffort === "low" && editsSinceLastPass >= UNVERIFIED_EDITS_STEP_UP_MEDIUM) {
              stepUpNote = maybeStepUpEffort("Extended unverified editing at reasoning_effort=low; stepping up to plan and verify cleanly.");
            }
            const testWarnings = lintTestFileQuality(String(args.path ?? ""), nextContent);
            const warningNote = testWarnings.length
              ? `\n[Test quality warning] ${testWarnings.join(" ")}`
              : "";
            return { output: `Wrote ${args.path}${warningNote}${stepUpNote}`, stop: false, failed: false };
          }
          if (fn === "edit_file") {
            const abs = fileTarget(session.workdir, String(args.path ?? ""), Boolean(fanout), linkedRoots, "edit_file");
            if (isOutsideOwnedPaths(String(args.path ?? ""), ownedPathsForSession(db, session.id, fanout?.ownedPaths))) {
              throw new Error(`Path '${args.path}' is outside owned_paths. No file was written. Call ask_master so frontier can steer with allow_paths if this change is required.`);
            }
            if (!existsSync(abs)) throw new Error(missingPathHint(session.workdir, String(args.path ?? "")));
            if (statSync(abs).isDirectory()) {
              throw new Error(`Path '${args.path}' is a directory, not a file. Specify a file path inside it.`);
            }
            const content = readFileSync(abs, "utf8");
            const normPath = normalizeRel(String(args.path ?? ""));
            lineMetrics.rememberInitial(normPath, content);
            const target = String(args.target ?? "");
            const replacement = String(args.replacement ?? "");
            const edited = applyUniqueEdit(content, target, replacement, String(args.path ?? ""));
            if (!edited.changed) return { output: `No content change ${args.path}`, stop: false, failed: false };
            writeFileSync(abs, edited.nextContent, "utf8");
            wroteFiles = true;
            hasUnverifiedEdit = true;
            unverifiedEditCount += 1;
            editsSinceLastPass += 1;
            const fileEdits = (unverifiedEditsByFile.get(normPath) ?? 0) + 1;
            unverifiedEditsByFile.set(normPath, fileEdits);
            updateLiveLineMetrics(normPath, edited.nextContent);
            recordActualEdit(progress, turnNumber);
            if (failedCheckStreak === 0) loopDetector.reset();
            if (args.path) {
              changedFilesSet.add(String(args.path).trim());
              flushChangedFiles();
            }
            const balanceWarning = checkDelimiterBalance(String(args.path ?? ""), content, edited.nextContent);
            const notes: string[] = [];
            if (balanceWarning) {
              notes.push(balanceWarning);
              delimiterImbalanceStreak += 1;
              if (delimiterImbalanceStreak >= DELIMITER_IMBALANCE_STEP_UP_STREAK) {
                const msg = maybeStepUpEffort("Repeated delimiter imbalance in edit_file — inspect the block carefully or rewrite cleanly with write_file.");
                if (msg) notes.push(msg.trimStart());
                delimiterImbalanceStreak = 0;
              }
            } else {
              delimiterImbalanceStreak = 0;
            }
            const initialLines = lineMetrics.initialLines(normPath);
            const currentLines = edited.nextContent.split("\n").length;
            if (
              initialLines >= BLOAT_MIN_INITIAL_LINES
              && fileEdits >= BLOAT_MIN_EDITS
              && currentLines >= initialLines * BLOAT_GROWTH_RATIO
              && (currentLines - initialLines) >= BLOAT_MIN_ADDED_LINES
            ) {
              notes.push(`[Code bloat warning] '${args.path}' has grown from ${initialLines} to ${currentLines} lines (+${currentLines - initialLines}) across ${fileEdits} unverified edits. Check for duplicated functions/blocks and rewrite cleanly with write_file instead of stacking more patches.`);
            } else if (
              fileEdits >= SAME_FILE_CHURN_NOTICE_EDITS
              && (fileEdits === SAME_FILE_CHURN_NOTICE_EDITS || (fileEdits - SAME_FILE_CHURN_NOTICE_EDITS) % 4 === 0)
            ) {
              notes.push(`[Edit churn notice] '${args.path}' has been edited ${fileEdits} times since the last passing check. Run a declared script to verify now; if edits are tangling the file, prefer one clean write_file rewrite over repeated small patches.`);
            }
            if (activeReasoningEffort === "none" && editsSinceLastPass >= UNVERIFIED_EDITS_STEP_UP_LOW) {
              const msg = maybeStepUpEffort("Extended unverified editing at reasoning_effort=none; stepping up to plan and verify cleanly.");
              if (msg) notes.push(msg.trimStart());
            } else if (activeReasoningEffort === "low" && editsSinceLastPass >= UNVERIFIED_EDITS_STEP_UP_MEDIUM) {
              const msg = maybeStepUpEffort("Extended unverified editing at reasoning_effort=low; stepping up to plan and verify cleanly.");
              if (msg) notes.push(msg.trimStart());
            }
            const testWarnings = lintTestFileQuality(String(args.path ?? ""), edited.nextContent);
            if (testWarnings.length) notes.push(`[Test quality warning] ${testWarnings.join(" ")}`);
            const suffix = notes.length ? `\n${notes.join("\n")}` : "";
            return {
              output: `Edited ${args.path} (lines ${edited.editedStartLine}-${edited.editedEndLine})\n${edited.snippet}${suffix}`,
              stop: false,
              failed: false,
            };
          }
          if (fn === "run_script") {
            const name = String(args.script ?? "");
            const command = fanout?.scripts?.[name];
            if (!command) throw new Error(`Unknown script '${name}'. Available scripts: ${Object.keys(fanout?.scripts ?? {}).join(", ") || "none"}.`);
            setActivity(`running_script: ${name} (${command.slice(0, 60)})`);
            const execution = await executeScript({
              cwd: session.workdir,
              command,
              timeoutMs: settings.agent_command_timeout_ms,
              maxOutputChars: 10_000,
              logPath: join(getDataDir(env), "fanout-tools", session.id, `${scriptChecks.length + 1}.log`),
              changedFiles: [...changedFilesSet],
              signal: sessionController.signal,
            });
            scriptChecks.push(execution);
            const wasGreenBefore = checksAreGreen(progress, declaredScripts);
            recordScriptProgress(progress, name, execution, turnNumber, declaredScripts);
            ranScriptsInCycle.add(name);
            hasUnverifiedEdit = false;
            unverifiedEditTurns = 0;
            unverifiedEditCount = 0;
            const failed = execution.exit_code !== 0 || execution.timed_out;
            const scriptSig = normalizeVerifyErrorSignature(`run_script:${name}`, `exit=${execution.exit_code} timed_out=${execution.timed_out} ${execution.output}`);
            let scopeAlert = "";
            let stepUpNote = "";
            let partialCheckCue = "";
            if (!sessionController.signal.aborted) {
              const verifyState: VerifyState = {
                checks, verifyOutput, hasUnverifiedEdit, unverifiedEditTurns, unverifiedEditCount,
                editsSinceLastPass, syntaxErrorStreak, delimiterImbalanceStreak,
                unverifiedEditsByFile, verifyErrorSignature, verifyErrorStreak,
              };
              recordVerifyOutcome(verifyState, `run_script:${name}`, !failed, `exit=${execution.exit_code} timed_out=${execution.timed_out} ${execution.output}`);
              verifyErrorSignature = verifyState.verifyErrorSignature;
              verifyErrorStreak = verifyState.verifyErrorStreak;
              if (!failed) {
                failedCheckStreak = 0;
                coarseVerifySignatureVal = "";
                coarseVerifyStreak = 0;
                outOfScopeDiagStreak = 0;
                outOfScopePaths = [];
                syntaxErrorStreak = 0;
                delimiterImbalanceStreak = 0;
                if (declaredScripts.length <= 1 || checksAreGreen(progress, declaredScripts)) {
                  editsSinceLastPass = 0;
                  unverifiedEditsByFile.clear();
                  ranScriptsInCycle.clear();
                  someScriptPassedInCycle = false;
                  partialCheckTurns = 0;
                } else {
                  someScriptPassedInCycle = true;
                  if (declaredScripts.every((s) => ranScriptsInCycle.has(s))) {
                    ranScriptsInCycle.clear();
                    someScriptPassedInCycle = false;
                    partialCheckTurns = 0;
                  }
                  const remaining = staleScriptsAtRevision(progress, declaredScripts);
                  if (remaining.length > 0) {
                    partialCheckCue = `\n[Remaining declared script(s) not yet green at rev ${progress.edit_revision}: ${remaining.join(", ")}. Run them before further edits or finishing.]`;
                  }
                }
                if (!wasGreenBefore && checksAreGreen(progress, declaredScripts) && !progress.green_checkpoint_ref) {
                  try {
                    const stash = runGit(session.workdir, ["stash", "create"]);
                    const ref = stash.stdout.trim();
                    if (stash.status === 0 && ref) progress.green_checkpoint_ref = ref;
                  } catch {}
                }
              } else {
                if (declaredScripts.length > 1 && declaredScripts.every((s) => ranScriptsInCycle.has(s))) {
                  ranScriptsInCycle.clear();
                  someScriptPassedInCycle = false;
                  partialCheckTurns = 0;
                }
                failedCheckStreak += 1;
                const coarseSig = coarseVerifySignature(`run_script:${name}`, execution.exit_code, execution.failing_files ?? []);
                if (coarseSig) {
                  coarseVerifyStreak = coarseSig === coarseVerifySignatureVal ? coarseVerifyStreak + 1 : 1;
                  coarseVerifySignatureVal = coarseSig;
                }
                const activeOwned = ownedPathsForSession(db, session.id, fanout?.ownedPaths);
                const { inScope, outOfScope } = classifyDiagnosticPaths(execution.failing_files ?? [], activeOwned);
                if (activeOwned?.length && outOfScope.length > 0 && inScope.length === 0) {
                  const key = outOfScope.join(",");
                  const prevKey = outOfScopePaths.join(",");
                  outOfScopeDiagStreak = key === prevKey ? outOfScopeDiagStreak + 1 : 1;
                  outOfScopePaths = outOfScope;
                  scopeAlert = `\n[Harness scope alert] Failing diagnostics point outside owned_paths: ${outOfScope.join(", ")}. You cannot edit these files — call ask_master NOW to request allow_paths.`;
                } else if (activeOwned?.length && outOfScope.length > 0) {
                  outOfScopeDiagStreak = 0;
                  outOfScopePaths = [];
                  scopeAlert = `\n[Scope note] Some diagnostics reference files outside owned_paths (${outOfScope.join(", ")}). Fix your owned_paths failures first, or call ask_master if those files must be edited.`;
                } else {
                  outOfScopeDiagStreak = 0;
                  outOfScopePaths = [];
                }
                if (hasSyntaxErrorOutput(`${execution.output}\n${execution.related_output ?? ""}`)) {
                  syntaxErrorStreak += 1;
                  if (syntaxErrorStreak >= SYNTAX_ERROR_STEP_UP_STREAK) {
                    stepUpNote = maybeStepUpEffort("Repeated syntax/parse errors detected. Stop patching broken fragments incrementally — inspect the affected block or rewrite cleanly with write_file.");
                    syntaxErrorStreak = 0;
                  }
                } else if (activeReasoningEffort === "none" && failedCheckStreak >= FAILED_CHECKS_STEP_UP_LOW) {
                  stepUpNote = maybeStepUpEffort("Multiple consecutive check failures at reasoning_effort=none; stepping up to diagnose more carefully.");
                } else if (activeReasoningEffort === "low" && failedCheckStreak >= FAILED_CHECKS_STEP_UP_MEDIUM) {
                  stepUpNote = maybeStepUpEffort("Multiple consecutive check failures at reasoning_effort=low; stepping up to diagnose more carefully.");
                }
              }
            }
            flushProgress();
            const greenCue = !failed && checksAreGreen(progress, declaredScripts)
              ? `\n[All declared scripts (${declaredScripts.length}/${declaredScripts.length}) passed at current edit revision. Call finish_task on your next turn unless an explicit task requirement is still unimplemented.]`
              : "";
            return {
              output: `exit=${execution.exit_code} timed_out=${execution.timed_out}${execution.timed_out ? " stage=run_script" : ""}\n${execution.output}${execution.related_output ? `\n\nChanged-file diagnostics:\n${execution.related_output}` : ""}${scopeAlert}${stepUpNote}${partialCheckCue}${greenCue}`,
              stop: sessionController.signal.aborted,
              failed,
              ...(failed ? { errorSignature: scriptSig } : {}),
            };
          }
          if (fn === "ask_master") {
            questionForMaster = String(args.question ?? "Need clarification from master.");
            summary = questionForMaster;
            finalStatus = "needs_guidance";
            return { output: "Stopped and escalated to master.", stop: true, failed: false };
          }
          if (fn === "finish_task") {
            summary = String(args.summary ?? "Task finished.");
            if (acceptanceCommands.length && !await verify()) {
              lastError = `Acceptance checks failed:\n${verifyOutput}`.slice(0, 1000);
              return {
                output: `Acceptance checks failed:\n${verifyOutput}`,
                stop: false,
                failed: true,
                errorSignature: normalizeVerifyErrorSignature("acceptance", verifyOutput),
              };
            }
            if (!acceptanceCommands.length && requireVerification) {
              finalStatus = "needs_review";
              return { output: "No acceptance commands were supplied; this work needs review.", stop: true, failed: false };
            }
            finalStatus = "completed";
            return { output: checks.length ? `Verified ${checks.length} acceptance command(s).` : "Completed.", stop: true, failed: false };
          }
          return { output: `Unknown tool: ${fn}`, stop: false, failed: true };
        } catch (err) {
          const message = `Error: ${err instanceof Error ? err.message : String(err)}`;
          lastError = message.slice(0, 1000);
          return { output: message, stop: false, failed: true };
        }
      };

      const work = calls.filter((call) => !CONTROL_TOOLS.has(call.name));
      const control = calls.filter((call) => CONTROL_TOOLS.has(call.name));
      const outputs = new Map<string, string>();
      const outcomes: Array<{ output: string; failed: boolean; errorSignature?: string }> = [];
      let stopLoop = false;
      for (const wave of scheduleToolWaves(work)) {
        if (wave.some((call) => call.name !== "run_script")) {
          setActivity(formatToolActivity(wave));
        }
        const results = await Promise.all(wave.map(async (call) => ({ call, ...await runCall(call) })));
        for (const result of results) {
          outputs.set(result.call.id, result.output);
          outcomes.push({ output: result.output, failed: result.failed, errorSignature: result.errorSignature });
          if (result.stop) stopLoop = true;
        }
      }
      for (const call of control) {
        const result = await runCall(call);
        outputs.set(call.id, result.output);
        outcomes.push({ output: result.output, failed: result.failed, errorSignature: result.errorSignature });
        if (result.stop) {
          stopLoop = true;
          break;
        }
      }
      for (const call of calls) {
        messages.push({ role: "tool", tool_call_id: call.id, name: call.name, content: outputs.get(call.id) ?? "" });
      }

      const failure = outcomes.find((outcome) => outcome.failed);
      turnTrace = [...turnTrace, formatTurnTrace(session.turns_used + turnsThisRun, calls, failure?.output ?? null)].slice(-40);
      db.query("UPDATE l1_sessions SET turns_used = ?, turn_trace = ?, changed_files_json = ?, updated_at = ? WHERE id = ?").run(
        session.turns_used + turnsThisRun,
        JSON.stringify(turnTrace),
        JSON.stringify([...changedFilesSet]),
        new Date().toISOString(),
        session.id,
      );

      for (const outcome of outcomes) {
        if (outcome.failed) {
          const signature = outcome.errorSignature ?? outcome.output.slice(0, 200);
          sameErrorStreak = signature === sameErrorSignature ? sameErrorStreak + 1 : 1;
          sameErrorSignature = signature;
          failureStreak += 1;
        } else {
          sameErrorSignature = "";
          sameErrorStreak = 0;
          failureStreak = 0;
        }
      }
      exploreStreak = countsAsExplore(calls) ? exploreStreak + 1 : 0;
      unverifiedEditTurns = hasUnverifiedEdit ? unverifiedEditTurns + 1 : 0;
      if (declaredScripts.length > 1 && someScriptPassedInCycle && !checksAreGreen(progress, declaredScripts)) {
        partialCheckTurns += 1;
      } else if (checksAreGreen(progress, declaredScripts)) {
        partialCheckTurns = 0;
        someScriptPassedInCycle = false;
        ranScriptsInCycle.clear();
      }
      progress.unverified_edit_turns = unverifiedEditTurns;
      progress.reasoning_effort = activeReasoningEffort;
      const loopDecision = stopLoop ? null : loopDetector.observe(semanticTurnSignature(calls, outputs));
      const greenDecision = stopLoop ? null : postGreenDecision(progress, turnNumber, declaredScripts);
      const nudgeDecision = loopDecision?.action === "nudge"
        ? loopDecision
        : greenDecision?.action === "nudge"
          ? greenDecision
          : null;
      if (nudgeDecision) markProgressNudge(progress, turnNumber, nudgeDecision.reason);
      else if (greenDecision) progress.stall_reason = greenDecision.reason;
      else if (loopDecision) progress.stall_reason = loopDecision.reason;
      flushProgress();

      if (sessionController.signal.aborted) {
        finalStatus = "cancelled";
        summary = "Worker cancelled by frontier.";
        lastError = summary;
        break;
      }
      if (stopLoop) break;

      const shouldHardStopPostGreen = greenDecision?.action === "stop"
        || (loopDecision?.action === "stop" && checksAreGreen(progress, declaredScripts));
      if (shouldHardStopPostGreen) {
        const stopReason = greenDecision?.action === "stop" ? greenDecision.reason : loopDecision!.reason;
        const turnsPast = progress.green_window_turn !== null ? Math.max(0, turnNumber - progress.green_window_turn) : 0;
        const passed = acceptanceCommands.length ? await verify() : true;
        if (sessionController.signal.aborted) {
          finalStatus = "cancelled";
          summary = "Worker cancelled by frontier.";
          lastError = summary;
          break;
        }
        if (passed) {
          finalStatus = "needs_review";
          summary = `Stopped automatically by ${stopReason} guard (${turnsPast} turn(s) after all declared scripts passed).${checks.length ? ` All ${checks.length} acceptance command(s) passed.` : ""} Patch is ready for review; steer this worker if any requirement was missed.`;
          break;
        }
        lastError = `Acceptance checks failed:\n${verifyOutput}`.slice(0, 1000);
        blocker = `Post-green guard (${stopReason}) stopped over-polishing, but acceptance checks failed:\n${verifyOutput.slice(0, 500)}`;
        finalStatus = "needs_guidance";
        questionForMaster = `${blocker} Every change already made stays in the worktree; steer this worker to fix and finish.`;
        summary = blocker;
        break;
      }

      const guides = buildTurnGuides({
        turnNumber,
        turnsThisRun,
        turnBudget,
        nudgeDecision,
        progress,
        declaredScripts,
        wroteFiles,
        exploreStreak,
        autoResumesUsed,
        hasPrefetch: Boolean(prefetchedCompleteFiles && prefetchedCompleteFiles.size > 0),
        failedCheckStreak,
        unverifiedEditTurns,
        unverifiedEditCount,
        partialCheckTurns,
        activeOwned: ownedPathsForSession(db, session.id, fanout?.ownedPaths),
      });
      if (guides.messages.length) {
        flushProgress();
        for (const content of guides.messages) messages.push({ role: "user", content });
      }
      const staleScripts = guides.staleScripts;
      const unverifiedStopAt = guides.unverifiedStopAt;

      const symptom = stopSymptom({
        sameErrorStreak,
        sameErrorSignature,
        verifyErrorStreak,
        verifyErrorSignature,
        coarseVerifyStreak,
        coarseVerifySignature: coarseVerifySignatureVal,
        failedCheckStreak,
        postGreenFailedChecks: progress.post_green_failed_checks ?? 0,
        greenCheckpointRef: progress.green_checkpoint_ref ?? null,
        outOfScopeDiagStreak,
        outOfScopePaths,
        failureStreak,
        exploreStreak,
        wroteFiles,
        lastFailure: outcomes.findLast((item) => item.failed)?.output ?? "",
        exploreStopTurns: autoResumesUsed > 0 ? POST_RESUME_EXPLORE_STOP_TURNS : undefined,
        unverifiedEditTurns,
        unverifiedEditCount,
        unverifiedEditStopTurns: unverifiedStopAt,
        declaredScripts,
        partialCheckTurns,
        staleScripts,
      });
      if (symptom) {
        const bypassAutoResume = outOfScopeDiagStreak >= OUT_OF_SCOPE_DIAG_STOP
          || (progress.post_green_failed_checks ?? 0) >= POST_GREEN_REGRESSION_STOP
          || unverifiedEditTurns >= unverifiedStopAt
          || partialCheckTurns >= PARTIAL_CHECK_STOP_TURNS;
        const autoResumeLimit = fanout?.autoResume ?? 0;
        if (!bypassAutoResume && autoResumesUsed < autoResumeLimit && turnsThisRun < turnBudget) {
          autoResumesUsed += 1;
          exploreStreak = 0;
          failureStreak = 0;
          sameErrorStreak = 0;
          sameErrorSignature = "";
          verifyErrorStreak = 0;
          verifyErrorSignature = "";
          messages.push({
            role: "user",
            content: wroteFiles
              ? `Auto-resume (${autoResumesUsed}/${autoResumeLimit}): ${symptom} STOP repeating the same read/failure loop. Run a declared verification script, make a concrete new edit, or call ask_master if you are blocked.`
              : `Auto-resume (${autoResumesUsed}/${autoResumeLimit}): ${symptom} STOP reading or searching immediately. Make your first write_file or edit_file call on this very turn, or call ask_master if you are blocked.`,
          });
          continue;
        }
        blocker = symptom;
        finalStatus = "needs_guidance";
        questionForMaster = `${symptom} Every change already made stays in the worktree; steer this worker to continue from there.`;
        summary = symptom;
        lastError = symptom.slice(0, 1_000);
        break;
      }
    }
  return {
    turnsThisRun, totalIn, totalOut, totalLatency, finalStatus, summary, questionForMaster,
    verifyOutput, checks, lastError, blocker, sameErrorSignature, sameErrorStreak,
    verifyErrorSignature, verifyErrorStreak, failureStreak, exploreStreak, autoResumesUsed,
    activeReasoningEffort, wroteFiles, turnTrace,
  };
}
