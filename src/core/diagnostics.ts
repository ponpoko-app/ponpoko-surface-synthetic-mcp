import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { isOutsideOwnedPaths } from "./ownership.ts";

const PATH_BODY = "[A-Za-z0-9_.@+~/-]+";

function normalized(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function pathAt(line: string, candidate: string): boolean {
  let from = 0;
  while (from < line.length) {
    const index = line.indexOf(candidate, from);
    if (index === -1) return false;
    const before = index === 0 ? "" : line[index - 1];
    const after = line[index + candidate.length] ?? "";
    if ((!before || /[\s/\\(|["':=]/.test(before)) && (!after || /[\s)\]}"':,;]/.test(after))) return true;
    from = index + candidate.length;
  }
  return false;
}

export function matchChangedFileReference(line: string, changedFiles: string[]): string | null {
  const text = line.replace(/\\/g, "/");
  const paths = [...new Set(changedFiles.map(normalized).filter((path) => path.includes("/") || path.includes(".")))];
  const exact = paths.filter((path) => pathAt(text, path));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    const longest = Math.max(...exact.map((path) => path.length));
    const best = exact.filter((path) => path.length === longest);
    return best.length === 1 ? best[0] : null;
  }

  const suffixMatches = new RegExp(`${PATH_BODY}`, "g");
  const references = text.match(suffixMatches) ?? [];
  const matches: Array<{ path: string; segments: number }> = [];
  for (const path of paths) {
    const segments = path.split("/");
    let best = 0;
    for (let count = Math.min(segments.length - 1, 4); count >= 1; count -= 1) {
      const suffix = segments.slice(-count).join("/");
      if (suffix.includes(".") || count > 1) {
        const present = references.some((reference) => {
          const clean = normalized(reference);
          return (clean === suffix || clean.endsWith(`/${suffix}`)) && pathAt(text, suffix);
        });
        if (present) best = count;
      }
      if (best) break;
    }
    if (best) matches.push({ path, segments: best });
  }
  const longest = Math.max(0, ...matches.map((item) => item.segments));
  const best = matches.filter((item) => item.segments === longest);
  return best.length === 1 ? best[0].path : null;
}

interface NumberedLine {
  number: number;
  text: string;
}

export class ChangedFileDiagnostics {
  private readonly changedFiles: string[];
  private readonly maxChars: number;
  private pending = "";
  private previous: NumberedLine[] = [];
  private selected = new Map<number, string>();
  private lineNumber = 0;
  private afterUntil = 0;

  constructor(changedFiles: string[], maxChars = 2_000) {
    this.changedFiles = [...changedFiles];
    this.maxChars = maxChars;
  }

  push(chunk: string): void {
    const lines = (this.pending + chunk).split(/\r?\n/);
    this.pending = lines.pop() ?? "";
    for (const line of lines) this.addLine(line);
  }

  end(): void {
    if (this.pending) this.addLine(this.pending);
    this.pending = "";
  }

  output(): string {
    const lines = [...this.selected.entries()].sort(([left], [right]) => left - right);
    const rendered: string[] = [];
    let prior = 0;
    let used = 0;
    let truncated = false;
    for (const [number, text] of lines) {
      const parts = prior && number > prior + 1 ? ["...", text] : [text];
      for (const part of parts) {
        if (used + part.length + 1 > this.maxChars) {
          truncated = true;
          break;
        }
        rendered.push(part);
        used += part.length + 1;
      }
      if (truncated) break;
      prior = number;
    }
    return `${rendered.join("\n")}${truncated ? "\n...[related diagnostics truncated]" : ""}`.trim();
  }

  private addLine(text: string): void {
    this.lineNumber += 1;
    const current = { number: this.lineNumber, text };
    if (this.lineNumber <= this.afterUntil) this.selected.set(this.lineNumber, text);
    if (matchChangedFileReference(text, this.changedFiles)) {
      for (const line of this.previous) this.selected.set(line.number, line.text);
      this.selected.set(this.lineNumber, text);
      this.afterUntil = Math.max(this.afterUntil, this.lineNumber + 4);
    }
    this.previous = [...this.previous, current].slice(-2);
  }
}

export function extractCommandSubdirs(command: string): string[] {
  const subdirs: string[] = [];
  const cdRe = /(?:^|[;&|]\s*|\s+)cd\s+("([^"]+)"|'([^']+)'|([^\s;&|]+))/g;
  let match: RegExpExecArray | null;
  while ((match = cdRe.exec(command)) !== null) {
    const raw = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (raw && !raw.startsWith("/") && !raw.startsWith("~")) {
      subdirs.push(normalized(raw));
    }
  }
  return [...new Set(subdirs)];
}

function resolveExistingPath(
  rawPath: string,
  bases: string[],
  normWorkdir: string,
): string | null {
  const raw = rawPath.trim().replace(/\\/g, "/");
  if (!raw || raw.startsWith("http") || raw.includes("..")) return null;
  if (raw.startsWith("node_modules/") || raw.startsWith(".git/") || raw.startsWith("target/")) return null;
  if (raw.startsWith("/")) {
    const resolvedAbs = resolve(raw).replace(/\\/g, "/");
    if (!resolvedAbs.startsWith(`${normWorkdir}/`)) return null;
    const rel = resolvedAbs.slice(normWorkdir.length + 1);
    if (rel.startsWith("node_modules/") || rel.startsWith(".git/") || rel.startsWith("target/")) return null;
    return existsSync(resolvedAbs) ? rel : null;
  }
  for (const base of bases) {
    const candidate = resolve(base, raw);
    const normCandidate = candidate.replace(/\\/g, "/");
    if (!normCandidate.startsWith(`${normWorkdir}/`)) continue;
    if (existsSync(candidate)) {
      return normCandidate.slice(normWorkdir.length + 1);
    }
  }
  return null;
}

function extractLinePaths(
  line: string,
  bases: string[],
  normWorkdir: string,
  requireExplicitLocationForPackageJson: boolean,
): string[] {
  const results: string[] = [];
  // Match paths with optional :line(:col)? or (line,col) or Python File "path", line N
  const tokenRe = /(?:^|[\s(|["'=]|File\s+")([A-Za-z0-9_.@~/-]+\.[A-Za-z0-9]{1,8})(?:(:\d+(?::\d+)?|\(\d+,\d+\))|(?:",\s*line\s+\d+))?(?=[\s)\]}"':,;]|$)/gm;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(line)) !== null) {
    const raw = match[1] ?? "";
    const hasLoc = Boolean(match[2]) || /",\s*line\s+\d+/.test(match[0]);
    const resolved = resolveExistingPath(raw, bases, normWorkdir);
    if (!resolved) continue;
    if (resolved === "package.json" && requireExplicitLocationForPackageJson && !hasLoc) {
      if (!/\b(?:SyntaxError|JSON\.parse|JSON\s+(?:error|syntax)|error\s+TS)\b/.test(line)) continue;
    }
    results.push(resolved);
  }
  return results;
}

export function extractExistingDiagnosticPaths(text: string, workdir: string, command = ""): string[] {
  const subdirs = extractCommandSubdirs(command);
  const found = new Set<string>();
  const bases = [workdir, ...subdirs.map((sub) => resolve(workdir, sub))];
  const normWorkdir = resolve(workdir).replace(/\\/g, "/");

  const stripped = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const lines = stripped.split(/\r?\n/);

  let currentSectionFile: string | null = null;
  let blockKind: "none" | "error" | "warning" = "none";
  let errorWindowRemaining = 0;

  for (const line of lines) {
    if (!line.trim()) {
      if (errorWindowRemaining > 0) {
        errorWindowRemaining -= 1;
        if (errorWindowRemaining === 0) blockKind = "none";
      } else {
        blockKind = "none";
      }
      continue;
    }

    // Skip command-echo lines
    if (/^\s*(?:\$|>)\s+/.test(line)) continue;

    // Test summary lines reset section & block
    if (/^\s*(?:\d+\s+(?:pass|fail|skip|todo)\b|Ran\s+\d+\s+tests?\b|Test Suites:|Tests:)/i.test(line)) {
      currentSectionFile = null;
      blockKind = "none";
      errorWindowRemaining = 0;
      continue;
    }

    // Standalone file-section header (e.g. "test/ai-resilience.test.ts:")
    const sectionMatch = line.match(/^\s*([A-Za-z0-9_.@~/-]+\.[A-Za-z0-9]{1,8}):\s*$/);
    if (sectionMatch) {
      const resolved = resolveExistingPath(sectionMatch[1], bases, normWorkdir);
      if (resolved) {
        currentSectionFile = resolved;
        blockKind = "none";
        errorWindowRemaining = 0;
        continue;
      }
    }

    // Pass / skip / todo lines reset block
    if (/^\s*(?:\(pass\)|\(skip\)|\(todo\)|PASS\b|✓|ok\b)/i.test(line)) {
      blockKind = "none";
      errorWindowRemaining = 0;
      continue;
    }

    // Warning block starts
    if (
      /^\s*warning(?:\[[^\]]+\])?[:\s]/i.test(line)
      || /^\s*\d+:\d+\s+warning\b/i.test(line)
      || /:\d+(?::\d+)?:\s*warning:/i.test(line)
      || /\(\d+,\d+\):\s*warning\b/i.test(line)
    ) {
      blockKind = "warning";
      errorWindowRemaining = 0;
      continue;
    }

    // Test failure lines
    if (/^\s*(?:\(fail\)|FAIL\b|FAILED\b|×|✗|--- FAIL:)/.test(line)) {
      if (currentSectionFile) found.add(currentSectionFile);
      for (const p of extractLinePaths(line, bases, normWorkdir, true)) found.add(p);
      blockKind = "error";
      errorWindowRemaining = 25;
      continue;
    }

    // Direct compiler / runtime error lines
    const isDirectError =
      /\berror\s+TS\d+\b/.test(line)
      || /^\s*error(?:\[[^\]]+\])?:/i.test(line)
      || /:\d+(?::\d+)?:\s*error\b/i.test(line)
      || /\(\d+,\d+\):\s*error\b/i.test(line)
      || /^\s*\d+:\d+\s+error\b/i.test(line)
      || /\b(?:panicked at|AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Traceback)\b/.test(line)
      || /\bError:\s/.test(line);

    if (isDirectError) {
      if (/^\s*\d+:\d+\s+error\b/i.test(line) && currentSectionFile) {
        found.add(currentSectionFile);
      }
      for (const p of extractLinePaths(line, bases, normWorkdir, true)) found.add(p);
      blockKind = "error";
      errorWindowRemaining = 25;
      continue;
    }

    // Standalone compiler error location lines when not in a warning block (e.g. Go "./pkg/a.go:12:5: undefined: foo")
    if (blockKind !== "warning") {
      const locMatch = line.match(/(?:^|\s)([A-Za-z0-9_.@~/-]+\.[A-Za-z0-9]{1,8})(?::\d+(?::\d+)?|\(\d+,\d+\)):\s*(.+)$/);
      if (locMatch && !/^(?:warning|note|info|help|pass|ok)\b/i.test(locMatch[2].trim())) {
        const resolved = resolveExistingPath(locMatch[1], bases, normWorkdir);
        if (resolved) {
          found.add(resolved);
          blockKind = "error";
          errorWindowRemaining = 25;
          continue;
        }
      }
    }

    // Inside an active error block
    if (blockKind === "error" || errorWindowRemaining > 0) {
      const isFrameOrPointer =
        /(?:-->|:::|❯|╭─\[|┌─)/.test(line)
        || /^\s*at\s+/.test(line)
        || /\bFile\s+"[^"]+",\s*line\s+\d+/.test(line)
        || /[A-Za-z0-9_.@~/-]+\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?|\(\d+,\d+\))/.test(line);
      if (isFrameOrPointer) {
        for (const p of extractLinePaths(line, bases, normWorkdir, true)) found.add(p);
      }
      if (errorWindowRemaining > 0) {
        errorWindowRemaining -= 1;
        if (errorWindowRemaining === 0) blockKind = "none";
      }
    }
  }

  return [...found].sort();
}

export function classifyDiagnosticPaths(
  paths: string[],
  ownedPaths: string[] | undefined,
): { inScope: string[]; outOfScope: string[] } {
  if (!ownedPaths?.length) return { inScope: [...paths], outOfScope: [] };
  const inScope: string[] = [];
  const outOfScope: string[] = [];
  for (const p of paths) {
    if (isOutsideOwnedPaths(p, ownedPaths)) outOfScope.push(p);
    else inScope.push(p);
  }
  return { inScope, outOfScope };
}
