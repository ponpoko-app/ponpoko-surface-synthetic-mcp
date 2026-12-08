import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { safePath } from "./agent-paths.ts";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".build-bin",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".gradle",
  "Pods",
  "DerivedData",
]);

function isSafeRegex(pattern: string): boolean {
  if (!pattern || pattern.length > 200) return false;
  if (/\\[1-9]/.test(pattern)) return false;
  if (/([+*?}]|\{\d+,?\d*\})\s*([+*?]|\{\d+,?\d*\})/.test(pattern)) return false;
  if (/\([^)]*[+*][^)]*\)[+*?{]/.test(pattern)) return false;
  return true;
}

export function searchText(workdir: string, query: string, relSubdir = ".", isolated = false, linkedRoots: string[] = []): string {
  const root = isolated ? realpathSync(workdir) : resolve(workdir);
  const startPath = safePath(root, relSubdir, isolated, linkedRoots);
  let start;
  try {
    start = statSync(startPath);
  } catch {
    throw new Error(`Path does not exist: ${relSubdir}`);
  }

  const hasRegexMeta = /[\\^$.*+?()[\]{}|]/.test(query);
  let regex: RegExp | null = null;
  let fallbackLiteral = false;
  if (hasRegexMeta) {
    if (isSafeRegex(query)) {
      try {
        regex = new RegExp(query, "i");
      } catch {
        fallbackLiteral = true;
      }
    } else {
      fallbackLiteral = true;
    }
  }

  const hits: string[] = [];
  const stopAt = Date.now() + 1_000;
  const literal = query.toLowerCase();
  const timedOut = () => isolated && Date.now() >= stopAt;
  const searchFile = (path: string, size: number, limit: number) => {
    if (size > limit) return;
    const buf = readFileSync(path);
    if (buf.includes(0)) return;
    const lines = buf.toString("utf8").split("\n");
    const relFile = relative(root, path).split("\\").join("/");
    for (let i = 0; i < lines.length && hits.length < 50 && !timedOut(); i++) {
      const matched = regex ? regex.test(lines[i]) : lines[i].toLowerCase().includes(literal);
      if (matched) {
        hits.push(`${relFile}:${i + 1}: ${lines[i].slice(0, 200)}`);
      }
    }
  };
  const result = () => timedOut()
    ? [...hits, "Search time limit reached. Try a narrower path."].join("\n")
    : hits.length
      ? hits.join("\n")
      : fallbackLiteral
        ? "No matches found (searched as literal text because the pattern was not a safe regex)."
        : "No matches found.";

  if (start.isFile()) {
    const limit = 1_000_000;
    if (start.size > limit) return "The file exceeds the 1 MB search limit.";
    searchFile(startPath, start.size, limit);
    return result();
  }

  const stack = start.isDirectory() ? [startPath] : [];

  while (stack.length > 0 && hits.length < 50) {
    if (timedOut()) break;
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (hits.length >= 50) break;
      if (timedOut()) break;
      if (isolated && entry.name.toLowerCase() === ".git") continue;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const full = join(dir, entry.name);
      try {
        searchFile(full, statSync(full).size, 256 * 1024);
      } catch {
        continue;
      }
    }
  }

  return result();
}

