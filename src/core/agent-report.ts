import { checkedCommands, everyCheckPassed } from "./agent-guards.ts";
import type { L1SessionRecord } from "./db.ts";
import type { VerificationCheck } from "./verification.ts";

export interface FinalState {
  status: L1SessionRecord["status"];
  summary: string;
  blocker: string | null;
  questionForMaster: string | undefined;
  lastError: string | null;
}

export interface FinalStateInput extends FinalState {
  checks: VerificationCheck[];
  scriptChecks: VerificationCheck[];
  turnBudget: number;
  turnsThisRun: number;
  fanout: boolean;
}

export function settleFinalState(input: FinalStateInput): FinalState & { uncertainties: string[] } {
  let { status, summary, blocker, questionForMaster, lastError } = input;
  const ranChecks = [...input.scriptChecks, ...input.checks];
  const exhausted = input.turnsThisRun >= input.turnBudget && !blocker && status === "failed";

  if (exhausted && everyCheckPassed(ranChecks)) {
    const budget = `Reached the turn budget (${input.turnBudget} turns) after every check it ran passed (${checkedCommands(ranChecks)}); it never called finish_task, so the work stops for review.`;
    lastError = budget.slice(0, 1_000);
    status = "needs_review";
    summary = `${budget} Every change it made stays in the worktree.`;
  } else if (exhausted) {
    const budget = `Reached the turn budget (${input.turnBudget} turns) without completing verification.`;
    lastError = lastError ?? budget;
    if (input.fanout) {
      blocker = `${budget} Every change it made stays in the worktree; steer this worker with extra_turns to continue from there.`;
      status = "needs_guidance";
      questionForMaster = blocker;
      summary = `${summary ? `${summary} ` : ""}${blocker}`;
    } else if (!summary) {
      summary = budget;
    }
  } else if (status === "failed" && !summary) {
    summary = `Reached turn budget (${input.turnBudget} turns) without completing verification.`;
    lastError = lastError ?? summary;
  }

  const uncertainties: string[] = [];
  if (status === "needs_review" && !ranChecks.some((check) => check.exit_code === 0)) {
    uncertainties.push("No acceptance command passed; correctness has not been established by this worker.");
  }
  if (questionForMaster) uncertainties.push(questionForMaster);
  if ((status === "failed" || status === "cancelled") && lastError) uncertainties.push(lastError);

  return { status, summary, blocker, questionForMaster, lastError, uncertainties };
}
