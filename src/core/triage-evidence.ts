import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

export interface TriageInput {
  focus?: string;
  repo_path?: string;
  file_paths?: string[];
  log_paths?: string[];
  log_text?: string;
  search_terms?: string[];
}

interface Source {
  id: string;
  kind: "diff" | "file" | "log" | "search";
  path: string;
  status: "included" | "truncated" | "empty" | "skipped";
  detail?: string;
}

export interface TriageEvidence {
  source: Source;
  content: string;
  firstLine: number | null;
}

const MAX_PATHS = 4;
const TEXT_BUDGET = 24_000;
const DIFF_BUDGET = 16_000;
const AUTO_PATH_LIMIT = 3;
const GIT_EXCLUDES = [
  ":!*.lock", ":!*-lock.json", ":!pnpm-lock.yaml", ":!*.min.js", ":!*.min.css",
  ":!.env", ":!.env.*", ":!*.pem", ":!*.key", ":!credentials.json",
];

function readList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_PATHS || value.some((p) => typeof p !== "string" || !p.trim() || /[\r\n\0]/.test(p))) {
    throw new Error(`${field} must contain up to ${MAX_PATHS} non-empty strings.`);
  }
  return [...new Set(value)];
}

async function readGitEvidence(source: Source, args: string[], budget: number): Promise<TriageEvidence> {
  try {
    const proc = Bun.spawn(["git", ...args, "--", ".", ...GIT_EXCLUDES], {
      cwd: source.path, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 4_000,
    });
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    let truncated = false;
    for await (const chunk of proc.stdout) {
      const remaining = budget - bytes;
      if (chunk.length > remaining) truncated = true;
      if (remaining <= 0) continue;
      const kept = chunk.subarray(0, remaining);
      chunks.push(kept);
      bytes += kept.length;
    }
    const code = await proc.exited;
    if (code !== 0 && !(source.kind === "search" && code === 1)) throw new Error(`Git could not read the tracked ${source.kind}.`);
    let content = Buffer.concat(chunks).toString("utf8");
    if (source.kind === "search") {
      content = content.split("\n").map((line) => line.replace(/^([^\0]+)\0(\d+)\0/, "$1:$2:")).join("\n");
    }
    source.status = truncated ? "truncated" : content.trim() ? "included" : "empty";
    if (truncated) source.detail = `Only the beginning of the ${source.kind} was included.`;
    return { source, content, firstLine: null };
  } catch (err) {
    source.status = "skipped";
    source.detail = err instanceof Error ? err.message : "Could not read Git diff.";
    return { source, content: "", firstLine: null };
  }
}

async function readFileEvidence(source: Source, repo: string | undefined, budget: number): Promise<TriageEvidence> {
  try {
    if (!(await lstat(source.path)).isFile()) throw new Error("Expected a regular text file.");
    if (repo) {
      const rel = relative(await realpath(repo), await realpath(source.path));
      if (isAbsolute(rel) || rel === ".." || /^\.\.[/\\]/.test(rel)) {
        throw new Error("Relative path escapes repo_path. Supply an absolute path to include it explicitly.");
      }
    }
    const file = await open(source.path, "r");
    try {
      const { size } = await file.stat();
      const buffer = Buffer.alloc(Math.min(size, budget));
      const offset = source.kind === "log" ? Math.max(0, size - budget) : 0;
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
      const bytes = buffer.subarray(0, bytesRead);
      if (bytes.includes(0)) throw new Error("Binary data was skipped.");
      const content = bytes.toString("utf8");
      source.status = bytesRead < size ? "truncated" : content.trim() ? "included" : "empty";
      if (source.status === "truncated") {
        source.detail = offset > 0 ? "Only the end of this log was included." : "Only the beginning of this file was included.";
      }
      return { source, content, firstLine: offset === 0 ? 1 : null };
    } finally {
      await file.close();
    }
  } catch (err) {
    source.status = "skipped";
    source.detail = err instanceof Error ? err.message : "Could not read file.";
    return { source, content: "", firstLine: null };
  }
}

async function followLogLocations(repo: string, evidence: TriageEvidence[]): Promise<TriageEvidence[]> {
  // Recognize the file:line[:column] format used by stack traces and compiler diagnostics.
  const location = /(?:^|[\s(])(?:file:\/\/)?((?:[A-Za-z]:)?[\w./\\@-]+\.[A-Za-z0-9]+):(\d{1,6})(?::\d+)?(?=$|[\s):])/gm;
  const seen = new Set(evidence.filter(({ source }) => source.kind === "file" && source.status === "included").map(({ source }) => source.path));
  const tasks: Array<Promise<TriageEvidence | undefined>> = [];
  for (const log of evidence.filter(({ source }) => source.kind === "log")) {
    for (const match of log.content.matchAll(location)) {
      const path = resolve(repo, match[1]);
      const rel = relative(repo, path).replaceAll("\\", "/");
      if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith("../") || seen.has(path)) continue;
      seen.add(path);
      tasks.push(readLogLocation(repo, rel, path, Number(match[2]), tasks.length + 1));
      if (tasks.length === AUTO_PATH_LIMIT) break;
    }
    if (tasks.length === AUTO_PATH_LIMIT) break;
  }
  return (await Promise.all(tasks)).filter((item) => item !== undefined);
}

async function readLogLocation(repo: string, rel: string, path: string, line: number, id: number): Promise<TriageEvidence | undefined> {
  const source: Source = { id: `location-${id}`, kind: "file", path, status: "included", detail: `Referenced by a log at line ${line}.` };
  try {
    const proc = Bun.spawn(["git", "ls-files", "--error-unmatch", "--", `:(literal)${rel}`, ...GIT_EXCLUDES], {
      cwd: repo, stdout: "ignore", stderr: "ignore", timeout: 2_000,
    });
    if (await proc.exited !== 0) return;
    const file = await readFileEvidence(source, repo, 128_000);
    const lines = file.content.split("\n");
    const firstLine = Math.max(1, line - 4);
    const content = lines.slice(firstLine - 1, line + 4).join("\n");
    if (line < 1 || line > lines.length || !content.trim()) {
      source.status = "skipped";
      source.detail = `Could not read the excerpt around line ${line}.`;
      return { source, content: "", firstLine: null };
    }
    source.status = "included";
    source.detail = `Excerpt around line ${line}, referenced by a log.`;
    return { source, content: content.slice(0, 2_000), firstLine };
  } catch {
    source.status = "skipped";
    source.detail = `Could not read the excerpt around line ${line}.`;
    return { source, content: "", firstLine: null };
  }
}

export async function collectTriageEvidence(input: TriageInput): Promise<TriageEvidence[]> {
  const files = readList(input.file_paths, "file_paths");
  const logs = readList(input.log_paths, "log_paths");
  const terms = readList(input.search_terms, "search_terms");
  const repo = input.repo_path?.trim() ? resolve(input.repo_path) : undefined;
  if (terms.length && !repo) throw new Error("search_terms requires repo_path.");
  if (terms.some((term) => term.length > 120)) throw new Error("Search terms must be at most 120 characters each.");
  const inlineLog = input.log_text;
  const count = files.length + logs.length + Number(Boolean(inlineLog));
  if (!repo && count === 0) throw new Error("Provide repo_path, file_paths, log_paths, or log_text.");
  const budget = Math.min(8_000, Math.floor(TEXT_BUDGET / Math.max(count, 1)));
  const tasks: Array<Promise<TriageEvidence>> = [];
  if (repo) {
    tasks.push(readGitEvidence({ id: "diff", kind: "diff", path: repo, status: "included" }, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD"], DIFF_BUDGET));
    if (terms.length) {
      tasks.push(readGitEvidence({ id: "search", kind: "search", path: repo, status: "included", detail: "Literal matches and up to three surrounding lines in tracked files." }, [
        "grep", "--no-recurse-submodules", "--no-color", "-n", "-z", "-I", "-F", "-m", "2", "-C", "3", ...terms.flatMap((term) => ["-e", term]),
      ], 4_000));
    }
  }
  for (const [paths, kind] of [[files, "file"], [logs, "log"]] as const) {
    paths.forEach((path, idx) => {
      const source = { id: `${kind}-${idx + 1}`, kind, path: resolve(repo ?? ".", path), status: "included" };
      tasks.push(readFileEvidence(source, isAbsolute(path) ? undefined : repo, budget));
    });
  }
  if (inlineLog) {
    const truncated = inlineLog.length > budget;
    tasks.push(Promise.resolve({
      source: {
        id: "log-inline", kind: "log", path: "inline log",
        status: truncated ? "truncated" : inlineLog.trim() ? "included" : "empty",
        ...(truncated ? { detail: "Only the end of the inline log was included." } : {}),
      },
      content: inlineLog.slice(-budget),
      firstLine: truncated ? null : 1,
    }));
  }
  const evidence = await Promise.all(tasks);
  if (repo) evidence.push(...await followLogLocations(repo, evidence));
  return evidence;
}
