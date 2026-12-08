import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getMcpBinaryPath, SURFACE_ID } from "./paths.ts";
import { SYNTHETIC_MCP_SKILL } from "./skill-template.ts";

export type ClientId = "antigravity" | "codex" | "claude";

export interface ClientStatus {
  id: ClientId;
  name: string;
  config_path: string;
  skill_path: string;
  config_exists: boolean;
  connected: boolean;
  command_matches: boolean;
  configured_command: string | null;
  skill_installed: boolean;
  expected_command: string;
  binary_exists: boolean;
  error?: string;
}

function getClientPaths(id: ClientId, env: NodeJS.ProcessEnv = process.env): {
  name: string;
  configPath: string;
  skillPath: string;
} {
  const home = env.SYNTHETIC_MCP_TEST_HOME?.trim() || homedir();
  switch (id) {
    case "antigravity":
      return {
        name: "Antigravity",
        configPath: join(home, ".gemini", "config", "mcp_config.json"),
        skillPath: join(home, ".gemini", "config", "skills", SURFACE_ID, "SKILL.md"),
      };
    case "codex":
      return {
        name: "Codex",
        configPath: join(home, ".codex", "config.toml"),
        skillPath: join(home, ".codex", "skills", SURFACE_ID, "SKILL.md"),
      };
    case "claude":
      return {
        name: "Claude Code",
        configPath: join(home, ".claude.json"),
        skillPath: join(home, ".claude", "skills", SURFACE_ID, "SKILL.md"),
      };
  }
}

function atomicWrite(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, filePath);
}

function readJsonSafe(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

const CODEX_HEADER_RE = /^\[mcp_servers\.(?:"synthetic-mcp"|synthetic-mcp)\]\s*$/;

function parseCodexCommand(toml: string): { connected: boolean; command: string | null } {
  const lines = toml.split(/\r?\n/);
  let inSection = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      if (CODEX_HEADER_RE.test(trimmed)) {
        inSection = true;
        continue;
      }
      if (inSection) break;
    }
    if (inSection) {
      const m = trimmed.match(/^command\s*=\s*"([^"]*)"/);
      if (m) return { connected: true, command: m[1] };
    }
  }
  return { connected: inSection, command: null };
}

function upsertCodexSection(toml: string, command: string): string {
  const escaped = command.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const block = `[mcp_servers."${SURFACE_ID}"]\ncommand = "${escaped}"\nargs = []`;
  const lines = toml.split(/\r?\n/);
  const start = lines.findIndex((l) => CODEX_HEADER_RE.test(l.trim()));

  if (start === -1) {
    const trimmed = toml.trimEnd();
    return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  }

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim().startsWith("[")) {
      end = i;
      break;
    }
  }
  const nextLines = [...lines.slice(0, start), block, ...lines.slice(end)];
  return nextLines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

function removeCodexSection(toml: string): string {
  const lines = toml.split(/\r?\n/);
  const start = lines.findIndex((l) => CODEX_HEADER_RE.test(l.trim()));
  if (start === -1) return toml;

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim().startsWith("[")) {
      end = i;
      break;
    }
  }
  const nextLines = [...lines.slice(0, start), ...lines.slice(end)];
  return nextLines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + (nextLines.length ? "\n" : "");
}

export function getClientStatus(id: ClientId, env: NodeJS.ProcessEnv = process.env): ClientStatus {
  const { name, configPath, skillPath } = getClientPaths(id, env);
  const expected = getMcpBinaryPath(env);
  const binaryExists = existsSync(expected);
  const configExists = existsSync(configPath);
  const skillInstalled = existsSync(skillPath);

  let connected = false;
  let configuredCommand: string | null = null;
  let error: string | undefined;

  if (configExists) {
    try {
      if (id === "codex") {
        const parsed = parseCodexCommand(readFileSync(configPath, "utf8"));
        connected = parsed.connected;
        configuredCommand = parsed.command;
      } else {
        const json = readJsonSafe(configPath);
        const servers = json.mcpServers as Record<string, { command?: string }> | undefined;
        const entry = servers?.[SURFACE_ID];
        if (entry && typeof entry === "object") {
          connected = true;
          configuredCommand = typeof entry.command === "string" ? entry.command : null;
        }
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    id,
    name,
    config_path: configPath,
    skill_path: skillPath,
    config_exists: configExists,
    connected,
    command_matches: connected && configuredCommand === expected,
    configured_command: configuredCommand,
    skill_installed: skillInstalled,
    expected_command: expected,
    binary_exists: binaryExists,
    ...(error ? { error } : {}),
  };
}

export function listClientStatuses(env: NodeJS.ProcessEnv = process.env): ClientStatus[] {
  return (["antigravity", "codex", "claude"] as ClientId[]).map((id) => getClientStatus(id, env));
}

export function connectClient(id: ClientId, env: NodeJS.ProcessEnv = process.env): ClientStatus {
  const { configPath } = getClientPaths(id, env);
  const command = getMcpBinaryPath(env);

  if (id === "codex") {
    const current = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
    atomicWrite(configPath, upsertCodexSection(current, command));
  } else {
    const json = readJsonSafe(configPath);
    const mcpServers =
      json.mcpServers && typeof json.mcpServers === "object" && !Array.isArray(json.mcpServers)
        ? { ...(json.mcpServers as Record<string, unknown>) }
        : {};
    mcpServers[SURFACE_ID] = { command, args: [] };
    atomicWrite(configPath, JSON.stringify({ ...json, mcpServers }, null, 2) + "\n");
  }

  return getClientStatus(id, env);
}

export function disconnectClient(id: ClientId, env: NodeJS.ProcessEnv = process.env): ClientStatus {
  const { configPath } = getClientPaths(id, env);
  if (!existsSync(configPath)) return getClientStatus(id, env);

  if (id === "codex") {
    const current = readFileSync(configPath, "utf8");
    atomicWrite(configPath, removeCodexSection(current));
  } else {
    const json = readJsonSafe(configPath);
    const mcpServers =
      json.mcpServers && typeof json.mcpServers === "object" && !Array.isArray(json.mcpServers)
        ? { ...(json.mcpServers as Record<string, unknown>) }
        : {};
    delete mcpServers[SURFACE_ID];
    atomicWrite(configPath, JSON.stringify({ ...json, mcpServers }, null, 2) + "\n");
  }

  return getClientStatus(id, env);
}

export function installClientSkill(id: ClientId, env: NodeJS.ProcessEnv = process.env): ClientStatus {
  const { skillPath } = getClientPaths(id, env);
  atomicWrite(skillPath, SYNTHETIC_MCP_SKILL);
  return getClientStatus(id, env);
}
