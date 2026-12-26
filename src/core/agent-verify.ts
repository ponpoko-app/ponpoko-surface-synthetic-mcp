import { SYNTAX_ERROR_STEP_UP_STREAK, hasSyntaxErrorOutput, normalizeVerifyErrorSignature } from "./agent-guards.ts";
import { recordCheckTurn, type WorkerProgress } from "./agent-progress.ts";
import { normalizeAcceptanceCommand, runAcceptanceChecks, type VerificationCheck } from "./verification.ts";

export interface VerifyState {
  checks: VerificationCheck[];
  verifyOutput: string;
  hasUnverifiedEdit: boolean;
  unverifiedEditTurns: number;
  unverifiedEditCount: number;
  editsSinceLastPass: number;
  syntaxErrorStreak: number;
  delimiterImbalanceStreak: number;
  unverifiedEditsByFile: Map<string, number>;
  verifyErrorSignature: string;
  verifyErrorStreak: number;
}

export interface VerifyDeps {
  workdir: string;
  acceptanceCommands: string[];
  timeoutMs: number;
  signal: AbortSignal;
  turnsUsed: number;
  turnsThisRun: number;
  progress: WorkerProgress;
  state: VerifyState;
  setActivity: (label: string) => void;
  stepUp: (reason: string) => void;
}

export function recordVerifyOutcome(state: VerifyState, label: string, passed: boolean, output: string): void {
  if (passed) {
    state.verifyErrorSignature = "";
    state.verifyErrorStreak = 0;
    return;
  }
  const sig = normalizeVerifyErrorSignature(label, output);
  state.verifyErrorStreak = sig === state.verifyErrorSignature ? state.verifyErrorStreak + 1 : 1;
  state.verifyErrorSignature = sig;
}

export async function runVerification(deps: VerifyDeps): Promise<boolean> {
  const { workdir, acceptanceCommands, timeoutMs, signal, turnsUsed, turnsThisRun, progress, state, setActivity, stepUp } = deps;
  const normCmd = (cmd: string) => normalizeAcceptanceCommand(cmd.trim(), workdir).replace(/\s+/g, " ");
  const passingByCmd = new Map<string, { script: string; command: string }>();
  for (const check of Object.values(progress.checks_by_script)) {
    if (check.exit_code === 0 && !check.timed_out && check.revision === progress.edit_revision) {
      passingByCmd.set(normCmd(check.command), { script: check.script, command: check.command });
    }
  }
  const pending: Array<{ index: number; command: string }> = [];
  const combined: Array<VerificationCheck | null> = acceptanceCommands.map((cmd, index) => {
    const matched = passingByCmd.get(normCmd(cmd));
    if (matched) {
      return {
        command: normalizeAcceptanceCommand(cmd, workdir),
        exit_code: 0,
        output: `(reused passing run_script '${matched.script}' at edit revision ${progress.edit_revision})`,
      };
    }
    pending.push({ index, command: cmd });
    return null;
  });
  if (pending.length > 0) {
    setActivity(`running_acceptance (${pending.length})`);
    const result = await runAcceptanceChecks(
      workdir,
      pending.map((p) => p.command),
      timeoutMs,
      signal,
    );
    pending.forEach((item, i) => {
      combined[item.index] = result.checks[i] ?? {
        command: normalizeAcceptanceCommand(item.command, workdir),
        exit_code: 1,
        output: "Acceptance check did not produce a result.",
      };
    });
  }
  state.checks = combined.filter((c): c is VerificationCheck => c !== null);
  state.verifyOutput = state.checks.map((check) => `$ ${check.command}\nexit=${check.exit_code}\n${check.output}`).join("\n\n");
  const passed = state.checks.length > 0 && state.checks.every((check) => check.exit_code === 0);
  recordCheckTurn(progress, turnsUsed + turnsThisRun);
  state.hasUnverifiedEdit = false;
  state.unverifiedEditTurns = 0;
  state.unverifiedEditCount = 0;
  if (passed) {
    state.editsSinceLastPass = 0;
    state.syntaxErrorStreak = 0;
    state.delimiterImbalanceStreak = 0;
    state.unverifiedEditsByFile.clear();
  } else if (hasSyntaxErrorOutput(state.verifyOutput)) {
    state.syntaxErrorStreak += 1;
    if (state.syntaxErrorStreak >= SYNTAX_ERROR_STEP_UP_STREAK) {
      stepUp("Repeated syntax/parse errors in acceptance checks; stepping up reasoning.");
      state.syntaxErrorStreak = 0;
    }
  }
  recordVerifyOutcome(state, "acceptance", passed, state.verifyOutput);
  return passed;
}
