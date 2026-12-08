import { expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeWorktreeSession } from "../src/core/agent-tools.ts";
import { openDb } from "../src/core/db.ts";
import { executeFanoutAction } from "../src/core/fanout-control.ts";
import { PayloadValidationError } from "../src/core/fanout-contract.ts";
import { getFanoutStatus, startFanout } from "../src/core/fanout.ts";
import { SYNTHETIC_MCP_SKILL } from "../src/core/skill-template.ts";

export const dirs: string[] = [];
export const servers: Array<{ stop: (closeActive?: boolean) => void }> = [];
export const databases: Array<ReturnType<typeof openDb>> = [];
export const releases = new Set<() => void>();
export const pending = new Set<Promise<void>>();

export type RequestBody = { model: string; reasoning_effort: string; messages: Array<{ role: string; content: string | null }> };
export type Handler = (body: RequestBody) => Response | Promise<Response>;

export function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  releases.add(release);
  return { promise, release };
}

export function modelTools(calls: Array<{ name: string; args: Record<string, unknown> }>): Response {
  return Response.json({
    model: "syn:large:text",
    usage: { prompt_tokens: 10, completion_tokens: 10 },
    choices: [{
      finish_reason: "tool_calls",
      message: {
        content: null,
        tool_calls: calls.map((call) => ({ id: crypto.randomUUID(), type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })),
      },
    }],
  });
}

export function modelTool(name: string, args: Record<string, unknown>, id = crypto.randomUUID()): Response {
  return modelTools([{ name, args }]);
}

export function fixture(handler: Handler = () => modelTool("finish_task", { summary: "Done." })) {
  const root = mkdtempSync(join(tmpdir(), "smcp-fanout-"));
  dirs.push(root);
  const repo = join(root, "repo");
  const data = join(root, "data");
  mkdirSync(repo, { recursive: true });
  expect(Bun.spawnSync(["git", "init", repo]).exitCode).toBe(0);
  writeFileSync(join(repo, "base.txt"), "base\n");
  expect(Bun.spawnSync(["git", "add", "."], { cwd: repo }).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "base"], { cwd: repo }).exitCode).toBe(0);
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repo, stdout: "pipe" }).stdout.toString().trim();
  const server = Bun.serve({ port: 0, async fetch(req) { return handler(await req.json() as RequestBody); } });
  servers.push(server);
  const db = openDb(join(data, "state.sqlite3"));
  databases.push(db);
  const env: NodeJS.ProcessEnv = { PONPOKO_SURFACE_DATA_DIR: data, SYNTHETIC_API_KEY: "test", SYNTHETIC_API_BASE_URL: server.url.href };
  const track = (promise: Promise<void>) => {
    pending.add(promise);
    void promise.finally(() => pending.delete(promise));
  };
  return { root, repo, data, head, db, env, track };
}

export function addIgnoredDependencies(repo: string) {
  const sdk = join(repo, "node_modules", "@acme", "sdk", "index.d.ts");
  mkdirSync(join(repo, "node_modules", "@acme", "sdk"), { recursive: true });
  writeFileSync(sdk, "export type AcmeSdk = 'dependency-source';\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  expect(Bun.spawnSync(["git", "add", "-A"], { cwd: repo }).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "deps"], { cwd: repo }).exitCode).toBe(0);
}

export async function start(
  f: ReturnType<typeof fixture>,
  jobs: Array<Record<string, unknown>>,
  extra: Record<string, unknown> = {},
  env: NodeJS.ProcessEnv = f.env,
) {
  return startFanout(f.db, { action: "start", repo_path: f.repo, jobs, ...extra }, f.track, env);
}

export async function settled(f: ReturnType<typeof fixture>, batchId: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = getFanoutStatus(f.db, batchId);
    if (result.status !== "running") return result;
    await Bun.sleep(20);
  }
  throw new Error("Batch did not settle within the test deadline.");
}

export async function waitForFiles(paths: string[]) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (paths.every((path) => existsSync(path))) return;
    await Bun.sleep(20);
  }
  throw new Error("Concurrent scripts did not start together.");
}

export async function cleanupFixtures() {
  for (const release of releases) release();
  releases.clear();
  while (servers.length) servers.pop()!.stop(true);
  await Promise.allSettled([...pending]);
  pending.clear();
  while (databases.length) {
    const db = databases.pop()!;
    const sessions = db.query<{ id: string }, []>("SELECT id FROM l1_sessions WHERE use_worktree = 1 AND status != 'closed'").all();
    for (const session of sessions) {
      try {
        closeWorktreeSession(db, session.id, true);
      } catch {}
    }
    db.close();
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
}
