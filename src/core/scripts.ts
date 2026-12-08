import { createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ChangedFileDiagnostics, extractExistingDiagnosticPaths } from "./diagnostics.ts";

export class HeadTailBuffer {
  private readonly maxChars: number;
  private readonly headBudget: number;
  private readonly tailBudget: number;
  private head = "";
  private tail = "";
  private totalChars = 0;

  constructor(maxChars: number) {
    this.maxChars = Math.max(64, maxChars);
    this.headBudget = Math.floor(this.maxChars * 0.55);
    this.tailBudget = this.maxChars - this.headBudget;
  }

  push(text: string): void {
    if (!text) return;
    this.totalChars += text.length;
    if (this.head.length < this.headBudget) {
      const take = this.headBudget - this.head.length;
      this.head += text.slice(0, take);
      const rest = text.slice(take);
      if (rest) this.tail = (this.tail + rest).slice(-this.tailBudget);
    } else {
      this.tail = (this.tail + text).slice(-this.tailBudget);
    }
  }

  render(): string {
    if (this.totalChars <= this.maxChars) {
      return `${this.head}${this.tail}`;
    }
    const omitted = Math.max(0, this.totalChars - this.head.length - this.tail.length);
    return `${this.head}\n\n...[${omitted} chars omitted; showing head+tail]...\n\n${this.tail}`;
  }
}

export interface ScriptExecution {
  command: string;
  exit_code: number;
  output: string;
  timed_out: boolean;
  duration_ms: number;
  log_path: string;
  related_output?: string;
  failing_files?: string[];
}

function terminate(proc: { pid: number; kill: (signal?: string) => void }): void {
  if (process.platform !== "win32") {
    try {
      process.kill(-proc.pid, "SIGKILL");
      return;
    } catch {}
  }
  try {
    proc.kill("SIGKILL");
  } catch {}
}

export async function executeScript(options: {
  cwd: string;
  command: string;
  timeoutMs: number;
  maxOutputChars: number;
  logPath: string;
  changedFiles?: string[];
  signal?: AbortSignal;
}): Promise<ScriptExecution> {
  mkdirSync(dirname(options.logPath), { recursive: true });
  const log = createWriteStream(options.logPath, { flags: "w", mode: 0o600 });
  const shell = process.platform === "win32" ? ["cmd.exe", "/c", options.command] : ["sh", "-lc", options.command];
  const proc = Bun.spawn(shell, {
    cwd: options.cwd,
    env: { ...process.env, CI: "1", NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
    detached: process.platform !== "win32",
  });
  const started = performance.now();
  const buffer = new HeadTailBuffer(options.maxOutputChars);
  const diagBuffer = new HeadTailBuffer(32_000);
  let timedOut = false;
  let cancelled = false;
  const onAbort = () => {
    cancelled = true;
    terminate(proc);
  };
  if (options.signal?.aborted) {
    onAbort();
  } else {
    options.signal?.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    terminate(proc);
  }, options.timeoutMs);

  const collect = async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const diagnostics = new ChangedFileDiagnostics(options.changedFiles ?? [], 2_000);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        buffer.push(text);
        diagBuffer.push(text);
        diagnostics.push(text);
        log.write(text);
      }
      const text = decoder.decode();
      if (text) {
        buffer.push(text);
        diagBuffer.push(text);
        diagnostics.push(text);
        log.write(text);
      }
    } finally {
      reader.releaseLock();
    }
    diagnostics.end();
    return diagnostics.output();
  };

  log.write(`$ ${options.command}\n`);
  try {
    const streams = Promise.all([
      collect(proc.stdout as ReadableStream<Uint8Array>),
      collect(proc.stderr as ReadableStream<Uint8Array>),
    ]);
    const exitCode = await proc.exited;
    terminate(proc);
    const related = (await streams).filter(Boolean).join("\n");
    const rendered = buffer.render().trim();
    const failed = (cancelled ? 130 : timedOut ? 124 : exitCode) !== 0;
    const failingFiles = failed
      ? extractExistingDiagnosticPaths(diagBuffer.render() || rendered, options.cwd, options.command)
      : [];
    const result: ScriptExecution = {
      command: options.command,
      exit_code: cancelled ? 130 : timedOut ? 124 : exitCode,
      output: cancelled ? `${rendered}\n[cancelled by frontier]`.trim() : rendered,
      timed_out: timedOut,
      duration_ms: Math.round(performance.now() - started),
      log_path: options.logPath,
      ...(related ? { related_output: related.slice(0, 3_500) } : {}),
      ...(failingFiles.length ? { failing_files: failingFiles } : {}),
    };
    log.write(`\n[exit ${result.exit_code}${result.timed_out ? ", timed out" : ""}${cancelled ? ", cancelled" : ""}]\n`);
    return result;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    if (proc.exitCode === null) terminate(proc);
    await new Promise<void>((resolve) => log.end(resolve));
  }
}
