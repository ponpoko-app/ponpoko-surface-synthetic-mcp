import { basename } from "node:path";

const EXPLORE_TOOLS = new Set(["read_file", "list_files", "search_text"]);

export function countsAsExplore(calls: Array<{ name: string }>): boolean {
  return calls.length > 0 && calls.every((call) => EXPLORE_TOOLS.has(call.name));
}

export interface StopCounters {
  sameErrorStreak: number;
  sameErrorSignature: string;
  verifyErrorStreak?: number;
  verifyErrorSignature?: string;
  coarseVerifyStreak?: number;
  coarseVerifySignature?: string;
  failedCheckStreak?: number;
  postGreenFailedChecks?: number;
  greenCheckpointRef?: string | null;
  outOfScopeDiagStreak?: number;
  outOfScopePaths?: string[];
  failureStreak: number;
  exploreStreak: number;
  lastFailure: string;
  wroteFiles: boolean;
  exploreStopTurns?: number;
  unverifiedEditTurns?: number;
  unverifiedEditCount?: number;
  unverifiedEditStopTurns?: number;
  declaredScripts?: string[];
  partialCheckTurns?: number;
  staleScripts?: string[];
}

interface CheckOutcome {
  command: string;
  exit_code: number | null;
}

export function lastCheckResults(checks: CheckOutcome[]): CheckOutcome[] {
  const last = new Map<string, CheckOutcome>();
  for (const check of checks) last.set(check.command, check);
  return [...last.values()];
}

export function everyCheckPassed(checks: CheckOutcome[]): boolean {
  const last = lastCheckResults(checks);
  return last.length > 0 && last.every((check) => check.exit_code === 0);
}

export function checkedCommands(checks: CheckOutcome[]): string {
  return lastCheckResults(checks).map((check) => check.command).join(", ");
}

export const PREFETCH_EXPLORE_NUDGE_TURNS = 3;
export const EXPLORE_NUDGE_TURNS = 5;
export const EXPLORE_STOP_TURNS = 8;
export const POST_RESUME_EXPLORE_STOP_TURNS = 3;
export const POST_WRITE_EXPLORE_NUDGE_TURNS = 6;
export const POST_WRITE_EXPLORE_STOP_TURNS = 11;
export const REPEAT_VERIFY_ERROR_STOP = 3;
export const REPEAT_COARSE_VERIFY_STOP = 5;
export const CONSECUTIVE_FAILED_CHECKS_NUDGE = 5;
export const CONSECUTIVE_FAILED_CHECKS_STOP = 8;
export const POST_GREEN_REGRESSION_STOP = 3;
export const OUT_OF_SCOPE_DIAG_STOP = 2;

export const UNVERIFIED_EDIT_NUDGE_TURNS = 8;
export const UNVERIFIED_EDIT_WARN_TURNS = 12;
export const UNVERIFIED_EDIT_STOP_TURNS = 15;
export const NO_SCRIPTS_UNVERIFIED_EDIT_NUDGE_TURNS = 12;
export const NO_SCRIPTS_UNVERIFIED_EDIT_WARN_TURNS = 16;
export const NO_SCRIPTS_UNVERIFIED_EDIT_STOP_TURNS = 20;
export const PARTIAL_CHECK_NUDGE_TURNS = 12;
export const PARTIAL_CHECK_WARN_TURNS = 16;
export const PARTIAL_CHECK_STOP_TURNS = 20;

export const SYNTAX_ERROR_STEP_UP_STREAK = 2;
export const DELIMITER_IMBALANCE_STEP_UP_STREAK = 2;
export const UNVERIFIED_EDITS_STEP_UP_LOW = 8;
export const UNVERIFIED_EDITS_STEP_UP_MEDIUM = 14;
export const FAILED_CHECKS_STEP_UP_LOW = 3;
export const FAILED_CHECKS_STEP_UP_MEDIUM = 5;

export const SAME_FILE_CHURN_NOTICE_EDITS = 6;
export const BLOAT_MIN_INITIAL_LINES = 80;
export const BLOAT_GROWTH_RATIO = 1.8;
export const BLOAT_MIN_ADDED_LINES = 150;
export const BLOAT_MIN_EDITS = 5;

export function hasSyntaxErrorOutput(output: string): boolean {
  return /\berror\s+TS(?:10\d\d|11\d\d|1434|1472|1700[28])\b/.test(output)
    || /\b(?:SyntaxError|IndentationError|TabError):/.test(output)
    || /\bUnexpected token\b/i.test(output)
    || /\bUnterminated (?:string|template|comment)\b/i.test(output)
    || /\berror:\s*(?:unexpected closing delimiter|this file contains an unclosed delimiter|mismatched closing delimiter|expected one of|expected item)\b/i.test(output)
    || /\bsyntax error:/i.test(output);
}

export function normalizeVerifyErrorSignature(label: string, output: string): string {
  const cleaned = output
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/\blog=\S+/g, "")
    .replace(/synthetic-mcp-worktrees[\\/][A-Za-z0-9_-]+/g, "<worktree>")
    .replace(/:\d+:\d+/g, ":<line>:<col>")
    .replace(/:(\d+)\b/g, ":<line>")
    .replace(/\bline \d+\b/gi, "line <n>")
    .replace(/due to \d+ previous errors?/gi, "due to <n> previous errors")
    .replace(/Found \d+ errors?/gi, "Found <n> errors")
    .replace(/\b\d+ (passed|failed|ignored|filtered out|errors?|warnings?)\b/gi, "<n> $1")
    .replace(/\b0x[0-9a-fA-F]+\b/g, "<hex>")
    .replace(/\b\d+(?:\.\d+)?(?:ms|s)\b/g, "<time>")
    .replace(/\s+/g, " ")
    .trim();
  return `${label}: ${cleaned}`.slice(0, 220);
}

export function coarseVerifySignature(label: string, exitCode: number, failingFiles: string[]): string {
  if (!failingFiles.length) return "";
  return `${label}:exit=${exitCode}:${failingFiles.slice(0, 6).join(",")}`;
}

export function formatToolActivity(calls: Array<{ name: string; args: Record<string, unknown> }>): string {
  if (!calls.length) return "";
  const describe = (call: { name: string; args: Record<string, unknown> }) => {
    const rawPath = typeof call.args.path === "string" ? call.args.path.trim() : "";
    const shortPath = rawPath ? basename(rawPath) || rawPath : ".";
    if (call.name === "edit_file") return `editing ${shortPath}`;
    if (call.name === "write_file") return `writing ${shortPath}`;
    if (call.name === "read_file") return `reading ${shortPath}`;
    if (call.name === "list_files") return `listing ${rawPath || "."}`;
    if (call.name === "search_text") return `searching "${String(call.args.query ?? "").slice(0, 32)}"`;
    if (call.name === "run_script") return `running_script: ${String(call.args.script ?? "").slice(0, 48)}`;
    return call.name;
  };
  return calls.slice(0, 3).map(describe).join(", ").slice(0, 160);
}

export function stopSymptom(counters: StopCounters): string | null {
  if ((counters.outOfScopeDiagStreak ?? 0) >= OUT_OF_SCOPE_DIAG_STOP && counters.outOfScopePaths?.length) {
    const paths = counters.outOfScopePaths.slice(0, 8);
    return `Failing check repeatedly references files outside owned_paths (${paths.join(", ")}). Call steer with allow_paths: ${JSON.stringify(paths)} to unblock.`;
  }
  if ((counters.postGreenFailedChecks ?? 0) >= POST_GREEN_REGRESSION_STOP) {
    const refNote = counters.greenCheckpointRef ? ` (green checkpoint: ${counters.greenCheckpointRef})` : "";
    return `Post-green regression: checks failed ${counters.postGreenFailedChecks} consecutive times after previously passing${refNote}.`;
  }
  if ((counters.verifyErrorStreak ?? 0) >= REPEAT_VERIFY_ERROR_STOP) {
    const sig = (counters.verifyErrorSignature ?? counters.lastFailure).replace(/\s+/g, " ").trim();
    return `Verification failed with the same error ${counters.verifyErrorStreak} times: ${sig}`;
  }
  if ((counters.coarseVerifyStreak ?? 0) >= REPEAT_COARSE_VERIFY_STOP) {
    const sig = (counters.coarseVerifySignature ?? counters.lastFailure).replace(/\s+/g, " ").trim();
    return `Verification failed ${counters.coarseVerifyStreak} times in a row on the same file(s): ${sig}`;
  }
  if ((counters.failedCheckStreak ?? 0) >= CONSECUTIVE_FAILED_CHECKS_STOP) {
    return `${counters.failedCheckStreak} consecutive failing checks without a passing check. Last failure: ${counters.lastFailure.slice(0, 300)}`;
  }
  if (counters.sameErrorStreak >= 2) {
    return `The same error repeated ${counters.sameErrorStreak} times in a row: ${counters.sameErrorSignature.replace(/\s+/g, " ").trim()}`;
  }
  if (counters.failureStreak >= 3) {
    return `${counters.failureStreak} consecutive tool or check failures without a success. Last failure: ${counters.lastFailure.slice(0, 300)}`;
  }
  const unverifiedLimit = counters.unverifiedEditStopTurns ?? UNVERIFIED_EDIT_STOP_TURNS;
  if ((counters.unverifiedEditTurns ?? 0) >= unverifiedLimit) {
    if (counters.declaredScripts?.length) {
      return `${counters.unverifiedEditTurns} turns (${counters.unverifiedEditCount ?? 0} edit(s)) spent editing without running any declared verification script (${counters.declaredScripts.join(", ")}).`;
    }
    return `${counters.unverifiedEditTurns} turns (${counters.unverifiedEditCount ?? 0} edit(s)) spent editing without verifying or finishing.`;
  }
  if ((counters.partialCheckTurns ?? 0) >= PARTIAL_CHECK_STOP_TURNS && counters.staleScripts?.length) {
    return `${counters.partialCheckTurns} turns spent editing and running partial checks without running remaining declared script(s): ${counters.staleScripts.join(", ")}.`;
  }
  const exploreLimit = counters.exploreStopTurns ?? EXPLORE_STOP_TURNS;
  if (counters.exploreStreak >= exploreLimit && !counters.wroteFiles) {
    return `${counters.exploreStreak} turns spent reading and listing files without writing any file.`;
  }
  if (counters.exploreStreak >= POST_WRITE_EXPLORE_STOP_TURNS && counters.wroteFiles) {
    return `${counters.exploreStreak} consecutive read-only turns without editing any file or running a check.`;
  }
  return null;
}

export function semanticTurnSignature(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>, outputs: Map<string, string>): string {
  const events = calls.map((call) => ({
    name: call.name,
    args: call.args,
    output: outputs.get(call.id) ?? "",
  }));
  return normalizeVerifyErrorSignature("turn", JSON.stringify(events));
}

export function formatTurnTrace(turn: number, calls: Array<{ name: string; args: Record<string, unknown> }>, failure: string | null): string {
  const steps = calls.map((call) => {
    const target = call.args.path ?? call.args.script ?? call.args.query ?? "";
    return target ? `${call.name} ${String(target).slice(0, 60)}` : call.name;
  }).join(", ");
  const suffix = failure ? ` -> failed: ${failure.replace(/\s+/g, " ").slice(0, 120)}` : "";
  return `T${turn}: ${steps}${suffix}`.slice(0, 200);
}

const TEST_FILE_RE = /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|[^/]+_test\.[a-z]+)$/i;
const SOURCE_READ_RE = /\b(?:readFileSync|Bun\.file\s*\([^)]*\)\.text)\b/;
const SOURCE_EXT_RE = /["'`][^"'`]*\.(?:tsx?|jsx?|rs)["'`]/;
const STRING_ASSERT_RE = /\.(?:not\.)?(?:toContain|toMatch)\s*\(/;
const GLOBAL_MUTATION_RE = /(?:\.setState\s*\(|\bspyOn\s*\(|\bmock\.module\s*\(|\b(?:localStorage|sessionStorage)\.setItem\s*\(|\bprocess\.env\.[A-Za-z0-9_]+\s*=)/;
const CLEANUP_HOOK_RE = /\b(?:afterEach|beforeEach|afterAll)\s*\(|\bfinally\s*\{/;

export function lintTestFileQuality(relPath: string, content: string): string[] {
  const norm = relPath.trim().replace(/\\/g, "/");
  if (!TEST_FILE_RE.test(norm)) return [];
  const warnings: string[] = [];
  if (SOURCE_READ_RE.test(content) && SOURCE_EXT_RE.test(content) && STRING_ASSERT_RE.test(content)) {
    warnings.push("Detected source-file string matching in test. Test runtime behavior, rendered output, or public APIs instead of grepping source code.");
  }
  if (GLOBAL_MUTATION_RE.test(content) && !CLEANUP_HOOK_RE.test(content)) {
    warnings.push("Test mutates shared/global state (store, mocks, storage, or process.env) without afterEach/beforeEach/finally cleanup. Reset state so the full test suite stays isolated.");
  }
  return warnings;
}
