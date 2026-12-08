import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectClient, disconnectClient, getClientStatus, installClientSkill } from "../src/core/clients.ts";

const tempDirs: string[] = [];

function makeHome(): { home: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(join(tmpdir(), "smcp-home-"));
  tempDirs.push(home);
  const bin = join(home, "synthetic-mcp");
  writeFileSync(bin, "", "utf8");
  return { home, env: { SYNTHETIC_MCP_TEST_HOME: home, SYNTHETIC_MCP_BIN: bin } };
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("1-click client connector & skill installer", () => {
  it("handles 0-byte Antigravity mcp_config.json and installs skill", () => {
    const { home, env } = makeHome();
    const cfgDir = join(home, ".gemini", "config");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "mcp_config.json"), "", "utf8");

    const st = connectClient("antigravity", env);
    expect(st.connected).toBe(true);
    expect(st.command_matches).toBe(true);

    const skillSt = installClientSkill("antigravity", env);
    expect(skillSt.skill_installed).toBe(true);
    expect(existsSync(skillSt.skill_path)).toBe(true);

    const disc = disconnectClient("antigravity", env);
    expect(disc.connected).toBe(false);
  });

  it("preserves existing Codex config.toml sections and comments", () => {
    const { home, env } = makeHome();
    const codexDir = join(home, ".codex");
    mkdirSync(codexDir, { recursive: true });
    const tomlPath = join(codexDir, "config.toml");
    writeFileSync(
      tomlPath,
      '# User comment\nmodel = "gpt-6.2-sol"\n\n[desktop]\nfollowUpQueueMode = "steer"\n',
      "utf8",
    );

    const st = connectClient("codex", env);
    expect(st.connected).toBe(true);
    expect(st.command_matches).toBe(true);

    const content = readFileSync(tomlPath, "utf8");
    expect(content).toContain("# User comment");
    expect(content).toContain('[desktop]');
    expect(content).toContain('[mcp_servers."synthetic-mcp"]');

    const disc = disconnectClient("codex", env);
    expect(disc.connected).toBe(false);
    const afterDisc = readFileSync(tomlPath, "utf8");
    expect(afterDisc).toContain("# User comment");
    expect(afterDisc).toContain('[desktop]');
    expect(afterDisc).not.toContain("synthetic-mcp");
  });

  it("preserves unrelated keys in Claude ~/.claude.json", () => {
    const { home, env } = makeHome();
    const claudePath = join(home, ".claude.json");
    writeFileSync(claudePath, JSON.stringify({ numStartups: 5, mcpServers: { other: { command: "x" } } }), "utf8");

    connectClient("claude", env);
    const parsed = JSON.parse(readFileSync(claudePath, "utf8"));
    expect(parsed.numStartups).toBe(5);
    expect(parsed.mcpServers.other.command).toBe("x");
    expect(parsed.mcpServers["synthetic-mcp"].command).toBe(env.SYNTHETIC_MCP_BIN);

    disconnectClient("claude", env);
    expect(getClientStatus("claude", env).connected).toBe(false);
  });

  it("returns error gracefully when a client config JSON is malformed", () => {
    const { home, env } = makeHome();
    const cfgDir = join(home, ".gemini", "config");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "mcp_config.json"), "{ invalid json", "utf8");

    const st = getClientStatus("antigravity", env);
    expect(st.connected).toBe(false);
    expect(st.error).toBeDefined();
  });
});
