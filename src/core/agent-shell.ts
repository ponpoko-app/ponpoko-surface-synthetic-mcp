export async function runShell(cwd: string, command: string, timeoutMs: number, signal?: AbortSignal): Promise<{ code: number; output: string }> {
  const shell = process.platform === "win32" ? ["cmd.exe", "/c", command] : ["sh", "-lc", command];
  const proc = Bun.spawn(shell, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    detached: process.platform !== "win32",
    env: { ...process.env, CI: "1" },
  });

  const killGroup = () => {
    if (process.platform !== "win32") {
      try {
        process.kill(-proc.pid, "SIGKILL");
        return;
      } catch {}
    }
    try {
      proc.kill("SIGKILL");
    } catch {}
  };

  let timedOut = false;
  let cancelled = false;
  const onAbort = () => {
    cancelled = true;
    killGroup();
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    killGroup();
  }, timeoutMs);

  const [stdoutText, stderrText, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    if (proc.exitCode === null) killGroup();
  });

  const combined = `${stdoutText}\n${stderrText}`.trim();
  const capped = combined.length > 8000 ? `${combined.slice(0, 8000)}\n...[truncated]` : combined;
  if (cancelled) {
    return {
      code: 130,
      output: `Command cancelled by frontier${capped ? `\n${capped}` : ""}`,
    };
  }
  if (timedOut) {
    return {
      code: 124,
      output: `Command timed out after ${timeoutMs}ms (stage: acceptance_command)${capped ? `\n${capped}` : ""}`,
    };
  }
  return { code: exitCode ?? 1, output: capped };
}

