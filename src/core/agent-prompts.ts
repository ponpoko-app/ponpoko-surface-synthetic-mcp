import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { L2MemoryRecord } from "./db.ts";
import { EXPLORE_STOP_TURNS, POST_WRITE_EXPLORE_STOP_TURNS, UNVERIFIED_EDIT_STOP_TURNS } from "./agent-guards.ts";
import { safePath } from "./agent-tools.ts";
import { getActiveL3PromptsForRepo, retrieveRelevantL2 } from "./memory.ts";

export function buildSystemPrompt(
  db: Database,
  repoPath: string,
  task: string,
  files: string[],
): { systemPrompt: string; l2Hits: L2MemoryRecord[] } {
  const { global: globalL3, repo: repoL3 } = getActiveL3PromptsForRepo(db, repoPath);
  const l2Hits = retrieveRelevantL2(db, { scope: repoPath, queryText: task, files, limit: 3 });

  const parts = [
    "You are a bounded coding worker. Stay strictly inside workdir and complete the task efficiently. Always write all summaries, ask_master questions, blocker explanations, and finish_task reports in the same language as the task prompt (English unless the task prompt is written in another language).",
  ];
  if (globalL3?.content) {
    parts.push(`## Standing Rules (L3 v${globalL3.version})\n${globalL3.content}`);
  }
  if (repoL3?.content) {
    parts.push(`## Repo Rules (L3 v${repoL3.version})\n${repoL3.content}`);
  }
  if (l2Hits.length > 0) {
    const lines = l2Hits.map((m) => `- [${m.signature}] Cause: ${m.root_cause} | Fix: ${m.resolution}`);
    parts.push(`## Relevant Fix Bank (L2)\n${lines.join("\n")}`);
  }
  return { systemPrompt: parts.join("\n\n"), l2Hits };
}

export interface WorkerPromptOptions {
  workdir: string;
  sharedPaths?: string[];
  ownedPaths?: string[];
  prefetchedCompleteFiles?: string[];
  scripts?: Record<string, string>;
}

export function buildWorkerInstructions(options: WorkerPromptOptions): string {
  const {
    workdir,
    sharedPaths = [],
    ownedPaths = [],
    prefetchedCompleteFiles = [],
    scripts,
  } = options;
  const scriptNames = Object.keys(scripts ?? {});
  const sections: string[] = [];

  // 1. Scope & Preloaded Context
  const scopeLines: string[] = [];
  if (prefetchedCompleteFiles.length > 0) {
    scopeLines.push(`- Preloaded COMPLETE files (${prefetchedCompleteFiles.length}): already included with line numbers under '## Pre-selected Files' — do NOT call read_file on them again.`);
  }
  if (ownedPaths.length > 0) {
    scopeLines.push(`- Owned paths: ${ownedPaths.join(", ")}. Stay strictly focused on these paths; do NOT roam into unrelated directories, languages, or subsystems (such as backend/Rust or i18n files) unless a task requirement or failing check explicitly points there.`);
  }
  if (scopeLines.length > 0) {
    sections.push(`## Scope & Context\n${scopeLines.join("\n")}`);
  }

  // 2. Ordered Execution Workflow
  const readBudgetHint = prefetchedCompleteFiles.length > 0
    ? "within 1-2 turns (primary files are already preloaded)"
    : "in as few batched turns as possible (hard stop after " + EXPLORE_STOP_TURNS + " read-only turns)";
  const workflowSteps: string[] = [
    `1. Inspect: Review '## Pre-selected Files' first. If additional lookups are truly needed, batch all read_file/search_text calls together ${readBudgetHint}. Use literal text and narrow paths in search_text.`,
    "2. Edit: Apply your planned changes with edit_file/write_file, batching independent file edits in the same turn rather than one file per turn.",
    scriptNames.length > 0
      ? `3. Verify: Run declared scripts (${scriptNames.join(", ")}) via run_script and fix any failures.`
      : "3. Verify: Confirm your edits satisfy every task requirement.",
    "4. Finish: As soon as all required changes are in place and checks pass, call finish_task immediately on the next turn — do NOT re-read files, refactor, or polish passing code.",
  ];
  sections.push(`## Execution Workflow\n${workflowSteps.join("\n")}`);

  // 3. Test Quality & Guardrails
  const rules: string[] = [
    "- Behavioral tests only: test real runtime behavior, rendered output, or public APIs — never read source files to grep/assert strings or symbol names.",
    "- Verify actual component/SSR empty and default states in code before writing assertions; never guess markup.",
    "- Always reset or restore global stores, singletons, mocks, timers, and env state in beforeEach/afterEach (or finally) so the full test suite stays isolated.",
    "- If a failing check points to files outside owned_paths, call ask_master immediately to request allow_paths rather than editing around it.",
    `- Read-only guardrails: the harness stops after ${EXPLORE_STOP_TURNS} pre-write read-only turns or ${POST_WRITE_EXPLORE_STOP_TURNS} consecutive post-write read-only turns.`,
    scriptNames.length > 0
      ? `- Unverified-edit guardrail: run declared scripts (${scriptNames.join(", ")}) after each cohesive batch of edits; the harness stops after ${UNVERIFIED_EDIT_STOP_TURNS} turns of editing without running a check.`
      : `- Unverified-edit guardrail: verify your changes and call finish_task promptly after editing.`,
    "- If repeated edit_file patches cause syntax errors or bloat, rewrite the affected file cleanly with write_file instead of stacking small patches.",
  ];
  sections.push(`## Quality & Guardrails\n${rules.join("\n")}`);

  // 4. Worktree Map
  sections.push(describeWorktree(workdir, sharedPaths));

  return sections.join("\n\n");
}

export function describeWorktree(workdir: string, sharedPaths: string[] = []): string {
  let entries: string[] = [];
  try {
    entries = readdirSync(workdir, { withFileTypes: true })
      .filter((entry) => entry.name !== ".git")
      .slice(0, 60)
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
  } catch {
    entries = [];
  }
  const available = [...new Set(["node_modules", ...sharedPaths])].filter((rel) => existsSync(join(workdir, rel)));
  const dependencies = available.length
    ? `Linked dependency directories available: ${available.join(", ")} (linked from the source repo; do not run install).`
    : "No linked node_modules detected in this worktree; run the declared install script if needed.";
  return `## Worktree Map\nTop-level entries: ${entries.length ? entries.join(", ") : "empty"}.\n${dependencies}`;
}

function normalizeRelPath(rel: string): string {
  return rel.trim().replace(/^\.\//, "").replace(/\\/g, "/");
}

export function packFilesContextWithMeta(
  workdir: string,
  files: string[],
  isolated: boolean,
  linkedRoots: string[] = [],
  prefetchFiles: string[] = [],
): { text: string; completeFiles: string[] } {
  const ordered = [...new Set([...prefetchFiles, ...files])].slice(0, 15);
  if (!ordered.length) return { text: "", completeFiles: [] };
  const chunks: string[] = [];
  const completeFiles: string[] = [];
  const omitted: string[] = [];
  let total = 0;
  const maxFileBytes = 64_000;
  const maxTotalChars = 110_000;
  for (const rel of ordered) {
    try {
      const abs = safePath(workdir, rel, isolated, linkedRoots);
      const st = statSync(abs);
      if (!st.isFile()) continue;
      if (st.size > maxFileBytes) {
        omitted.push(`${rel} (${st.size} bytes)`);
        continue;
      }
      const raw = readFileSync(abs, "utf8");
      const lines = raw.split("\n");
      const totalLines = lines.length;
      const numbered = lines.map((line, i) => `${i + 1}: ${line}`).join("\n");
      if (total + numbered.length <= maxTotalChars) {
        total += numbered.length;
        completeFiles.push(normalizeRelPath(rel));
        chunks.push(`### ${rel} (COMPLETE: lines 1-${totalLines} of ${totalLines} - do NOT call read_file on this file)\n\`\`\`\n${numbered}\n\`\`\``);
        continue;
      }
      const remaining = maxTotalChars - total;
      if (remaining > 2_000) {
        const slicedLines: string[] = [];
        let acc = 0;
        for (let i = 0; i < lines.length; i += 1) {
          const formatted = `${i + 1}: ${lines[i]}`;
          if (acc + formatted.length + 1 > remaining) break;
          slicedLines.push(formatted);
          acc += formatted.length + 1;
        }
        if (slicedLines.length > 0) {
          total += acc;
          chunks.push(`### ${rel} (TRUNCATED: lines 1-${slicedLines.length} of ${totalLines} - only call read_file with start_line: ${slicedLines.length + 1} if needed)\n\`\`\`\n${slicedLines.join("\n")}\n\`\`\``);
          continue;
        }
      }
      omitted.push(rel);
    } catch {
      continue;
    }
  }
  if (!chunks.length) return { text: "", completeFiles: [] };
  const note = "Files marked COMPLETE already have every line included with line numbers - do NOT call read_file on them again. Start planning or editing directly.";
  const skipped = omitted.length ? `\nOmitted due to size/budget (use read_file if needed): ${omitted.join(", ")}` : "";
  return {
    text: `\n\n## Pre-selected Files\n${note}${skipped}\n\n${chunks.join("\n\n")}`,
    completeFiles,
  };
}

export function packFilesContext(
  workdir: string,
  files: string[],
  isolated: boolean,
  linkedRoots: string[] = [],
  prefetchFiles: string[] = [],
): string {
  return packFilesContextWithMeta(workdir, files, isolated, linkedRoots, prefetchFiles).text;
}
