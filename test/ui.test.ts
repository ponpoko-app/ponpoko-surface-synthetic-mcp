import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createSurfaceClient } from "@ponpoko-app/surface-sdk";
import { createMockHost } from "@ponpoko-app/surface-sdk/testing";
import { checkIcon } from "../node_modules/@ponpoko-app/surface-sdk/scripts/check-surface.mjs";
import type { SyntheticMethods, SurfaceState } from "../src/ui/types.ts";
import { renderConnect, renderHistory, renderMemory, renderOverview } from "../src/ui/render.ts";

describe("Surface Host bridge contract", () => {
  it("completes handshake and routes typed backend methods", async () => {
    const mock = createMockHost({
      onRequest: (req) => {
        if (req.operation === "backend.call" && req.payload?.method === "auth.status") {
          return {
            ok: true,
            result: { configured: false, source: "none", masked: null, credentials_path: "/tmp/credentials.json" },
          };
        }
        if (req.operation === "backend.call" && req.payload?.method === "memory.l3_list") {
          return {
            ok: true,
            result: { versions: [{ version: 1, content: "Rule", token_count: 1, source_l2_ids: "[]", note: "init", is_active: 1, created_at: "" }], max_tokens: 400 },
          };
        }
        return undefined;
      },
    });

    const host = createSurfaceClient<SyntheticMethods>({
      view: mock.view,
      transport: mock.transport,
      timeoutMs: 100,
    });

    try {
      await host.ready();
      const auth = await host.backend("auth.status");
      expect(auth.configured).toBe(false);

      const l3 = await host.backend("memory.l3_list");
      expect(l3.versions[0].version).toBe(1);
      expect(l3.max_tokens).toBe(400);
    } finally {
      host.dispose();
    }
  });

  it("renders tidy, non-nested layouts across Overview, Connect, Memory sub-tabs, and History", () => {
    const baseState: SurfaceState = {
      tab: "overview",
      memoryTab: "l1",
      auth: { configured: true, source: "credentials_file", masked: "••••", credentials_path: "/tmp/credentials.json" },
      quota: {
        updated_at: "2026-11-29T12:00:00.000Z",
        value: {
          weekly: { percent_remaining: 96.8, next_regen_at: null },
        },
      },
      models: { value: [], updated_at: "2026-11-29T12:00:00.000Z" },
      config: {
        model: "syn:large:text",
        max_output_tokens: 12345,
        reasoning_effort: "low",
        block_fast_mode: true,
        agent_enabled: true,
        agent_default_max_turns: 500,
        agent_command_timeout_ms: 30_000,
        l2_promotion_threshold: 2,
        l3_max_tokens: 400,
      },
      clients: [
        {
          id: "antigravity",
          name: "Antigravity",
          config_path: "/tmp/mcp_config.json",
          skill_path: "/tmp/SKILL.md",
          config_exists: true,
          connected: true,
          command_matches: true,
          configured_command: "/tmp/synthetic-mcp",
          skill_installed: true,
          expected_command: "/tmp/synthetic-mcp",
          binary_exists: true,
        },
      ],
      stats: {
        total_calls: 5,
        error_calls: 0,
        input_tokens: 100,
        output_tokens: 50,
        avg_latency_ms: 1500,
        active_l1_sessions: 1,
        l2_entries: 1,
        active_l3_version: 1,
      },
      l1: [
        {
          id: "12345678-abcd",
          repo_path: "/tmp/repo",
          workdir: "/tmp/wt",
          worktree_branch: null,
          use_worktree: 0,
          task: "Fix bug",
          verify_command: null,
          status: "completed",
          turns_used: 1,
          max_turns: 4,
          messages_json: "[]",
          last_diff: "",
          last_verify_output: "",
          last_error: null,
          created_at: "2026-11-29T12:00:00.000Z",
          updated_at: "2026-11-29T12:00:00.000Z",
        },
      ],
      l2: {
        entries: [
          {
            id: 1,
            scope: "global",
            signature: "err",
            root_cause: "cause",
            resolution: "fix",
            occurrences: 1,
            retrieved_count: 0,
            enabled: 1,
            promoted_to_l3: 0,
            created_at: "",
            updated_at: "",
          },
        ],
        promotion_candidates: [],
      },
      l3: {
        versions: [{ version: 1, content: "Rule", token_count: 1, source_l2_ids: "[]", note: "init", is_active: 1, created_at: "" }],
        max_tokens: 400,
      },
      history: [
        {
          id: "h1",
          tool: "synthetic_ask",
          model: "syn:large:text",
          tier: "large",
          status: "ok",
          latency_ms: 1200,
          input_tokens: 10,
          output_tokens: 20,
          request_preview: "hi",
          response_preview: "hello",
          error_message: null,
          created_at: "2026-11-29T12:00:00.000Z",
        },
      ],
      historyFilter: "all",
      autoRefreshQuota: false,
      playgroundOutput: "",
    };

    const overview = renderOverview(baseState);
    expect(overview).toContain('id="cfg-reasoning-effort"');
    expect(overview).toContain('id="cfg-model"');
    expect(overview).toContain('id="cfg-max-output"');
    expect(overview).toContain('value="12345"');
    expect(overview).toContain("96.8% remaining");
    expect(overview).toContain("Weekly Quota");
    expect(overview).not.toContain("5-Hour Rolling Quota");
    expect(overview).not.toContain('id="cfg-small-model"');
    expect(overview).toContain('id="btn-reset-recommended"');
    expect(overview.match(/class="sm-grid-2"/g)?.length).toBe(1);

    const connect = renderConnect(baseState);
    expect(connect).toContain('class="sm-kv"');

    const memL1 = renderMemory({ ...baseState, memoryTab: "l1" });
    const memL2 = renderMemory({ ...baseState, memoryTab: "l2" });
    const memL3 = renderMemory({ ...baseState, memoryTab: "l3" });
    expect(memL1).toContain("Layer 1");
    expect(memL1).not.toContain("Layer 2");
    expect(memL2).toContain("Layer 2");
    expect(memL2).not.toContain("Layer 3");
    expect(memL3).toContain("Layer 3");

    const history = renderHistory(baseState);
    expect(history).toContain('class="sm-stats-grid"');

    for (const html of [overview, connect, memL1, memL2, memL3, history]) {
      expect(html).not.toContain('<td class="sm-actions');
    }

    expect(overview).not.toContain('class="sm-onboarding"');
    const unauthOverview = renderOverview({
      ...baseState,
      auth: { configured: false, source: "none", masked: null, credentials_path: "/tmp/credentials.json" },
    });
    expect(unauthOverview).toContain('class="sm-onboarding"');

    expect(connect).toContain('assets/icon.png');
    expect(connect).toContain('data-copy-text=');
    const emptyConnect = renderConnect({ ...baseState, clients: [] });
    expect(emptyConnect).toContain('class="pp-empty"');

    expect(memL3).toContain('id="l3-token-meter"');
    const emptyMemL1 = renderMemory({ ...baseState, memoryTab: "l1", l1: [] });
    expect(emptyMemL1).toContain('class="pp-empty"');
    const emptyMemL2 = renderMemory({ ...baseState, memoryTab: "l2", l2: { entries: [], promotion_candidates: [] } });
    expect(emptyMemL2).toContain('class="pp-empty"');

    const emptyHistory = renderHistory({ ...baseState, history: [] });
    expect(emptyHistory).toContain('class="pp-empty"');
  });

  it("ships a valid Ponpoko icon in surface.json and index.html", async () => {
    const root = join(import.meta.dir, "..");
    const manifest = JSON.parse(readFileSync(join(root, "surface.json"), "utf8")) as {
      contributes: Array<{ icon?: string }>;
    };
    expect(manifest.contributes[0]?.icon).toBe("assets/icon.png");
    const icon = await checkIcon(root, "assets/icon.png");
    expect(icon.width).toBeLessThanOrEqual(256);
    expect(icon.height).toBeLessThanOrEqual(256);
    expect(icon.bytes).toBeLessThanOrEqual(32 * 1024);

    const html = readFileSync(join(root, "index.html"), "utf8");
    expect(html).toContain('href="assets/icon.png"');
    expect(html).toContain('src="assets/icon.png"');
    expect(html).toContain('class="sm-footer"');
  });
});
