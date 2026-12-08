import type { Database } from "bun:sqlite";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { resolveApiKey } from "./credentials.ts";
import { getSettings, recordInvocation, type ReasoningEffort } from "./db.ts";
import { MODEL_CALL_TIMEOUT_MS, ModelStreamStallError, TransientUpstreamError, chatCompletion, stepDownReasoningEffort } from "./synthetic.ts";

function requireApiKey(env: NodeJS.ProcessEnv): string {
  const { apiKey } = resolveApiKey(env);
  if (!apiKey) throw new Error("Synthetic API key is not configured. Open the Synthetic MCP surface in Ponpoko to save your API key (or set SYNTHETIC_API_KEY).");
  return apiKey;
}

function requestedOutputTokens(requested: number | undefined, fallback: number, ceiling: number): number {
  if (requested === undefined) return Math.min(fallback, ceiling);
  if (!Number.isInteger(requested) || requested < 1) throw new Error("max_tokens must be a positive integer.");
  return Math.min(requested, ceiling);
}

const DIFF_EXCLUDE_PATHSPECS = [
  ":!*.lock",
  ":!*package-lock.json",
  ":!*yarn.lock",
  ":!*pnpm-lock.yaml",
  ":!*Cargo.lock",
  ":!*bun.lock",
  ":!*.min.js",
  ":!*.min.css",
  ":!*.svg",
  ":!*.map",
];

const UNTRACKED_ASSET_SKIP_RE = /\.(?:svg|map|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|pdf|zip|tgz|gz)$/i;

const LOW_PRIORITY_DIFF_RE = /\.(?:json|snap|svg|md|txt|csv|tsv|tgz|png|jpg|jpeg|webp|ico)$/i;
const LOW_PRIORITY_FILE_CAP = 12_000;
export const MAX_FILE_DIFF_CAP = 100_000;
const DEFAULT_REVIEW_MAX_CHUNKS = 6;
export const REVIEW_DIFF_TIMEOUT_MS = 150_000;

function resolveReviewDiffBudgetMs(env: NodeJS.ProcessEnv): number {
  const override = Number(env.SYNTHETIC_REVIEW_DIFF_TIMEOUT_MS);
  if (Number.isFinite(override) && override >= 50) return Math.min(MODEL_CALL_TIMEOUT_MS, Math.round(override));
  return REVIEW_DIFF_TIMEOUT_MS;
}

function splitTextByLines(text: string, maxLen: number): string[] {
  if (text.length <= maxLen) return [text];
  const lines = text.split("\n");
  const parts: string[] = [];
  let buf = "";
  for (let i = 0; i < lines.length; i += 1) {
    const line = i < lines.length - 1 ? `${lines[i]}\n` : lines[i];
    if (line.length > maxLen) {
      if (buf) {
        parts.push(buf);
        buf = "";
      }
      for (let offset = 0; offset < line.length; offset += maxLen) {
        parts.push(line.slice(offset, offset + maxLen));
      }
      continue;
    }
    if (buf.length > 0 && buf.length + line.length > maxLen) {
      parts.push(buf);
      buf = line;
    } else {
      buf += line;
    }
  }
  if (buf) parts.push(buf);
  return parts;
}

function splitLargeFileDiff(section: string, cap: number): string[] {
  if (section.length <= cap) return [section];
  const hunkSplit = section.split(/(?=^@@ )/m);
  if (hunkSplit.length <= 1) {
    return splitTextByLines(section, cap);
  }
  const header = hunkSplit[0] ?? "";
  const hunks = hunkSplit.slice(1);
  if (header.length >= cap - 256) {
    return splitTextByLines(section, cap);
  }

  const pieces: string[] = [];
  let current = header;
  for (const hunk of hunks) {
    if (current.length > header.length && current.length + hunk.length > cap) {
      pieces.push(current);
      current = header;
    }
    if (header.length + hunk.length <= cap) {
      current += hunk;
      continue;
    }
    if (current.length > header.length) {
      pieces.push(current);
      current = header;
    }
    // Single hunk exceeds cap (e.g. large new file): split cleanly on line boundaries with header preserved.
    const firstNewline = hunk.indexOf("\n");
    const hunkHeader = firstNewline >= 0 ? hunk.slice(0, firstNewline + 1) : "";
    const hunkBody = firstNewline >= 0 ? hunk.slice(firstNewline + 1) : hunk;
    const continuationHeader = hunkHeader.replace(/\r?\n$/, " (continued)\n");
    const firstBudget = Math.max(256, cap - header.length - hunkHeader.length);
    const contBudget = Math.max(256, cap - header.length - continuationHeader.length);
    const bodySlices = splitTextByLines(hunkBody, Math.min(firstBudget, contBudget));
    for (let i = 0; i < bodySlices.length; i += 1) {
      const prefix = i === 0 ? `${header}${hunkHeader}` : `${header}${continuationHeader}`;
      pieces.push(`${prefix}${bodySlices[i]}`);
    }
  }
  if (current.length > header.length) pieces.push(current);
  return pieces.length ? pieces : [section.slice(0, cap)];
}

export function chunkDiffForReview(
  rawDiff: string,
  cap: number,
  maxChunks = DEFAULT_REVIEW_MAX_CHUNKS,
): { chunks: string[]; truncated: boolean; truncatedFiles: string[] } {
  const effectiveCap = Math.max(256, cap);
  if (!rawDiff.includes("\ndiff --git ") && !rawDiff.startsWith("diff --git ")) {
    const parts = splitTextByLines(rawDiff, effectiveCap);
    const truncated = parts.length > maxChunks;
    const chunks = parts.slice(0, maxChunks);
    if (truncated && chunks.length > 0) {
      chunks[chunks.length - 1] = `${chunks[chunks.length - 1]}\n...[diff truncated]`;
    }
    return { chunks, truncated, truncatedFiles: [] };
  }
  const sections = rawDiff.split(/(?=^diff --git )/m).filter((s) => s.trim().length > 0);
  const scored = sections.map((section, index) => {
    const firstLine = section.split("\n", 1)[0] ?? "";
    const match = firstLine.match(/^diff --git a\/.+ b\/(.+)$/);
    const file = match?.[1] ?? "";
    const lowPriority = LOW_PRIORITY_DIFF_RE.test(file);
    return { section, file, index, lowPriority };
  });
  scored.sort((a, b) => Number(a.lowPriority) - Number(b.lowPriority) || a.index - b.index);

  const chunks: string[] = [];
  const truncatedFilesSet = new Set<string>();
  let current: string[] = [];
  let used = 0;
  let truncated = false;

  for (const item of scored) {
    let pieces: string[];
    if (item.lowPriority && item.section.length > LOW_PRIORITY_FILE_CAP) {
      const limit = Math.min(LOW_PRIORITY_FILE_CAP, effectiveCap);
      pieces = [`${item.section.slice(0, limit)}\n...[low-priority file diff truncated; ${item.section.length} chars total]\n`];
      truncated = true;
      if (item.file) truncatedFilesSet.add(item.file);
    } else {
      let section = item.section;
      if (section.length > MAX_FILE_DIFF_CAP) {
        section = `${section.slice(0, MAX_FILE_DIFF_CAP)}\n...[file diff capped at ${MAX_FILE_DIFF_CAP} chars to prevent OOM; ${item.section.length} chars total]\n`;
        truncated = true;
        if (item.file) truncatedFilesSet.add(item.file);
      }
      pieces = section.length > effectiveCap ? splitLargeFileDiff(section, effectiveCap) : [section];
    }

    for (const piece of pieces) {
      if (chunks.length >= maxChunks) {
        truncated = true;
        if (item.file) truncatedFilesSet.add(item.file);
        break;
      }
      if (used > 0 && used + piece.length > effectiveCap) {
        chunks.push(current.join(""));
        current = [];
        used = 0;
        if (chunks.length >= maxChunks) {
          truncated = true;
          if (item.file) truncatedFilesSet.add(item.file);
          break;
        }
      }
      if (piece.length > effectiveCap) {
        current.push(`${piece.slice(0, effectiveCap)}\n...[diff truncated]`);
        used = effectiveCap;
        truncated = true;
        if (item.file) truncatedFilesSet.add(item.file);
      } else {
        current.push(piece);
        used += piece.length;
      }
    }
  }
  if (current.length && chunks.length < maxChunks) chunks.push(current.join(""));
  return { chunks, truncated, truncatedFiles: [...truncatedFilesSet] };
}

export function budgetDiffForReview(rawDiff: string, cap: number): { text: string; truncated: boolean } {
  const { chunks, truncated } = chunkDiffForReview(rawDiff, cap, 1);
  return { text: chunks[0] ?? "", truncated };
}

export async function toolReviewDiff(
  db: Database,
  args: { repo_path?: string; git_range?: string; diff?: string; focus?: string; include_untracked?: boolean; max_chars?: number; max_tokens?: number; files?: string[]; model?: string; fallback_model?: string; reasoning_effort?: ReasoningEffort },
  env: NodeJS.ProcessEnv = process.env,
) {
  const apiKey = requireApiKey(env);
  const settings = getSettings(db);
  const requestedModel = args.model?.trim() || settings.model;
  const fallbackModel = args.fallback_model?.trim() || undefined;
  const cap = args.max_chars ?? 48_000;
  const maxTokens = requestedOutputTokens(args.max_tokens, Math.min(16_384, settings.max_output_tokens), settings.max_output_tokens);
  const requestedFiles = Array.isArray(args.files)
    ? args.files.map((f) => String(f).trim().replace(/^\.\//, "").replace(/\\/g, "/")).filter(Boolean)
    : [];

  let diffText = args.diff ?? "";
  const filesReviewed: string[] = [];
  const skippedFiles: Array<{ file: string; reason: string }> = [];
  if (!diffText && args.repo_path) {
    const cwd = resolve(args.repo_path);
    const range = args.git_range?.trim();
    const rangeArgs = range ? range.split(/\s+/) : ["HEAD"];
    const pathspecs = requestedFiles.length ? requestedFiles : [".", ...DIFF_EXCLUDE_PATHSPECS];
    const gitArgs = ["diff", "-U8", ...rangeArgs, "--", ...pathspecs];
    const proc = Bun.spawnSync(["git", ...gitArgs], { cwd, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) {
      throw new Error(`git ${gitArgs.join(" ")} failed: ${proc.stderr.toString().trim()}`);
    }
    diffText = proc.stdout.toString();

    const namesProc = Bun.spawnSync(["git", "diff", "--name-only", ...rangeArgs, "--", ...pathspecs], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (namesProc.exitCode === 0) {
      for (const f of namesProc.stdout.toString().split(/\r?\n/)) {
        const cleaned = f.trim();
        if (cleaned) filesReviewed.push(cleaned);
      }
    }

    const shouldIncludeUntracked = args.include_untracked === true || (!range && args.include_untracked !== false);
    if (shouldIncludeUntracked) {
      const lsArgs = ["ls-files", "--others", "--exclude-standard", ...(requestedFiles.length ? ["--", ...requestedFiles] : [])];
      const untracked = Bun.spawnSync(["git", ...lsArgs], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (untracked.exitCode === 0) {
        const reviewedSet = new Set(filesReviewed);
        const rawList = untracked.stdout
          .toString()
          .split(/\r?\n/)
          .map((f) => f.trim().replace(/^\.\//, "").replace(/\\/g, "/"))
          .filter((f) => f && !reviewedSet.has(f));
        const list = requestedFiles.length ? rawList : rawList.slice(0, 10);
        const maxUntrackedBytes = requestedFiles.length ? 200_000 : 64_000;
        const untrackedChunks: string[] = [];
        for (const rel of list) {
          if (!requestedFiles.length && diffText.length + untrackedChunks.join("\n").length >= cap * DEFAULT_REVIEW_MAX_CHUNKS) break;
          try {
            const abs = resolve(cwd, rel);
            const st = statSync(abs);
            if (!st.isFile()) continue;
            if (!requestedFiles.length && UNTRACKED_ASSET_SKIP_RE.test(rel)) {
              skippedFiles.push({ file: rel, reason: "non-code asset skipped by default" });
              continue;
            }
            if (st.size > maxUntrackedBytes) {
              skippedFiles.push({ file: rel, reason: `untracked file exceeds ${Math.round(maxUntrackedBytes / 1024)}KB limit (${st.size} bytes)` });
              continue;
            }
            const buf = readFileSync(abs);
            if (buf.includes(0)) {
              skippedFiles.push({ file: rel, reason: "binary file" });
              continue;
            }
            filesReviewed.push(rel);
            reviewedSet.add(rel);
            const rawText = buf.toString("utf8");
            const textLines = rawText.split(/\r?\n/);
            const lines = textLines.map((l) => `+${l}`).join("\n");
            untrackedChunks.push(`diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${textLines.length} @@\n${lines}`);
          } catch {
            continue;
          }
        }
        if (untrackedChunks.length > 0) {
          diffText = [diffText.trimEnd(), ...untrackedChunks].filter(Boolean).join("\n\n");
        }
      }
    }

    if (requestedFiles.length) {
      const covered = (req: string) =>
        filesReviewed.some((f) => f === req || f.startsWith(`${req.replace(/\/$/, "")}/`)) ||
        skippedFiles.some((s) => s.file === req);
      for (const req of requestedFiles) {
        if (covered(req)) continue;
        try {
          const st = statSync(resolve(cwd, req));
          skippedFiles.push({ file: req, reason: st.isDirectory() ? "no changed files in directory" : "no diff changes" });
        } catch {
          skippedFiles.push({ file: req, reason: "file not found" });
        }
      }
    }
  }
  if (!diffText.trim()) {
    return {
      model: requestedModel,
      requested_model: requestedModel,
      ...(fallbackModel ? { fallback_model: fallbackModel } : {}),
      fallback_used: false,
      model_calls: 0,
      files_reviewed: filesReviewed,
      ...(skippedFiles.length ? { skipped_files: skippedFiles } : {}),
      diff_chars: 0,
      truncated: false,
      chunks_reviewed: 0,
      review: "No diff changes to review.",
      usage: { input_tokens: 0, output_tokens: 0 },
      latency_ms: 0,
    };
  }

  const diffChars = diffText.length;
  const { chunks, truncated: diffTruncated, truncatedFiles } = chunkDiffForReview(diffText, cap, DEFAULT_REVIEW_MAX_CHUNKS);
  // Release the full raw diff string early so large buffers can be reclaimed while chunks run.
  diffText = "";
  const focus = args.focus ? `\nExtra focus: ${args.focus}` : "";
  const headerEntries: Array<{ rel: string; entry: string }> = [];
  if (args.repo_path && filesReviewed.length) {
    const cwd = resolve(args.repo_path);
    let headerChars = 0;
    for (const rel of [...new Set(filesReviewed)].slice(0, 12)) {
      if (headerChars >= 4_000 || LOW_PRIORITY_DIFF_RE.test(rel)) continue;
      try {
        const abs = resolve(cwd, rel);
        const st = statSync(abs);
        if (!st.isFile() || st.size > 200_000) continue;
        const head = readFileSync(abs, "utf8").split("\n").slice(0, 25).join("\n").trim();
        if (!head) continue;
        const entry = `// ${rel} (top 25 lines)\n${head}`;
        if (headerChars + entry.length > 4_000) break;
        headerEntries.push({ rel, entry });
        headerChars += entry.length;
      } catch {
        continue;
      }
    }
  }
  const headersForChunk = (chunk: string, index: number): string => {
    if (!headerEntries.length) return "";
    const matched = chunks.length === 1
      ? headerEntries
      : headerEntries.filter(({ rel }) => chunk.includes(`b/${rel}\n`) || chunk.includes(`a/${rel} `));
    const selected = matched.length ? matched : index === 0 ? headerEntries : [];
    if (!selected.length) return "";
    return `\n\nFile headers (existing imports/declarations; do not flag symbols already imported here):\n\`\`\`\n${selected.map((item) => item.entry).join("\n\n")}\n\`\`\``;
  };
  const reqPreview = args.repo_path ? `git diff ${args.git_range ?? "HEAD"} @ ${args.repo_path}` : `raw diff (${diffChars} chars)`;
  const budgetMs = resolveReviewDiffBudgetMs(env);
  const reviewStarted = performance.now();
  const envReasoningCap = Number(env.SYNTHETIC_MAX_REASONING_DURATION_MS);
  const defaultChunkReasoningCap =
    Number.isFinite(envReasoningCap) && envReasoningCap > 0
      ? Math.round(envReasoningCap)
      : budgetMs >= 10_000
        ? Math.min(110_000, Math.floor(budgetMs * 0.75))
        : undefined;

  let modelCalls = 0;
  let fallbackUsed = false;
  try {
    const chunkResults = await Promise.allSettled(chunks.map(async (chunk, index) => {
      const partNote = chunks.length > 1 ? ` (chunk ${index + 1}/${chunks.length})` : "";
      const chunkHeaders = headersForChunk(chunk, index);
      const messages = [
        {
          role: "system" as const,
          content:
            "You are an independent code reviewer. Keep internal reasoning brief and output the final review promptly. Report only real bugs, edge cases, regressions, or security issues with file/line references in concise bullets. Do not invoke tools or attempt to run shell commands; review only the provided diff.",
        },
        { role: "user" as const, content: `Review this git diff${partNote}:${focus}${chunkHeaders}\n\`\`\`diff\n${chunk}\n\`\`\`` },
      ];
      const runChunk = async (callModel: string, effort: ReasoningEffort, remainingBudgetMs: number) => {
        modelCalls += 1;
        return chatCompletion(
          apiKey,
          {
            model: callModel,
            messages,
            temperature: 0.1,
            max_tokens: maxTokens,
            reasoning_effort: effort,
            blockFastMode: settings.block_fast_mode,
            timeoutMs: remainingBudgetMs,
            ...(defaultChunkReasoningCap !== undefined ? { maxReasoningDurationMs: Math.min(defaultChunkReasoningCap, remainingBudgetMs) } : {}),
          },
          env,
        );
      };
      const initialEffort = args.reasoning_effort ?? settings.reasoning_effort;
      const minRetryWindowMs = env.SYNTHETIC_MAX_REASONING_DURATION_MS || env.SYNTHETIC_STREAM_IDLE_TIMEOUT_MS ? 100 : 15_000;
      try {
        const completion = await runChunk(requestedModel, initialEffort, budgetMs);
        if (completion.reasoning_overflow && initialEffort !== "none") {
          const remainingMs = budgetMs - (performance.now() - reviewStarted);
          if (remainingMs >= minRetryWindowMs) {
            const callModel = fallbackModel && fallbackModel !== requestedModel ? fallbackModel : requestedModel;
            fallbackUsed ||= callModel !== requestedModel;
            const retryCompletion = await runChunk(callModel, "none", Math.max(100, Math.round(remainingMs)));
            return { completion: retryCompletion, usedFallback: callModel !== requestedModel };
          }
        }
        return { completion, usedFallback: false };
      } catch (err) {
        const remainingMs = budgetMs - (performance.now() - reviewStarted);
        const retryable = err instanceof ModelStreamStallError
          || err instanceof TransientUpstreamError
          || /timed out.*stage: model_call|stage: model_call.*timed out/i.test(err instanceof Error ? err.message : String(err));
        if (retryable && remainingMs >= minRetryWindowMs) {
          const callModel = fallbackModel && fallbackModel !== requestedModel ? fallbackModel : requestedModel;
          fallbackUsed ||= callModel !== requestedModel;
          const retryEffort = stepDownReasoningEffort(initialEffort);
          const completion = await runChunk(callModel, retryEffort, Math.max(100, Math.round(remainingMs)));
          return { completion, usedFallback: callModel !== requestedModel };
        }
        throw err;
      }
    }));

    const fulfilledCount = chunkResults.filter((item) => item.status === "fulfilled").length;
    if (fulfilledCount === 0) {
      const firstRejected = chunkResults.find((item): item is PromiseRejectedResult => item.status === "rejected");
      throw firstRejected?.reason ?? new Error("Diff review failed.");
    }

    const reviews: string[] = [];
    let totalIn = 0;
    let totalOut = 0;
    let resolvedModel = requestedModel;
    for (let index = 0; index < chunkResults.length; index += 1) {
      const outcome = chunkResults[index];
      if (outcome.status === "fulfilled") {
        const res = outcome.value.completion;
        resolvedModel = res.model;
        totalIn += res.input_tokens;
        totalOut += res.output_tokens;
        reviews.push(chunks.length > 1 ? `### Chunk ${index + 1}/${chunks.length}\n${res.content}` : res.content);
      } else {
        const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        reviews.push(`### Chunk ${index + 1}/${chunks.length}\n[Skipped: ${reason}]`);
      }
    }
    const partial = fulfilledCount < chunks.length;
    const truncated = diffTruncated || partial;
    const wallLatencyMs = Math.round(performance.now() - reviewStarted);
    const mergedReview = reviews.join("\n\n");

    recordInvocation(db, {
      tool: "synthetic_review_diff",
      model: resolvedModel,
      status: "ok",
      latency_ms: wallLatencyMs,
      input_tokens: totalIn,
      output_tokens: totalOut,
      request_preview: reqPreview,
      response_preview: mergedReview,
      error_message: null,
    });

    return {
      model: resolvedModel,
      requested_model: requestedModel,
      ...(fallbackModel ? { fallback_model: fallbackModel } : {}),
      fallback_used: fallbackUsed,
      model_calls: modelCalls,
      files_reviewed: filesReviewed,
      ...(skippedFiles.length ? { skipped_files: skippedFiles } : {}),
      diff_chars: diffChars,
      truncated,
      ...(truncatedFiles.length ? { truncated_files: truncatedFiles } : {}),
      chunks_reviewed: fulfilledCount,
      ...(partial ? { chunks_total: chunks.length, partial: true } : {}),
      review: mergedReview,
      usage: { input_tokens: totalIn, output_tokens: totalOut },
      latency_ms: wallLatencyMs,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    recordInvocation(db, {
      tool: "synthetic_review_diff",
      model: requestedModel,
      status: "error",
      latency_ms: Math.round(performance.now() - reviewStarted),
      input_tokens: 0,
      output_tokens: 0,
      request_preview: reqPreview,
      response_preview: "",
      error_message: message,
    });
    throw err;
  } finally {
    chunks.length = 0;
    headerEntries.length = 0;
    if (diffChars >= 50_000 && typeof Bun !== "undefined" && typeof Bun.gc === "function") {
      Bun.gc(false);
    }
  }
}

