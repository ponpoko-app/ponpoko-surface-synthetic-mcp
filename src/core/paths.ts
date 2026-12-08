import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const SURFACE_ID = "synthetic-mcp";

/**
 * Resolve the persistent cross-OS surface data directory outside the bundle.
 */
export function getDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PONPOKO_SURFACE_DATA_DIR?.trim() || env.SYNTHETIC_MCP_DATA_DIR?.trim();
  if (explicit) return resolve(explicit);

  const ponpokoHome = env.PONPOKO_HOME?.trim();
  if (ponpokoHome) return join(resolve(ponpokoHome), "surface-data", SURFACE_ID);

  const home = homedir();
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "app.ponpoko", "surface-data", SURFACE_ID);
  }
  if (process.platform === "win32") {
    const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    return join(appData, "app.ponpoko", "surface-data", SURFACE_ID);
  }
  const xdgData = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
  return join(xdgData, "app.ponpoko", "surface-data", SURFACE_ID);
}

export function getDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getDataDir(env), "synthetic-mcp.sqlite3");
}

export function getCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getDataDir(env), "credentials.json");
}

/**
 * Resolve the compiled MCP binary path for client registration.
 * Works both from the installed Ponpoko bundle and local development builds.
 */
export function getMcpBinaryPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SYNTHETIC_MCP_BIN?.trim();
  if (override) return resolve(override);

  const ext = process.platform === "win32" ? ".exe" : "";
  if (basename(process.execPath).toLowerCase().startsWith("synthetic-mcp")) {
    return join(dirname(process.execPath), `synthetic-mcp${ext}`);
  }

  const home = homedir();
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "app.ponpoko", "surfaces", SURFACE_ID, "bin", `synthetic-mcp${ext}`);
  }
  if (process.platform === "win32") {
    const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    return join(appData, "app.ponpoko", "surfaces", SURFACE_ID, "bin", `synthetic-mcp${ext}`);
  }
  const xdgData = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
  return join(xdgData, "app.ponpoko", "surfaces", SURFACE_ID, "bin", `synthetic-mcp${ext}`);
}
