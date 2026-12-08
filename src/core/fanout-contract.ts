import { isAbsolute } from "node:path";
import { MAX_AGENT_TURNS } from "./synthetic.ts";

export interface PayloadIssue {
  path: string;
  expected: string | string[];
  received: unknown;
  fix: string;
}

export class PayloadValidationError extends Error {
  readonly code = "INVALID_PAYLOAD" as const;
  readonly issues: PayloadIssue[];
  readonly example: Record<string, unknown>;

  constructor(issues: PayloadIssue[], example = minimalExample()) {
    super(issues[0]?.fix ?? "Invalid fan-out payload.");
    this.name = "PayloadValidationError";
    this.issues = issues.slice(0, 3);
    this.example = example;
  }

  payload() {
    return { valid: false, code: this.code, issues: this.issues, example: this.example };
  }
}

export interface AgentJob {
  id: string;
  kind: "agent";
  task: string;
  files?: string[];
  prefetch_files?: string[];
  constraints?: string[];
  owned_paths?: string[];
  acceptance_commands?: string[];
  scripts?: Record<string, string>;
  setup_command?: string;
  share_paths?: string[];
  model?: string;
  reasoning_effort?: "none" | "low" | "medium" | "high";
  auto_resume?: number;
}

export interface ScriptJob {
  id: string;
  kind: "script";
  command: string;
  cwd?: string;
  share_paths?: string[];
  timeout_ms?: number;
  max_output_chars?: number;
}

export type FanoutJob = AgentJob | ScriptJob;

export interface FanoutStart {
  action: "start";
  batch_id?: string;
  repo_path: string;
  max_turns?: number;
  setup_command?: string;
  share_paths?: string[];
  base?: "head" | "working_tree";
  dry_run?: boolean;
  jobs: FanoutJob[];
}

export interface FanoutControl {
  action: "steer" | "cancel" | "close";
  batch_id: string;
  job_id?: string;
  feedback?: string;
  extra_turns?: number;
  allow_paths?: string[];
  reasoning_effort?: "none" | "low" | "medium" | "high";
  cleanup_worktree?: boolean;
}

export type FanoutPayload = FanoutStart | FanoutControl;

const START_FIELDS = new Set(["action", "batch_id", "repo_path", "max_turns", "setup_command", "share_paths", "base", "dry_run", "jobs"]);
const CONTROL_FIELDS = new Set(["action", "batch_id", "job_id", "feedback", "extra_turns", "allow_paths", "reasoning_effort", "cleanup_worktree"]);
const SHARED_FIELDS = new Set(["id", "kind"]);
const AGENT_FIELDS = new Set([...SHARED_FIELDS, "task", "files", "prefetch_files", "constraints", "owned_paths", "acceptance_commands", "scripts", "setup_command", "share_paths", "model", "reasoning_effort", "auto_resume"]);
const SCRIPT_FIELDS = new Set([...SHARED_FIELDS, "command", "cwd", "share_paths", "timeout_ms", "max_output_chars"]);

function minimalExample(kind: "agent" | "script" = "agent"): Record<string, unknown> {
  return {
    action: "start",
    repo_path: "/absolute/repo",
    setup_command: "bun install --ignore-scripts",
    share_paths: ["node_modules"],
    jobs: [kind === "script"
      ? { id: "tests", kind: "script", command: "bun test" }
      : { id: "fix", kind: "agent", task: "Implement the requested outcome", acceptance_commands: ["bun test"] }],
  };
}

function received(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "string") return value.length > 120 ? `${value.slice(0, 117)}...` : value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return `array(${value.length})`;
  if (typeof value === "object") return "object";
  return typeof value;
}

function maybeParseJson(value: unknown, kind: "array" | "object"): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (kind === "array" && !trimmed.startsWith("[")) return value;
  if (kind === "object" && !trimmed.startsWith("{")) return value;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (kind === "array" && Array.isArray(parsed)) return parsed;
    if (kind === "object" && parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    return value;
  }
  return value;
}

class Reader {
  readonly issues: PayloadIssue[] = [];

  add(path: string, expected: string | string[], value: unknown, fix: string): void {
    if (this.issues.length < 3) this.issues.push({ path, expected, received: received(value), fix });
  }

  object(value: unknown, path: string): Record<string, unknown> {
    const normalized = maybeParseJson(value, "object");
    if (typeof normalized !== "object" || normalized === null || Array.isArray(normalized)) {
      this.add(path, "object", value, `Provide an object for ${path}.`);
      return {};
    }
    return normalized as Record<string, unknown>;
  }

  array(value: unknown, path: string, minimum = 0, maximum = 6): unknown[] {
    const normalized = maybeParseJson(value, "array");
    if (!Array.isArray(normalized) || normalized.length < minimum || normalized.length > maximum) {
      this.add(path, `array with ${minimum} to ${maximum} items`, value, `Provide ${path} with ${minimum} to ${maximum} items.`);
      return [];
    }
    return normalized;
  }

  text(value: unknown, path: string, optional = false): string | undefined {
    if (value === undefined && optional) return undefined;
    if (typeof value !== "string" || !value.trim()) {
      this.add(path, "non-empty string", value, `Set ${path} to a non-empty string.`);
      return undefined;
    }
    return value.trim();
  }

  identifier(value: unknown, path: string, optional = false): string | undefined {
    const text = this.text(value, path, optional);
    if (text !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(text)) {
      this.add(path, "1-64 letters, digits, underscores, or hyphens", value, `Use only letters, digits, underscores, and hyphens for ${path}.`);
    }
    return text;
  }

  strings(value: unknown, path: string, maximum: number, paths = false): string[] | undefined {
    if (value === undefined) return undefined;
    const values = this.array(value, path, 0, maximum);
    const result = values.map((item, index) => this.text(item, `${path}[${index}]`) ?? "");
    if (paths && result.some((item) => isAbsolute(item) || /^[A-Za-z]:[\\/]/.test(item) || item.includes("\0") || item.split(/[\\/]/).includes(".."))) {
      this.add(path, "repository-relative paths without parent traversal", value, `Use safe repository-relative paths for ${path}.`);
    }
    return [...new Set(result)].filter(Boolean);
  }

  unknownFields(value: Record<string, unknown>, allowed: Set<string>, path: string): void {
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) this.add(`${path}.${key}`, "no unknown fields", value[key], `Remove ${path}.${key}.`);
    }
  }

  integer(value: unknown, path: string, minimum: number, maximum: number, fallback: number): number {
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
      this.add(path, `integer from ${minimum} to ${maximum}`, value, `Set ${path} to an integer from ${minimum} to ${maximum}.`);
    }
    return typeof value === "number" && Number.isInteger(value) ? value : fallback;
  }

  finish(kind: "agent" | "script" = "agent"): never | void {
    if (this.issues.length) throw new PayloadValidationError(this.issues, minimalExample(kind));
    return undefined;
  }
}

function readAgentJob(reader: Reader, value: Record<string, unknown>, path: string): AgentJob {
  reader.unknownFields(value, AGENT_FIELDS, path);
  const scriptsValue = value.scripts;
  let scripts: Record<string, string> | undefined;
  if (scriptsValue !== undefined) {
    const input = reader.object(scriptsValue, `${path}.scripts`);
    const entries = Object.entries(input);
    if (!entries.length || entries.length > 6) reader.add(`${path}.scripts`, "1 to 6 named commands", scriptsValue, "Declare between 1 and 6 named scripts.");
    scripts = {};
    for (const [name, command] of entries) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(name)) reader.add(`${path}.scripts.${name}`, "valid script name", name, "Use a short alphanumeric script name.");
      const parsed = reader.text(command, `${path}.scripts.${name}`);
      if (parsed) scripts[name] = parsed;
    }
  }
  const effort = value.reasoning_effort;
  if (effort !== undefined && effort !== "none" && effort !== "low" && effort !== "medium" && effort !== "high") {
    reader.add(`${path}.reasoning_effort`, ["none", "low", "medium", "high"], effort, "Choose none, low, medium, or high for reasoning_effort.");
  }
  return {
    id: reader.identifier(value.id, `${path}.id`) ?? "job",
    kind: "agent",
    task: reader.text(value.task, `${path}.task`) ?? "",
    files: reader.strings(value.files, `${path}.files`, 12, true),
    prefetch_files: reader.strings(value.prefetch_files, `${path}.prefetch_files`, 15, true),
    constraints: reader.strings(value.constraints, `${path}.constraints`, 8),
    owned_paths: reader.strings(value.owned_paths, `${path}.owned_paths`, 12, true),
    acceptance_commands: reader.strings(value.acceptance_commands, `${path}.acceptance_commands`, 3),
    setup_command: reader.text(value.setup_command, `${path}.setup_command`, true),
    ...(value.share_paths !== undefined ? { share_paths: reader.strings(value.share_paths, `${path}.share_paths`, 8, true) ?? [] } : {}),
    ...(Object.keys(scripts ?? {}).length ? { scripts } : {}),
    ...(value.model !== undefined ? { model: reader.text(value.model, `${path}.model`) } : {}),
    ...(effort ? { reasoning_effort: effort as AgentJob["reasoning_effort"] } : {}),
    ...(value.auto_resume !== undefined ? { auto_resume: reader.integer(value.auto_resume, `${path}.auto_resume`, 0, 5, 0) } : {}),
  };
}

function readBase(reader: Reader, value: unknown): "head" | "working_tree" {
  if (value === undefined) return "head";
  if (value === "head" || value === "working_tree") return value;
  reader.add("payload.base", ["head", "working_tree"], value, "Set base to head or working_tree.");
  return "head";
}

function readScriptJob(reader: Reader, value: Record<string, unknown>, path: string, preserveSettingsFallbacks: boolean): ScriptJob {
  reader.unknownFields(value, SCRIPT_FIELDS, path);
  return {
    id: reader.identifier(value.id, `${path}.id`) ?? "job",
    kind: "script",
    command: reader.text(value.command, `${path}.command`) ?? "",
    cwd: reader.strings(value.cwd === undefined ? undefined : [value.cwd], `${path}.cwd`, 1, true)?.[0],
    ...(value.share_paths !== undefined ? { share_paths: reader.strings(value.share_paths, `${path}.share_paths`, 8, true) ?? [] } : {}),
    ...(preserveSettingsFallbacks && value.timeout_ms === undefined
      ? {}
      : { timeout_ms: reader.integer(value.timeout_ms, `${path}.timeout_ms`, 100, 3_600_000, 600_000) }),
    max_output_chars: reader.integer(value.max_output_chars, `${path}.max_output_chars`, 1_000, 12_000, 4_000),
  };
}

function readStart(reader: Reader, input: Record<string, unknown>, preserveSettingsFallbacks: boolean): FanoutStart {
  reader.unknownFields(input, START_FIELDS, "payload");
  const repoPath = reader.text(input.repo_path, "payload.repo_path") ?? "";
  if (repoPath && !isAbsolute(repoPath)) reader.add("payload.repo_path", "absolute repository path", input.repo_path, "Provide an absolute repo_path.");
  const values = reader.array(input.jobs, "payload.jobs", 1, 6);
  const ids = new Set<string>();
  const jobs = values.map((value, index) => {
    const path = `payload.jobs[${index}]`;
    const job = reader.object(value, path);
    const kind = job.kind;
    if (kind !== "agent" && kind !== "script") {
      reader.add(`${path}.kind`, ["agent", "script"], kind, "Set kind to agent for coding work or script for a command.");
      return undefined;
    }
    const parsed = kind === "agent" ? readAgentJob(reader, job, path) : readScriptJob(reader, job, path, preserveSettingsFallbacks);
    if (ids.has(parsed.id)) reader.add(`${path}.id`, "unique job identifier", parsed.id, "Choose a different id for each job.");
    ids.add(parsed.id);
    return parsed;
  }).filter((job): job is FanoutJob => job !== undefined);
  if (jobs.filter((job) => job.kind === "agent").length > 3) reader.add("payload.jobs", "at most 3 agent jobs", values, "Use at most 3 agent jobs per batch.");
  const dryRun = input.dry_run;
  if (dryRun !== undefined && typeof dryRun !== "boolean") reader.add("payload.dry_run", "boolean", dryRun, "Set dry_run to true or false.");
  return {
    action: "start",
    batch_id: reader.identifier(input.batch_id, "payload.batch_id", true),
    repo_path: repoPath,
    max_turns: preserveSettingsFallbacks && input.max_turns === undefined
      ? undefined
      : reader.integer(input.max_turns, "payload.max_turns", 1, MAX_AGENT_TURNS, MAX_AGENT_TURNS),
    setup_command: reader.text(input.setup_command, "payload.setup_command", true),
    share_paths: reader.strings(input.share_paths, "payload.share_paths", 8, true),
    base: readBase(reader, input.base),
    dry_run: dryRun as boolean | undefined,
    jobs,
  };
}

function readControl(reader: Reader, input: Record<string, unknown>, action: FanoutControl["action"]): FanoutControl {
  reader.unknownFields(input, CONTROL_FIELDS, "payload");
  const feedback = reader.text(input.feedback, "payload.feedback", action !== "steer");
  if (action === "steer" && feedback && feedback.length > 4000) reader.add("payload.feedback", "at most 4000 characters", feedback, "Shorten feedback to at most 4000 characters.");
  if (input.cleanup_worktree !== undefined && typeof input.cleanup_worktree !== "boolean") reader.add("payload.cleanup_worktree", "boolean", input.cleanup_worktree, "Set cleanup_worktree to true or false.");
  const effort = input.reasoning_effort;
  if (effort !== undefined) {
    if (action !== "steer") {
      reader.add("payload.reasoning_effort", "only allowed on steer", effort, "Remove payload.reasoning_effort or use action: 'steer'.");
    } else if (effort !== "none" && effort !== "low" && effort !== "medium" && effort !== "high") {
      reader.add("payload.reasoning_effort", ["none", "low", "medium", "high"], effort, "Choose none, low, medium, or high for reasoning_effort.");
    }
  }
  return {
    action,
    batch_id: reader.identifier(input.batch_id, "payload.batch_id") ?? "",
    job_id: reader.identifier(input.job_id, "payload.job_id", action !== "steer"),
    feedback,
    extra_turns: action === "steer" ? reader.integer(input.extra_turns, "payload.extra_turns", 0, MAX_AGENT_TURNS, 0) : undefined,
    allow_paths: action === "steer" ? reader.strings(input.allow_paths, "payload.allow_paths", 12, true) : undefined,
    ...(action === "steer" && (effort === "none" || effort === "low" || effort === "medium" || effort === "high")
      ? { reasoning_effort: effort }
      : {}),
    cleanup_worktree: input.cleanup_worktree as boolean | undefined,
  };
}

export function parseFanoutPayload(value: unknown, preserveSettingsFallbacks = false): FanoutPayload {
  const reader = new Reader();
  const input = reader.object(value, "payload");
  const action = input.action;
  if (action !== "start" && action !== "steer" && action !== "cancel" && action !== "close") {
    reader.add("payload.action", ["start", "steer", "cancel", "close"], action, "Choose start, steer, cancel, or close.");
    reader.finish();
  }
  const parsed = action === "start" ? readStart(reader, input, preserveSettingsFallbacks) : readControl(reader, input, action);
  const normalizedJobs = action === "start" ? maybeParseJson(input.jobs, "array") : null;
  const firstJob = Array.isArray(normalizedJobs) ? maybeParseJson(normalizedJobs[0], "object") as Record<string, unknown> | undefined : undefined;
  const preferredExample = action === "start" && firstJob && firstJob.kind === "script" ? "script" : "agent";
  reader.finish(preferredExample);
  return parsed;
}

export function validateFanoutPayload(value: unknown) {
  try {
    const parsed = parseFanoutPayload(value);
    return {
      valid: true as const,
      action: parsed.action,
      ...(parsed.action === "start" ? {
        agent_jobs: parsed.jobs.filter((job) => job.kind === "agent").length,
        script_jobs: parsed.jobs.filter((job) => job.kind === "script").length,
      } : {}),
    };
  } catch (error) {
    if (error instanceof PayloadValidationError) return error.payload();
    throw error;
  }
}
