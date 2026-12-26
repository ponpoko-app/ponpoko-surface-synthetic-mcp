import { passingChecksAtRevision, staleScriptsAtRevision, type WorkerProgress } from "./agent-progress.ts";
import {
  CONSECUTIVE_FAILED_CHECKS_NUDGE,
  EXPLORE_NUDGE_TURNS,
  EXPLORE_STOP_TURNS,
  NO_SCRIPTS_UNVERIFIED_EDIT_NUDGE_TURNS,
  NO_SCRIPTS_UNVERIFIED_EDIT_STOP_TURNS,
  NO_SCRIPTS_UNVERIFIED_EDIT_WARN_TURNS,
  PARTIAL_CHECK_NUDGE_TURNS,
  PARTIAL_CHECK_STOP_TURNS,
  PARTIAL_CHECK_WARN_TURNS,
  POST_RESUME_EXPLORE_STOP_TURNS,
  POST_WRITE_EXPLORE_NUDGE_TURNS,
  POST_WRITE_EXPLORE_STOP_TURNS,
  PREFETCH_EXPLORE_NUDGE_TURNS,
  UNVERIFIED_EDIT_NUDGE_TURNS,
  UNVERIFIED_EDIT_STOP_TURNS,
  UNVERIFIED_EDIT_WARN_TURNS,
} from "./agent-guards.ts";

export interface TurnGuideInput {
  turnNumber: number;
  turnsThisRun: number;
  turnBudget: number;
  nudgeDecision: { reason: string } | null;
  progress: WorkerProgress;
  declaredScripts: string[];
  wroteFiles: boolean;
  exploreStreak: number;
  autoResumesUsed: number;
  hasPrefetch: boolean;
  failedCheckStreak: number;
  unverifiedEditTurns: number;
  unverifiedEditCount: number;
  partialCheckTurns: number;
  activeOwned: string[] | undefined;
}

export interface TurnGuides {
  messages: string[];
  staleScripts: string[];
  unverifiedStopAt: number;
}

export function buildTurnGuides(input: TurnGuideInput): TurnGuides {
  const {
    turnNumber, turnsThisRun, turnBudget, nudgeDecision, progress, declaredScripts,
    wroteFiles, exploreStreak, autoResumesUsed, hasPrefetch, failedCheckStreak,
    unverifiedEditTurns, unverifiedEditCount, partialCheckTurns, activeOwned,
  } = input;
  const messages: string[] = [];

  if (nudgeDecision && turnsThisRun < turnBudget) {
    const coverage = declaredScripts.length
      ? `${passingChecksAtRevision(progress, declaredScripts)}/${declaredScripts.length}`
      : "not declared";
    messages.push(
      nudgeDecision.reason === "post_green_idle"
        ? `Progress monitor (${nudgeDecision.reason}): All declared scripts (${coverage}) ALREADY passed at T${progress.green_turn} and no edits have been made since. STOP re-reading files or re-running passing scripts. Call finish_task on your very next turn (or the harness will stop this job for review).`
        : nudgeDecision.reason === "post_green_overpolish"
          ? `Progress monitor (${nudgeDecision.reason}): All declared scripts already passed at T${progress.green_window_turn} (${turnNumber - (progress.green_window_turn ?? turnNumber)} turns ago; current coverage ${coverage}). STOP polishing or refactoring passing code. Run any needed check once and call finish_task immediately, or the harness will stop this job for review.`
          : `Progress monitor (${nudgeDecision.reason}): You are repeating the same action/observation pattern (script coverage ${coverage}). Do not repeat unchanged reads or checks. Call finish_task if done, make a concrete new edit, or call ask_master if blocked.`,
    );
  }

  const preWriteExploreLimit = autoResumesUsed > 0 ? POST_RESUME_EXPLORE_STOP_TURNS : EXPLORE_STOP_TURNS;
  const preWriteFirstNudge = hasPrefetch ? PREFETCH_EXPLORE_NUDGE_TURNS : EXPLORE_NUDGE_TURNS;
  const preWriteFinalWarning = preWriteExploreLimit - 2;
  if (!wroteFiles && turnsThisRun < turnBudget && (exploreStreak === preWriteFirstNudge || (exploreStreak === preWriteFinalWarning && preWriteFinalWarning > preWriteFirstNudge))) {
    const remaining = Math.max(1, preWriteExploreLimit - exploreStreak);
    const scopeNote = activeOwned?.length ? ` Focus on your owned_paths (${activeOwned.join(", ")}) and stop exploring unrelated files.` : "";
    messages.push(`You have spent ${exploreStreak} turns reading without editing any file (${remaining} read-only turn(s) before the harness stops this job).${scopeNote} Begin writing your planned edits on your next turn.`);
  } else if (wroteFiles && turnsThisRun < turnBudget && (exploreStreak === POST_WRITE_EXPLORE_NUDGE_TURNS || exploreStreak === POST_WRITE_EXPLORE_STOP_TURNS - 2)) {
    const remaining = Math.max(1, POST_WRITE_EXPLORE_STOP_TURNS - exploreStreak);
    messages.push(`You have spent ${exploreStreak} consecutive read-only turns since your last edit or check (${remaining} turn(s) before the harness stops this job). Stop reading and make your next edit, run a declared script, or call finish_task.`);
  }

  if (failedCheckStreak === CONSECUTIVE_FAILED_CHECKS_NUDGE && turnsThisRun < turnBudget) {
    messages.push(`Progress monitor: ${failedCheckStreak} consecutive failing checks without a pass. Stop incremental guesswork — read the full error head+tail, rewrite any corrupted block cleanly, or call ask_master if blocked.`);
  }

  const unverifiedNudgeAt = declaredScripts.length > 0 ? UNVERIFIED_EDIT_NUDGE_TURNS : NO_SCRIPTS_UNVERIFIED_EDIT_NUDGE_TURNS;
  const unverifiedWarnAt = declaredScripts.length > 0 ? UNVERIFIED_EDIT_WARN_TURNS : NO_SCRIPTS_UNVERIFIED_EDIT_WARN_TURNS;
  const unverifiedStopAt = declaredScripts.length > 0 ? UNVERIFIED_EDIT_STOP_TURNS : NO_SCRIPTS_UNVERIFIED_EDIT_STOP_TURNS;
  if (turnsThisRun < turnBudget && (unverifiedEditTurns === unverifiedNudgeAt || unverifiedEditTurns === unverifiedWarnAt)) {
    const remaining = Math.max(1, unverifiedStopAt - unverifiedEditTurns);
    progress.stall_reason = "unverified_edit_streak";
    messages.push(
      declaredScripts.length > 0
        ? `Progress monitor (unverified_edit_streak): You have spent ${unverifiedEditTurns} turns (${unverifiedEditCount} edit(s)) editing without running any declared script (${declaredScripts.join(", ")}). STOP editing and call run_script on your very next turn to verify your changes (${remaining} turn(s) before the harness stops this job).`
        : `Progress monitor (unverified_edit_streak): You have spent ${unverifiedEditTurns} turns (${unverifiedEditCount} edit(s)) editing without verifying or calling finish_task (${remaining} turn(s) before the harness stops this job). Call finish_task if done or ask_master if blocked.`,
    );
  }

  const staleScripts = declaredScripts.length > 1 && progress.edit_revision > 0
    ? staleScriptsAtRevision(progress, declaredScripts)
    : [];
  if (turnsThisRun < turnBudget && staleScripts.length > 0 && (partialCheckTurns === PARTIAL_CHECK_NUDGE_TURNS || partialCheckTurns === PARTIAL_CHECK_WARN_TURNS)) {
    const remainingTurns = Math.max(1, PARTIAL_CHECK_STOP_TURNS - partialCheckTurns);
    progress.stall_reason = "stale_scripts";
    messages.push(`Progress monitor (stale_scripts): You have spent ${partialCheckTurns} turns editing and running partial checks without running remaining declared script(s): ${staleScripts.join(", ")}. Run ${staleScripts[0]} on your next turn (${remainingTurns} turn(s) before the harness stops this job).`);
  }

  return { messages, staleScripts, unverifiedStopAt };
}
