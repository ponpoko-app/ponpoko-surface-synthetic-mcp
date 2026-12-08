import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { runShell } from "./agent-tools.ts";
import { HeadTailBuffer } from "./scripts.ts";

export interface VerificationCheck {
  command: string;
  exit_code: number;
  output: string;
}

function normalizeSegment(segment: string, workdir: string): string {
  const leading = /^\s*/.exec(segment)?.[0] ?? "";
  const body = segment.slice(leading.length).trimEnd();
  const match = /^bun test((?:\s+[^\s;&|]+)+)$/.exec(body);
  if (!match) return segment;
  const tokens = match[1].trim().split(/\s+/);
  if (tokens.some((token) => token.startsWith("-") || token.startsWith("./") || token.startsWith("/") || token.startsWith(".."))) return segment;
  let changed = false;
  const prefixed = tokens.map((token) => {
    if (!existsSync(resolve(workdir, token))) return token;
    changed = true;
    return `./${token}`;
  });
  return changed ? `${leading}bun test ${prefixed.join(" ")}` : segment;
}

export function normalizeAcceptanceCommand(command: string, workdir: string): string {
  return command.split("&&").map((segment) => normalizeSegment(segment, workdir)).join("&&");
}

export async function runAcceptanceChecks(
  workdir: string,
  commands: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ checks: VerificationCheck[]; output: string; passed: boolean }> {
  const checks: VerificationCheck[] = [];
  for (const command of commands) {
    if (signal?.aborted) break;
    const normalized = normalizeAcceptanceCommand(command, workdir);
    const result = await runShell(workdir, normalized, timeoutMs, signal);
    const buf = new HeadTailBuffer(6_000);
    buf.push(result.output);
    checks.push({ command: normalized, exit_code: result.code, output: buf.render() });
  }
  return {
    checks,
    output: checks.map((check) => `$ ${check.command}\nexit=${check.exit_code}\n${check.output}`).join("\n\n"),
    passed: checks.length > 0 && checks.every((check) => check.exit_code === 0),
  };
}
