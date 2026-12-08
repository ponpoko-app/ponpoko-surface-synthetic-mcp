import type { Database } from "bun:sqlite";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { isActiveFanoutSession, type L1SessionRecord } from "./db.ts";
import { getL1Session } from "./memory.ts";
import { getDataDir } from "./paths.ts";
import { removeOwnerMarker, worktreeRoot, writeOwnerMarker } from "./worktree-owner.ts";
import type { ToolDefinition } from "./synthetic.ts";
import { explicitSharePaths, fileTarget, listDirectory, missingPathHint, safePath, sharePaths } from "./agent-paths.ts";

export { DEPENDENCY_DIRS, dependencyRoots, explicitSharePaths, fileTarget, listDirectory, missingPathHint, readWorktreeInclude, safePath, sharePaths } from "./agent-paths.ts";

import { gitWorktreeEnvironment, runGit } from "./agent-git.ts";
import { runShell } from "./agent-shell.ts";
import { searchText } from "./agent-search.ts";

export { gitWorktreeEnvironment, runGit, runShell, searchText };

export const AGENT_TOOLS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a file inside workdir (line-bounded).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          start_line: { type: "integer" },
          end_line: { type: "integer" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Write or overwrite a file inside workdir.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Replace an exact target string in a file inside workdir.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          target: { type: "string" },
          replacement: { type: "string" },
        },
        required: ["path", "target", "replacement"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files in a relative directory inside workdir.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_text",
      description: "Search for a text or regex pattern inside workdir (skips .git, node_modules, target, dist, and build/cache dirs).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          path: { type: "string", description: "Optional relative file or directory" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ask_master",
      description: "Stop immediately and ask the master agent for guidance when blocked or ambiguous.",
      parameters: {
        type: "object",
        properties: { question: { type: "string" } },
        required: ["question"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "finish_task",
      description: "Finish the task. Runs verify_command if configured before completing.",
      parameters: {
        type: "object",
        properties: { summary: { type: "string" } },
        required: ["summary"],
      },
    },
  },
];

export const RUN_SCRIPT_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: "run_script",
    description: "Run one of the named scripts declared by frontier in this worktree. Returns bounded worker-safe output; full logs stay orchestrator-side.",
    parameters: {
      type: "object",
      properties: { script: { type: "string", description: "A declared script name." } },
      required: ["script"],
    },
  },
};

export function getGitDiff(workdir: string): string {
  const status = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: workdir, stdout: "pipe", stderr: "pipe" });
  const diff = Bun.spawnSync(
    ["git", "diff", "--", ".", ":!*.lock", ":!*package-lock.json", ":!*Cargo.lock", ":!*bun.lock"],
    { cwd: workdir, stdout: "pipe", stderr: "pipe" },
  );
  if (diff.exitCode !== 0 && status.exitCode !== 0) return "";
  const out = `${status.stdout.toString().trim()}\n\n${diff.stdout.toString().trim()}`.trim();
  return out.length > 12_000 ? `${out.slice(0, 12_000)}\n...[diff truncated]` : out;
}

export interface CreateWorktreeOptions {
  seed?: WorkingTreeSnapshot;
  signal?: AbortSignal;
  onActivity?: (activity: string) => void;
}

export async function createGitWorktree(
  repoPath: string,
  sessionId: string,
  commit?: string,
  requestedSharePaths?: string[],
  worktreeOptions?: CreateWorktreeOptions,
): Promise<{ workdir: string; branch: string; linkedPaths: string[] }> {
  const signal = worktreeOptions?.signal;
  const onActivity = worktreeOptions?.onActivity;
  onActivity?.("setting_up_worktree");
  const options = {
    ...(commit ? { env: gitWorktreeEnvironment(), timeout: 30_000 } : {}),
    signal,
  };
  const top = await runGit(repoPath, ["rev-parse", "--show-toplevel"], options);
  if (signal?.aborted) throw new Error("Worker cancelled by frontier.");
  if (top.exitCode !== 0) {
    throw new Error(`use_worktree=true requires a git repository: ${repoPath}`);
  }
  const gitRoot = top.stdout.trim();
  const shortId = sessionId.slice(0, 8);
  const branch = `synthetic-mcp/${shortId}`;
  const wtRoot = worktreeRoot();
  mkdirSync(wtRoot, { recursive: true });
  const wtPath = join(wtRoot, shortId);
  const noHooks = commit ? ["-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`] : [];
  const add = await runGit(gitRoot, [...noHooks, "worktree", "add", "-b", branch, wtPath, commit ?? "HEAD"], options);
  if (signal?.aborted) {
    if (existsSync(wtPath)) {
      writeOwnerMarker({ session_id: sessionId, data_dir: getDataDir(), repo_path: gitRoot, created_at: new Date().toISOString() });
    }
    throw new Error("Worker cancelled by frontier.");
  }
  if (add.exitCode !== 0) {
    throw new Error(`git worktree add failed: ${add.stderr.trim()}`);
  }
  writeOwnerMarker({
    session_id: sessionId,
    data_dir: getDataDir(),
    repo_path: gitRoot,
    created_at: new Date().toISOString(),
  });
  if (worktreeOptions?.seed) {
    onActivity?.("setting_up_worktree: applying working_tree");
    await applyWorkingTreeSnapshot(gitRoot, wtPath, worktreeOptions.seed, signal);
  }
  const linkedPaths = await linkRepoDependenciesAsync(gitRoot, wtPath, requestedSharePaths, { signal, onActivity });
  if (signal?.aborted) throw new Error("Worker cancelled by frontier.");
  return { workdir: wtPath, branch, linkedPaths };
}

function pathExistsOrSymlink(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

async function cloneDirectoryCowAsync(source: string, target: string, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  const cmd = process.platform === "darwin"
    ? ["cp", "-cR", source, target]
    : process.platform === "linux"
      ? ["cp", "-a", "--reflink=always", source, target]
      : null;
  if (!cmd) return false;
  let aborted = false;
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", detached: process.platform !== "win32" });
    const killClone = () => {
      if (process.platform !== "win32") {
        try {
          process.kill(-proc.pid, "SIGKILL");
          return;
        } catch {}
      }
      try {
        proc.kill("SIGKILL");
      } catch {}
    };
    const onAbort = () => {
      aborted = true;
      killClone();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(killClone, 60_000);
    try {
      const exitCode = await proc.exited;
      if (exitCode === 0 && !aborted) return true;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  } catch {}
  try {
    if (pathExistsOrSymlink(target)) rmSync(target, { recursive: true, force: true });
  } catch {}
  return false;
}

export async function linkRepoDependenciesAsync(
  repoPath: string,
  worktree: string,
  requested?: string[],
  options: { signal?: AbortSignal; onActivity?: (activity: string) => void } = {},
): Promise<string[]> {
  const linked: string[] = [];
  const isolated = explicitSharePaths(requested, repoPath);
  for (const name of sharePaths(requested, repoPath)) {
    if (options.signal?.aborted) break;
    const source = join(repoPath, name);
    const target = join(worktree, name);
    if (!existsSync(source) || pathExistsOrSymlink(target)) continue;
    try {
      mkdirSync(dirname(target), { recursive: true });
    } catch {
      continue;
    }
    try {
      const stat = statSync(source);
      if (!stat.isDirectory()) {
        options.onActivity?.(`setting_up_worktree: copying ${name}`);
        copyFileSync(source, target, constants.COPYFILE_FICLONE);
        linked.push(name);
        continue;
      }
      if (isolated.has(name)) {
        options.onActivity?.(`setting_up_worktree: cloning ${name}`);
        if (await cloneDirectoryCowAsync(source, target, options.signal)) {
          linked.push(name);
          continue;
        }
        if (options.signal?.aborted) break;
      } else {
        options.onActivity?.(`setting_up_worktree: linking ${name}`);
      }
      symlinkSync(source, target, process.platform === "win32" ? "junction" : "dir");
      linked.push(name);
    } catch {
      continue;
    }
  }
  return linked;
}

export function linkRepoDependencies(repoPath: string, worktree: string, requested?: string[]): string[] {
  const linked: string[] = [];
  for (const name of sharePaths(requested, repoPath)) {
    const source = join(repoPath, name);
    const target = join(worktree, name);
    if (!existsSync(source) || pathExistsOrSymlink(target)) continue;
    try {
      mkdirSync(dirname(target), { recursive: true });
    } catch {
      continue;
    }
    try {
      const stat = statSync(source);
      if (!stat.isDirectory()) {
        copyFileSync(source, target, constants.COPYFILE_FICLONE);
        linked.push(name);
        continue;
      }
      symlinkSync(source, target, process.platform === "win32" ? "junction" : "dir");
      linked.push(name);
    } catch {
      continue;
    }
  }
  return linked;
}

export function closeWorktreeSession(db: Database, sessionId: string, cleanupWorktree = true): L1SessionRecord {
  const session = getL1Session(db, sessionId);
  if (!session) throw new Error(`L1 session '${sessionId}' not found`);
  if (isActiveFanoutSession(db, sessionId)) throw new Error("The fan-out worker is still running.");

  if (cleanupWorktree && session.use_worktree === 1 && session.workdir !== session.repo_path) {
    Bun.spawnSync(["git", "worktree", "remove", "--force", session.workdir], {
      cwd: session.repo_path,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (existsSync(session.workdir)) {
      rmSync(session.workdir, { recursive: true, force: true });
    }
    if (session.worktree_branch) {
      Bun.spawnSync(["git", "branch", "-D", session.worktree_branch], {
        cwd: session.repo_path,
        stdout: "pipe",
        stderr: "pipe",
      });
    }
  }

  removeOwnerMarker(sessionId);
  db.query("UPDATE l1_sessions SET status = 'closed', updated_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    sessionId,
  );
  return getL1Session(db, sessionId)!;
}

export const CONTROL_TOOLS = new Set(["ask_master", "finish_task"]);

function callResourceKeys(name: string, args: Record<string, unknown>): string[] {
  if (name === "read_file" || name === "write_file" || name === "edit_file") return [`file:${String(args.path ?? "")}`];
  if (name === "list_files") return [`dir:${String(args.path ?? ".")}`];
  return ["@serialized"];
}

export function scheduleToolWaves<T extends { name: string; args: Record<string, unknown> }>(calls: T[]): T[][] {
  const waves: T[][] = [];
  for (const call of calls) {
    const keys = new Set(callResourceKeys(call.name, call.args));
    const serialized = keys.has("@serialized");
    const wave = waves.find((candidate) => candidate.every((other) => {
      const otherKeys = callResourceKeys(other.name, other.args);
      if (serialized || otherKeys.includes("@serialized")) return false;
      return otherKeys.every((key) => !keys.has(key));
    }));
    if (wave) wave.push(call);
    else waves.push([call]);
  }
  return waves;
}

export interface WorkingTreeSnapshot {
  patchPath: string | null;
  untracked: string[];
  changed_files: string[];
}

export function parseWorkingTree(paths: string[]): { tracked: string[]; untracked: string[] } {
  const tracked: string[] = [];
  const untracked: string[] = [];
  for (let i = 0; i < paths.length; i += 1) {
    const entry = paths[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (!path) continue;
    if (status === "??") {
      untracked.push(path);
    } else {
      tracked.push(path);
      if (status.includes("R") || status.includes("C")) {
        const origin = paths[i + 1];
        if (origin) tracked.push(origin);
        i += 1;
      }
    }
  }
  return { tracked: [...new Set(tracked)], untracked: [...new Set(untracked)] };
}

export async function applyWorkingTreeSnapshot(
  repo: string,
  worktree: string,
  snapshot: { patchPath: string | null; untracked: string[]; changed_files?: string[] },
  signal?: AbortSignal,
): Promise<{ applied: boolean; files: string[] }> {
  const gitEnv = gitWorktreeEnvironment();
  const files = [...snapshot.untracked];
  let applied = false;
  if (snapshot.patchPath) {
    const result = await runGit(worktree, ["apply", "--binary", "--whitespace=nowarn", snapshot.patchPath], { env: gitEnv, timeout: 30_000, signal });
    applied = result.exitCode === 0;
    if (!applied) throw new Error(`Could not apply the working-tree snapshot: ${result.stderr.slice(0, 300)}`);
  }
  for (const rel of snapshot.untracked) {
    if (signal?.aborted) throw new Error("Worker cancelled by frontier.");
    const source = join(repo, rel);
    if (!existsSync(source)) continue;
    const st = statSync(source);
    if (!st.isFile()) continue;
    const target = join(worktree, rel);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
  const status = await runGit(worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { env: gitEnv, timeout: 15_000, signal });
  if (status.exitCode !== 0) {
    throw new Error(`Could not verify working-tree snapshot state: ${status.stderr.slice(0, 300)}`);
  }
  if (status.stdout.length > 0) {
    const staged = await runGit(worktree, ["add", "-A"], { env: gitEnv, timeout: 30_000, signal });
    if (staged.exitCode !== 0) {
      throw new Error(`Could not stage working-tree baseline: ${staged.stderr.slice(0, 300)}`);
    }
    const hooksNull = process.platform === "win32" ? "NUL" : "/dev/null";
    const committed = await runGit(worktree, [
      "-c", "user.name=synthetic-mcp",
      "-c", "user.email=synthetic-mcp@local",
      "-c", `core.hooksPath=${hooksNull}`,
      "commit", "--no-verify", "--allow-empty", "-m", "synthetic-mcp: working_tree base",
    ], { env: gitEnv, timeout: 30_000, signal });
    if (committed.exitCode !== 0) {
      throw new Error(`Could not commit working-tree baseline: ${committed.stderr.slice(0, 300)}`);
    }
  }
  return { applied, files };
}
