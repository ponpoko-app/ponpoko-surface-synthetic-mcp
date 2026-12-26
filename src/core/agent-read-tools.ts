import { existsSync, readFileSync, statSync } from "node:fs";
import { listDirectory, missingPathHint, safePath, searchText } from "./agent-tools.ts";
import { isOutsideOwnedPaths } from "./ownership.ts";
import { ownedPathsForSession } from "./ownership-store.ts";
import type { FanoutSession } from "./agent.ts";
import type { Database } from "bun:sqlite";

export interface ReadToolContext {
  workdir: string;
  fanout?: FanoutSession;
  linkedRoots: string[];
  prefetchedCompleteFiles?: Set<string>;
  changedFilesSet: Set<string>;
  db: Database;
  sessionId: string;
  outOfScope: { reads: number };
}

export type ToolOutcome = { output: string; stop: boolean; failed: boolean; errorSignature?: string };

const normalizeRel = (raw: string) => raw.trim().replace(/^\.\//, "").replace(/\\/g, "/");

export function runReadOnlyTool(fn: string, args: Record<string, unknown>, ctx: ReadToolContext): ToolOutcome | null {
  const workdir = ctx.workdir;
  const isFanout = Boolean(ctx.fanout);
  if (fn === "read_file") {
    const rawPath = String(args.path ?? "");
    const normPath = normalizeRel(rawPath);
    const abs = safePath(workdir, rawPath, isFanout, ctx.linkedRoots);
    if (!existsSync(abs)) throw new Error(missingPathHint(workdir, rawPath));
    if (isFanout && statSync(abs).size > 1_000_000) throw new Error("The file exceeds the worker's 1 MB read limit.");
    const isModified = [...ctx.changedFilesSet].some((changed) => normalizeRel(changed) === normPath);
    if (
      ctx.prefetchedCompleteFiles?.has(normPath)
      && !isModified
      && args.start_line === undefined
      && args.end_line === undefined
    ) {
      return {
        output: `[Already preloaded in full under '## Pre-selected Files' and unmodified since — do not re-read '${normPath}'; proceed directly to edit_file/write_file.]`,
        stop: false,
        failed: false,
      };
    }
    const lines = readFileSync(abs, "utf8").split("\n");
    const start = Math.max(1, Number(args.start_line ?? 1));
    const end = Math.min(lines.length, Number(args.end_line ?? start + 499));
    const maxChars = isFanout ? 32_000 : Number.POSITIVE_INFINITY;
    const outLines: string[] = [];
    let charCount = 0;
    let lastShown = start - 1;
    for (let idx = start; idx <= end; idx += 1) {
      const formatted = `${idx}: ${lines[idx - 1]}`;
      if (outLines.length > 0 && charCount + formatted.length + 1 > maxChars) break;
      outLines.push(formatted);
      charCount += formatted.length + 1;
      lastShown = idx;
    }
    let output = outLines.join("\n");
    if (lastShown < lines.length) {
      output += `\n[Truncated: showing lines ${start}-${lastShown} of ${lines.length}. Call read_file with start_line=${lastShown + 1} to read more.]`;
    }
    const activeOwned = ownedPathsForSession(ctx.db, ctx.sessionId, ctx.fanout?.ownedPaths);
    if (
      activeOwned && activeOwned.length > 0
      && !ctx.prefetchedCompleteFiles?.has(normPath)
      && isOutsideOwnedPaths(normPath, activeOwned)
    ) {
      ctx.outOfScope.reads += 1;
      if (ctx.outOfScope.reads >= 2) {
        output += `\n[Scope reminder: '${normPath}' is outside your owned_paths (${activeOwned.join(", ")}). Stop exploring unrelated files and focus on editing your owned files.]`;
      }
    }
    return { output, stop: false, failed: false };
  }
  if (fn === "list_files") {
    return { output: listDirectory(workdir, String(args.path ?? "."), isFanout, ctx.linkedRoots), stop: false, failed: false };
  }
  if (fn === "search_text") {
    return { output: searchText(workdir, String(args.query ?? ""), String(args.path ?? "."), isFanout, ctx.linkedRoots), stop: false, failed: false };
  }
  return null;
}
