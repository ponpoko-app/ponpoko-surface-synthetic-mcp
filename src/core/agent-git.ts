export function gitWorktreeEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_NAMESPACE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete env[key];
  return env;
}

export async function runGit(
  cwd: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number; outputFd?: number; stdin?: string | Uint8Array; signal?: AbortSignal } = {},
) {
  if (options.signal?.aborted) {
    return { stdout: "", stderr: "Cancelled by frontier.", exitCode: 130 };
  }
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: options.env,
    timeout: options.timeout,
    stdin: options.stdin !== undefined ? new Response(options.stdin) : undefined,
    stdout: options.outputFd ?? "pipe",
    stderr: "pipe",
  });
  const onAbort = () => {
    try {
      proc.kill("SIGKILL");
    } catch {}
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      options.outputFd === undefined ? new Response(proc.stdout as ReadableStream<Uint8Array>).text() : "",
      new Response(proc.stderr).text(), proc.exited,
    ]);
    return { stdout, stderr, exitCode: options.signal?.aborted ? 130 : exitCode };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }
}

