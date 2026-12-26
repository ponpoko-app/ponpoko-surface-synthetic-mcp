import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { buildSurface } from "@ponpoko-app/surface-sdk/build";
import { findSurfaceProcesses, describeSurfaceProcesses } from "./src/core/install-guard.ts";

const ext = process.platform === "win32" ? ".exe" : "";
const buildDir = ".build-bin";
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
  // Single executable handles both CLI and backend (--backend) so the bundle
  // stays well under @ponpoko-app/surface-sdk's 256 MiB credential_guard limit.
  compileBinary("src/entry.ts", cliBin);

  await buildSurface({
    entry: "main.ts",
    assets: [
      "assets/clients/antigravity.svg",
      "assets/clients/claude.svg",
      "assets/clients/codex.svg",
    ],
    styles: ["tokens", "components"],
    executables: {
      cli: cliBin,
    },
  });

  // surface-sdk 1.4.0 writes to dist/, while current Ponpoko verifies .ponpoko-build/.
  await rm(".ponpoko-build", { recursive: true, force: true });
  await cp("dist", ".ponpoko-build", { recursive: true, verbatimSymlinks: true });
} finally {
  await rm(buildDir, { recursive: true, force: true });
}
