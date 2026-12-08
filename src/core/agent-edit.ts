import { extname } from "node:path";

const CODE_EXTENSIONS = new Set([
  ".rs", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".go", ".java", ".c", ".h", ".cc", ".cpp", ".hpp",
  ".cs", ".swift", ".kt", ".scala", ".php", ".css", ".scss", ".json",
]);

export interface UniqueEditResult {
  nextContent: string;
  changed: boolean;
  editedStartLine: number;
  editedEndLine: number;
  snippet: string;
}

function normalizeLineEnd(line: string): string {
  return line.replace(/[ \t\r]+$/, "");
}

function findClosestLineHint(contentLines: string[], target: string): string {
  const anchor = target.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  if (!anchor) return "";

  let bestIdx = -1;
  let bestScore = 0;

  // 1. Exact trimmed line match
  for (let i = 0; i < contentLines.length; i += 1) {
    if (contentLines[i].trim() === anchor) {
      bestIdx = i;
      bestScore = 1;
      break;
    }
  }

  // 2. Token overlap match if no exact trimmed match
  if (bestIdx === -1) {
    const anchorTokens = new Set((anchor.match(/\w+/g) ?? []).map((t) => t.toLowerCase()));
    if (anchorTokens.size > 0) {
      for (let i = 0; i < contentLines.length; i += 1) {
        const lineTokens = (contentLines[i].match(/\w+/g) ?? []).map((t) => t.toLowerCase());
        if (!lineTokens.length) continue;
        let overlap = 0;
        for (const tok of lineTokens) {
          if (anchorTokens.has(tok)) overlap += 1;
        }
        const score = overlap / Math.max(anchorTokens.size, lineTokens.length);
        if (score > bestScore && score >= 0.4) {
          bestScore = score;
          bestIdx = i;
        }
      }
    }
  }

  if (bestIdx === -1) return "";
  const from = Math.max(0, bestIdx - 1);
  const to = Math.min(contentLines.length - 1, bestIdx + 1);
  const snippet = contentLines
    .slice(from, to + 1)
    .map((line, idx) => `${from + idx + 1}: ${line}`)
    .join("\n")
    .slice(0, 240);
  return ` Closest match near line ${bestIdx + 1}:\n${snippet}`;
}

export function applyUniqueEdit(
  content: string,
  target: string,
  replacement: string,
  filePath: string,
): UniqueEditResult {
  if (!target) {
    throw new Error(`Target string is empty for '${filePath}'.`);
  }

  let firstIdx = -1;
  let targetLen = target.length;

  if (content.includes(target)) {
    firstIdx = content.indexOf(target);
    let count = 0;
    let searchFrom = 0;
    while (searchFrom <= content.length) {
      const idx = content.indexOf(target, searchFrom);
      if (idx === -1) break;
      count += 1;
      searchFrom = idx + Math.max(1, target.length);
      if (count > 3) break;
    }
    if (count > 1) {
      throw new Error(
        `Target string matched ${count > 3 ? "multiple" : count} places in '${filePath}'. Include more surrounding lines so target is unique.`,
      );
    }
  } else if (target.trim().length > 0) {
    const contentLines = content.split("\n");
    const targetLines = target.split(/\r?\n/);
    const normTarget = targetLines.map(normalizeLineEnd);
    const matches: number[] = [];
    for (let i = 0; i <= contentLines.length - normTarget.length; i += 1) {
      let ok = true;
      for (let j = 0; j < normTarget.length; j += 1) {
        if (normalizeLineEnd(contentLines[i + j]) !== normTarget[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matches.push(i);
        if (matches.length > 3) break;
      }
    }
    if (matches.length > 1) {
      throw new Error(
        `Target string matched ${matches.length > 3 ? "multiple" : matches.length} places in '${filePath}' (after normalizing trailing whitespace). Include more surrounding lines so target is unique.`,
      );
    }
    if (matches.length === 1) {
      const startLine = matches[0];
      let offset = 0;
      for (let i = 0; i < startLine; i += 1) {
        offset += contentLines[i].length + 1;
      }
      const matchedSlice = contentLines.slice(startLine, startLine + normTarget.length).join("\n");
      firstIdx = offset;
      targetLen = matchedSlice.endsWith("\r") ? matchedSlice.length - 1 : matchedSlice.length;
    }
  }

  if (firstIdx === -1) {
    const contentLines = content.split(/\r?\n/);
    const anchor = target.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? target.slice(0, 60);
    const closestHint = findClosestLineHint(contentLines, target);
    throw new Error(`Target string not found in '${filePath}' (looking for "${anchor.slice(0, 60)}").${closestHint}`);
  }

  const effectiveReplacement = content.includes("\r\n") && !replacement.includes("\r\n")
    ? replacement.replace(/\n/g, "\r\n")
    : replacement;
  const nextContent = content.slice(0, firstIdx) + effectiveReplacement + content.slice(firstIdx + targetLen);
  const changed = nextContent !== content;
  const editedStartLine = content.slice(0, firstIdx).split("\n").length;
  const replacementLines = effectiveReplacement.split("\n").length;
  const editedEndLine = editedStartLine + Math.max(0, replacementLines - 1);
  const lines = nextContent.split("\n");
  const from = Math.max(1, editedStartLine - 4);
  const to = Math.min(lines.length, editedEndLine + 4);
  const snippet = lines
    .slice(from - 1, to)
    .map((line, i) => `${from + i}: ${line}`)
    .join("\n")
    .slice(0, 1_500);
  return { nextContent, changed, editedStartLine, editedEndLine, snippet };
}

interface DelimiterCounts {
  brace: number;
  paren: number;
  bracket: number;
  dip: boolean;
}

function scanDelimiters(source: string, isRust: boolean): DelimiterCounts {
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let dip = false;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      const nl = source.indexOf("\n", i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "`") {
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") { i += 2; continue; }
        if (source[i] === ch) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      if (isRust) {
        if (next === "\\") {
          const close = source.indexOf("'", i + 2);
          if (close !== -1 && close - i <= 10) { i = close + 1; continue; }
        } else if (next && source[i + 2] === "'") {
          i += 3;
          continue;
        }
        i += 1;
        continue;
      }
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") { i += 2; continue; }
        if (source[i] === "'") { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === "{") brace += 1;
    else if (ch === "}") { brace -= 1; if (brace < 0) dip = true; }
    else if (ch === "(") paren += 1;
    else if (ch === ")") { paren -= 1; if (paren < 0) dip = true; }
    else if (ch === "[") bracket += 1;
    else if (ch === "]") { bracket -= 1; if (bracket < 0) dip = true; }
    i += 1;
  }
  return { brace, paren, bracket, dip };
}

export function checkDelimiterBalance(filePath: string, before: string, after: string): string | null {
  const ext = extname(filePath.trim()).toLowerCase();
  if (!CODE_EXTENSIONS.has(ext)) return null;
  const isRust = ext === ".rs";
  const b = scanDelimiters(before, isRust);
  const a = scanDelimiters(after, isRust);
  const issues: string[] = [];
  if (a.brace !== 0 && Math.abs(a.brace) > Math.abs(b.brace)) issues.push(`{}: ${a.brace > 0 ? `+${a.brace}` : a.brace}`);
  if (a.paren !== 0 && Math.abs(a.paren) > Math.abs(b.paren)) issues.push(`(): ${a.paren > 0 ? `+${a.paren}` : a.paren}`);
  if (a.bracket !== 0 && Math.abs(a.bracket) > Math.abs(b.bracket)) issues.push(`[]: ${a.bracket > 0 ? `+${a.bracket}` : a.bracket}`);
  if (!issues.length && a.dip && !b.dip) issues.push("unexpected closing delimiter");
  if (!issues.length) return null;
  return `[Syntax balance warning] Delimiter balance in '${filePath}' became unbalanced (${issues.join(", ")}) — inspect the edited snippet before running checks.`;
}
