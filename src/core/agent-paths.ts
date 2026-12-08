import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const DEPENDENCY_DIRS = ["node_modules", ".venv", "venv", "vendor", "Pods"];
export const DISCOVERY_MAX_DEPTH = 4;
const WORKTREE_INCLUDE_LIMIT = 64;
const DISCOVERY_SKIP = new Set([".git", "node_modules", ".venv", "venv", "vendor", "Pods", "target", "dist", ".build-bin", ".turbo", ".cache", "build", "out"]);

function normalizeSharePath(raw: string): string | null {
  const cleaned = raw.trim().replace(/^\/+/, "").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!cleaned || cleaned === ".") return null;
  const parts = cleaned.split(/[\\/]/);
  if (parts.includes("..") || parts.some((part) => part.toLowerCase() === ".git")) return null;
  return cleaned;
}

export function readWorktreeInclude(repoPath: string): string[] {
  const file = join(repoPath, ".worktreeinclude");
  if (!existsSync(file)) return [];
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const matched: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (matched.length >= WORKTREE_INCLUDE_LIMIT) break;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) continue;
    const pattern = normalizeSharePath(trimmed);
    if (!pattern) continue;
    if (!/[*?[\]]/.test(pattern)) {
      if (existsSync(join(repoPath, pattern))) matched.push(pattern);
      continue;
    }
    try {
      const glob = new Bun.Glob(pattern);
      for (const hit of glob.scanSync({ cwd: repoPath, dot: true, onlyFiles: false })) {
        if (matched.length >= WORKTREE_INCLUDE_LIMIT) break;
        const normalized = normalizeSharePath(hit);
        if (normalized) matched.push(normalized);
      }
    } catch {
      continue;
    }
  }
  return [...new Set(matched)];
}

export function discoverDependencyDirs(repoPath: string, maxDepth = DISCOVERY_MAX_DEPTH): string[] {
  const found: string[] = [];
  const queue: Array<{ dir: string; relPrefix: string; depth: number }> = [{ dir: repoPath, relPrefix: "", depth: 0 }];
  while (queue.length > 0 && found.length < 24) {
    const current = queue.shift()!;
    for (const dep of DEPENDENCY_DIRS) {
      if (found.length >= 24) break;
      if (existsSync(join(current.dir, dep))) {
        found.push(current.relPrefix ? `${current.relPrefix}/${dep}` : dep);
      }
    }
    if (current.depth >= maxDepth) continue;
    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || DISCOVERY_SKIP.has(entry.name) || entry.name.startsWith(".")) continue;
      const nextRel = current.relPrefix ? `${current.relPrefix}/${entry.name}` : entry.name;
      queue.push({ dir: join(current.dir, entry.name), relPrefix: nextRel, depth: current.depth + 1 });
    }
  }
  return found;
}

export function explicitSharePaths(requested?: string[], repoPath?: string): Set<string> {
  const included = repoPath ? readWorktreeInclude(repoPath) : [];
  const names = [...included, ...(requested ?? [])]
    .map((name) => normalizeSharePath(name))
    .filter((name): name is string => Boolean(name));
  return new Set(names);
}

export function sharePaths(requested?: string[], repoPath?: string): string[] {
  const discovered = repoPath ? discoverDependencyDirs(repoPath) : [];
  const included = repoPath ? readWorktreeInclude(repoPath) : [];
  const names = [...DEPENDENCY_DIRS, ...discovered, ...included, ...(requested ?? [])]
    .map((name) => normalizeSharePath(name))
    .filter((name): name is string => Boolean(name));
  return [...new Set(names)];
}

export function dependencyRoots(repoPath: string, requested?: string[]): string[] {
  return sharePaths(requested, repoPath).map((name) => join(repoPath, name)).filter((path) => existsSync(path)).map((path) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  });
}

function insideRoot(path: string, roots: string[]): boolean {
  let real = path;
  try {
    real = realpathSync(path);
  } catch {
    return false;
  }
  return roots.includes(real) || roots.some((root) => real.startsWith(`${root}${sep}`));
}

export function safePath(workdir: string, relPath: string, isolated = false, linkedRoots: string[] = []): string {
  const root = isolated ? realpathSync(workdir) : resolve(workdir);
  if (isolated && isAbsolute(relPath)) throw new Error("Use a worktree-relative path.");
  const abs = resolve(root, relPath || ".");
  const rel = relative(root, abs);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith("..\\") || rel.startsWith("../")) {
    throw new Error(`Path escapes workdir: ${relPath}`);
  }
  if (isolated && rel) {
    let current = root;
    for (const part of rel.split(sep)) {
      if (process.platform === "win32" && /[:]|[. ]$/.test(part)) throw new Error("Unsupported Windows path component.");
      if (part.toLowerCase() === ".git") throw new Error("Git metadata is outside the worker's file access.");
      current = join(current, part);
      try {
        if (lstatSync(current).isSymbolicLink() && !insideRoot(current, linkedRoots)) {
          throw new Error(`Symbolic links are outside the worker's file access: ${relPath}`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
  }
  return abs;
}

export function fileTarget(workdir: string, relPath: string, isolated = false, linkedRoots: string[] = [], tool = "write_file"): string {
  const requested = relPath.trim();
  if (!requested || requested === "." || requested === "./") {
    throw new Error(`${tool} needs a worktree-relative file path such as 'src/app.ts'; '${relPath}' points at the worktree root, which is a directory.`);
  }
  const abs = safePath(workdir, requested, isolated, linkedRoots);
  if (existsSync(abs) && statSync(abs).isDirectory()) {
    throw new Error(`'${requested}' is a directory, not a file; ${tool} writes files only. Pass a file path such as '${requested.replace(/\/+$/, "")}/index.ts'.`);
  }
  return abs;
}

export function listDirectory(workdir: string, relPath = ".", isolated = false, linkedRoots: string[] = []): string {
  let abs: string;
  try {
    abs = safePath(workdir, relPath, isolated, linkedRoots);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  try {
    const entries = readdirSync(abs, { withFileTypes: true }).slice(0, 120);
    return entries.length
      ? entries.map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name)).join("\n")
      : `${relPath} is an empty directory.`;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return missingPathHint(workdir, relPath);
    if (code === "ENOTDIR") return `'${relPath}' is a file, not a directory; read it with read_file instead of list_files.`;
    return `Could not list '${relPath}' (${code ?? "unknown error"}).`;
  }
}

export function missingPathHint(workdir: string, relPath: string): string {
  let entries: string[] = [];
  try {
    entries = readdirSync(workdir, { withFileTypes: true })
      .filter((entry) => entry.name !== ".git")
      .slice(0, 40)
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
  } catch {
    entries = [];
  }
  const listing = entries.length ? entries.join(", ") : "empty worktree";
  const folder = relPath.replace(/\/$/, "").split(/[\\/]/).pop() || relPath;
  return `Path '${relPath}' does not exist in this worktree yet, so it is not a file to read. Top-level entries: ${listing}. A folder git never tracked (an empty one, such as '${folder}/') is not recreated with the worktree: write a file into it and it appears. Git-ignored dependency directories are linked from the source repo when the repo has them.`;
}
