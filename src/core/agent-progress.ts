export const POST_GREEN_IDLE_NUDGE_TURNS = 2;
export const POST_GREEN_IDLE_STOP_TURNS = 5;
export const POST_GREEN_OVERPOLISH_NUDGE_TURNS = 5;
export const POST_GREEN_OVERPOLISH_STOP_TURNS = 8;
export const POST_GREEN_OVERPOLISH_HARD_CAP_TURNS = 10;
export const POST_GREEN_RENUDGE_INTERVAL = 2;

export interface ProgressCheck {
  script: string;
  command: string;
  exit_code: number;
  revision: number;
  turn: number;
  log_path?: string;
  timed_out?: boolean;
}

export interface WorkerProgress {
  edit_revision: number;
  last_edit_turn: number | null;
  last_check_turn?: number | null;
  unverified_edit_turns?: number;
  reasoning_effort?: "none" | "low" | "medium" | "high";
  net_lines_delta?: number;
  largest_growth_file?: string | null;
  first_green_turn: number | null;
  green_window_turn: number | null;
  green_turn: number | null;
  post_green_edits: number;
  post_green_failed_checks?: number;
  green_checkpoint_ref?: string | null;
  checks_by_script: Record<string, ProgressCheck>;
  last_check: ProgressCheck | null;
  stall_reason: string | null;
  last_nudge_turn: number | null;
}

export interface ProgressDecision {
  action: "nudge" | "stop";
  reason: "post_green_idle" | "post_green_overpolish" | "repeated_action_observation" | "alternating_action_observation";
}

export interface ScriptCheckInput {
  command: string;
  exit_code: number;
  log_path?: string;
  timed_out?: boolean;
}

export function createWorkerProgress(raw?: string | null): WorkerProgress {
  if (!raw) return emptyWorkerProgress();
  try {
    const value = JSON.parse(raw) as Partial<WorkerProgress>;
    const firstGreen = nullableNonnegativeInt(value.first_green_turn);
    const lastCheck = sanitizeCheck(value.last_check);
    const effort = value.reasoning_effort === "none" || value.reasoning_effort === "low" || value.reasoning_effort === "medium" || value.reasoning_effort === "high"
      ? value.reasoning_effort
      : undefined;
    return {
      edit_revision: nonnegativeInt(value.edit_revision),
      last_edit_turn: nullableNonnegativeInt(value.last_edit_turn),
      last_check_turn: value.last_check_turn === undefined ? (lastCheck?.turn ?? null) : nullableNonnegativeInt(value.last_check_turn),
      unverified_edit_turns: nonnegativeInt(value.unverified_edit_turns),
      ...(effort ? { reasoning_effort: effort } : {}),
      ...(typeof value.net_lines_delta === "number" && Number.isFinite(value.net_lines_delta) ? { net_lines_delta: Math.trunc(value.net_lines_delta) } : {}),
      ...(typeof value.largest_growth_file === "string" ? { largest_growth_file: value.largest_growth_file } : {}),
      first_green_turn: firstGreen,
      green_window_turn: value.green_window_turn === undefined ? firstGreen : nullableNonnegativeInt(value.green_window_turn),
      green_turn: nullableNonnegativeInt(value.green_turn),
      post_green_edits: nonnegativeInt(value.post_green_edits),
      post_green_failed_checks: nonnegativeInt(value.post_green_failed_checks),
      green_checkpoint_ref: typeof value.green_checkpoint_ref === "string" ? value.green_checkpoint_ref : null,
      checks_by_script: sanitizeChecks(value.checks_by_script),
      last_check: lastCheck,
      stall_reason: typeof value.stall_reason === "string" ? value.stall_reason : null,
      last_nudge_turn: nullableNonnegativeInt(value.last_nudge_turn),
    };
  } catch {
    return emptyWorkerProgress();
  }
}

function emptyWorkerProgress(): WorkerProgress {
  return {
    edit_revision: 0,
    last_edit_turn: null,
    last_check_turn: null,
    unverified_edit_turns: 0,
    first_green_turn: null,
    green_window_turn: null,
    green_turn: null,
    post_green_edits: 0,
    post_green_failed_checks: 0,
    green_checkpoint_ref: null,
    checks_by_script: {},
    last_check: null,
    stall_reason: null,
    last_nudge_turn: null,
  };
}

function nonnegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

function nullableNonnegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

function sanitizeCheck(value: unknown): ProgressCheck | null {
  if (!value || typeof value !== "object") return null;
  const check = value as Partial<ProgressCheck>;
  if (typeof check.script !== "string" || typeof check.command !== "string") return null;
  return {
    script: check.script,
    command: check.command,
    exit_code: typeof check.exit_code === "number" ? Math.trunc(check.exit_code) : 1,
    revision: nonnegativeInt(check.revision),
    turn: nonnegativeInt(check.turn),
    ...(typeof check.log_path === "string" ? { log_path: check.log_path } : {}),
    ...(typeof check.timed_out === "boolean" ? { timed_out: check.timed_out } : {}),
  };
}

function sanitizeChecks(value: unknown): Record<string, ProgressCheck> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const checks: Record<string, ProgressCheck> = {};
  for (const [name, raw] of Object.entries(value)) {
    const check = sanitizeCheck(raw);
    if (check && check.script === name) checks[name] = check;
  }
  return checks;
}

export function recordActualEdit(progress: WorkerProgress, turn: number): void {
  progress.edit_revision += 1;
  progress.last_edit_turn = turn;
  progress.green_turn = null;
  if (progress.green_window_turn !== null) {
    progress.post_green_edits += 1;
  } else {
    progress.last_nudge_turn = null;
    progress.stall_reason = null;
  }
}

export function resetProgressForSteer(progress: WorkerProgress): void {
  progress.green_window_turn = null;
  progress.post_green_edits = 0;
  progress.post_green_failed_checks = 0;
  progress.unverified_edit_turns = 0;
  progress.last_nudge_turn = null;
  progress.stall_reason = null;
}

export function recordCheckTurn(progress: WorkerProgress, turn: number): void {
  progress.last_check_turn = turn;
  progress.unverified_edit_turns = 0;
}

export function recordScriptProgress(
  progress: WorkerProgress,
  script: string,
  check: ScriptCheckInput,
  turn: number,
  declaredScripts: string[],
): void {
  const wasGreen = checksAreGreen(progress, declaredScripts);
  const current: ProgressCheck = {
    script,
    command: check.command,
    exit_code: check.exit_code,
    revision: progress.edit_revision,
    turn,
    ...(check.log_path ? { log_path: check.log_path } : {}),
    ...(check.timed_out !== undefined ? { timed_out: check.timed_out } : {}),
  };
  progress.checks_by_script[script] = current;
  progress.last_check = current;
  progress.last_check_turn = turn;
  progress.unverified_edit_turns = 0;
  const green = checksAreGreen(progress, declaredScripts);
  if (!green) progress.green_turn = null;
  else if (!wasGreen || progress.green_turn === null) progress.green_turn = turn;
  if (green) {
    progress.post_green_failed_checks = 0;
    if (progress.first_green_turn === null) progress.first_green_turn = turn;
    if (progress.green_window_turn === null) progress.green_window_turn = turn;
  } else if (check.exit_code !== 0 && progress.first_green_turn !== null && progress.green_window_turn !== null) {
    progress.post_green_failed_checks = (progress.post_green_failed_checks ?? 0) + 1;
  }
}

export function passingChecksAtRevision(progress: WorkerProgress, declaredScripts: string[]): number {
  return declaredScripts.filter((name) => {
    const check = progress.checks_by_script[name];
    return check?.revision === progress.edit_revision && check.exit_code === 0;
  }).length;
}

export function staleScriptsAtRevision(progress: WorkerProgress, declaredScripts: string[]): string[] {
  return declaredScripts.filter((name) => {
    const check = progress.checks_by_script[name];
    return !(check?.revision === progress.edit_revision && check.exit_code === 0);
  });
}

export function checksAreGreen(progress: WorkerProgress, declaredScripts: string[]): boolean {
  return declaredScripts.length > 0 && passingChecksAtRevision(progress, declaredScripts) === declaredScripts.length;
}

export function postGreenDecision(
  progress: WorkerProgress,
  turn: number,
  declaredScripts: string[],
): ProgressDecision | null {
  if (!declaredScripts.length || progress.last_edit_turn === null || progress.green_window_turn === null) return null;
  const green = checksAreGreen(progress, declaredScripts);
  const turnsSinceGreen = green && progress.green_turn !== null ? turn - progress.green_turn : null;
  const turnsSinceWindowGreen = turn - progress.green_window_turn;

  if (green && turnsSinceGreen !== null && turnsSinceGreen >= POST_GREEN_IDLE_STOP_TURNS) {
    return { action: "stop", reason: "post_green_idle" };
  }
  if (green && turnsSinceWindowGreen >= POST_GREEN_OVERPOLISH_STOP_TURNS) {
    return { action: "stop", reason: "post_green_overpolish" };
  }
  if (turnsSinceWindowGreen >= POST_GREEN_OVERPOLISH_HARD_CAP_TURNS) {
    return { action: "stop", reason: "post_green_overpolish" };
  }

  const canNudge = progress.last_nudge_turn === null || turn - progress.last_nudge_turn >= POST_GREEN_RENUDGE_INTERVAL;
  if (!canNudge) return null;

  if (green && turnsSinceGreen !== null && turnsSinceGreen >= POST_GREEN_IDLE_NUDGE_TURNS) {
    return { action: "nudge", reason: "post_green_idle" };
  }
  if (turnsSinceWindowGreen >= POST_GREEN_OVERPOLISH_NUDGE_TURNS) {
    return { action: "nudge", reason: "post_green_overpolish" };
  }
  return null;
}

export function postGreenStall(
  progress: WorkerProgress,
  turn: number,
  declaredScripts: string[],
): "post_green_idle" | "post_green_overpolish" | null {
  const decision = postGreenDecision(progress, turn, declaredScripts);
  return decision?.reason === "post_green_idle" || decision?.reason === "post_green_overpolish" ? decision.reason : null;
}

export function markProgressNudge(progress: WorkerProgress, turn: number, reason: string): void {
  progress.last_nudge_turn = turn;
  progress.stall_reason = reason;
}

export function summarizeWorkerProgress(progress: WorkerProgress, turn: number, declaredScripts: string[]) {
  const green = checksAreGreen(progress, declaredScripts);
  const turnsSinceGreen = green && progress.green_turn !== null ? Math.max(0, turn - progress.green_turn) : null;
  const turnsSinceFirstGreen = progress.first_green_turn === null ? null : Math.max(0, turn - progress.first_green_turn);
  const lastCheckTurn = progress.last_check_turn ?? progress.last_check?.turn ?? null;
  const turnsSinceCheck = lastCheckTurn !== null ? Math.max(0, turn - lastCheckTurn) : (turn > 0 ? turn : null);
  const staleScripts = declaredScripts.length > 1 && progress.edit_revision > 0
    ? staleScriptsAtRevision(progress, declaredScripts)
    : [];
  return {
    edit_revision: progress.edit_revision,
    last_edit_turn: progress.last_edit_turn,
    turns_since_edit: progress.last_edit_turn === null ? null : Math.max(0, turn - progress.last_edit_turn),
    last_check_turn: lastCheckTurn,
    turns_since_check: turnsSinceCheck,
    ...(progress.unverified_edit_turns ? { unverified_edit_turns: progress.unverified_edit_turns } : {}),
    ...(staleScripts.length ? { stale_scripts: staleScripts } : {}),
    ...(progress.edit_revision > 0 && progress.net_lines_delta !== undefined ? { net_lines_delta: progress.net_lines_delta } : {}),
    ...(progress.largest_growth_file ? { largest_growth_file: progress.largest_growth_file } : {}),
    first_green_turn: progress.first_green_turn,
    turns_since_green: turnsSinceGreen,
    turns_since_first_green: turnsSinceFirstGreen,
    ...(progress.post_green_edits > 0 ? { post_green_edits: progress.post_green_edits } : {}),
    ...(progress.green_checkpoint_ref ? { green_checkpoint_ref: progress.green_checkpoint_ref } : {}),
    ...(declaredScripts.length ? { checks_passed_at_rev: `${passingChecksAtRevision(progress, declaredScripts)}/${declaredScripts.length}` } : {}),
    checks_green: green,
    ...(progress.last_check ? { last_check: progress.last_check } : {}),
    ...(progress.stall_reason ? { stall_reason: progress.stall_reason } : {}),
  };
}

export class ObservationLoopDetector {
  private signatures: string[] = [];
  private nudged = false;
  private postNudgeTurns = 0;

  reset(): void {
    this.signatures = [];
    this.nudged = false;
    this.postNudgeTurns = 0;
  }

  observe(signature: string): ProgressDecision | null {
    if (!signature) return null;
    this.signatures.push(signature);
    this.signatures = this.signatures.slice(-8);
    const last = this.signatures;
    let reason: "repeated_action_observation" | "alternating_action_observation" | null = null;
    if (last.length >= 4 && last.slice(-4).every((item) => item === last.at(-1))) {
      reason = "repeated_action_observation";
    } else if (last.length >= 4) {
      const [a, b, c, d] = last.slice(-4);
      if (a === c && b === d && a !== b) reason = "alternating_action_observation";
    }
    if (!reason) return null;
    if (!this.nudged) {
      this.nudged = true;
      this.postNudgeTurns = 0;
      return { action: "nudge", reason };
    }
    this.postNudgeTurns += 1;
    if (this.postNudgeTurns >= 2) {
      return { action: "stop", reason };
    }
    return null;
  }
}
