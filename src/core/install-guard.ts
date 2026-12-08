import { SURFACE_ID } from "./paths.ts";

export interface SurfaceProcess {
  pid: number;
  command: string;
}

export function matchSurfaceProcesses(list: string, marker: string): SurfaceProcess[] {
  const found: SurfaceProcess[] = [];
  for (const line of list.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match || !match[2].includes(marker)) continue;
    found.push({ pid: Number(match[1]), command: match[2].trim() });
  }
  return found;
}

export function findSurfaceProcesses(marker = `surfaces/${SURFACE_ID}/bin`): SurfaceProcess[] {
  try {
    const listed = Bun.spawnSync(["ps", "-A", "-ww", "-o", "pid=,command="], { stdout: "pipe", stderr: "ignore" });
    if (listed.exitCode !== 0) return [];
    return matchSurfaceProcesses(listed.stdout.toString(), marker).filter((entry) => entry.pid !== process.pid);
  } catch {
    return [];
  }
}

export function describeSurfaceProcesses(found: SurfaceProcess[], installDir: string): string {
  const pids = found.map((entry) => `${entry.pid}`).join(", ");
  return [
    `warning: the installed surface is still running from ${installDir} (pid ${pids}).`,
    "That process keeps executing the bundle it started with, so a build or reinstall does not reach it.",
    "Close the MCP client (or quit the surface) and install again, otherwise the old code stays live.",
  ].join("\n");
}
