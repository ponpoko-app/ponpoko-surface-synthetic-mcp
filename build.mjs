import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { buildSurface } from "@ponpoko-app/surface-sdk/build";
import { findSurfaceProcesses, describeSurfaceProcesses } from "./src/core/install-guard.ts";

const ext = process.platform === "win32" ? ".exe" : "";
const buildDir = ".build-bin";
const backendBin = join(buildDir, `synthetic-mcp-backend${ext}`);
const cliBin = join(buildDir, `synthetic-mcp${ext}`);

await mkdir(buildDir, { recursive: true });

const running = findSurfaceProcesses();
if (running.length) {
  console.warn(describeSurfaceProcesses(running, "the Ponpoko surface folder"));
}

function compileBinary(entrypoint, outfile) {
  const proc = Bun.spawnSync(["bun", "build", "--compile", entrypoint, "--outfile", outfile], {
    stdout: "inherit",
    stderr: "inherit",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`Failed to compile ${entrypoint} (exit ${proc.exitCode})`);
  }
}

try {
  compileBinary("src/backend.ts", backendBin);
  compileBinary("src/mcp.ts", cliBin);

  await buildSurface({
    entry: "main.ts",
    styles: ["tokens", "components"],
    executables: {
      backend: backendBin,
      cli: cliBin,
    },
  });
} finally {
  await rm(buildDir, { recursive: true, force: true });
}
