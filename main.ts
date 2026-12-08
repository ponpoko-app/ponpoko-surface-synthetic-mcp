import { createSurfaceClient, type SurfaceClient } from "@ponpoko-app/surface-sdk";
import { bindSurfaceTheme } from "@ponpoko-app/surface-sdk/theme";
import { DEFAULT_MODEL, DEFAULT_OUTPUT_TOKENS } from "./src/core/synthetic.ts";
import { SURFACE_VERSION } from "./src/core/version.ts";
import { estimateTokens, renderConnect, renderHistory, renderMemory, renderOverview } from "./src/ui/render.ts";
import type { SurfaceState, SyntheticMethods } from "./src/ui/types.ts";

const state: SurfaceState = {
  tab: "overview",
  memoryTab: "l1",
  auth: null,
  quota: null,
  models: null,
  config: null,
  clients: [],
  stats: null,
  l1: [],
  l2: { entries: [], promotion_candidates: [] },
  l3: { versions: [], max_tokens: 400 },
  history: [],
  historyFilter: "all",
  autoRefreshQuota: false,
  playgroundOutput: "",
};

let client: SurfaceClient<SyntheticMethods> | null = null;
let autoTimer: ReturnType<typeof setInterval> | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function setStatus(text: string, stateOrError: boolean | "ok" | "busy" | "error" = false): void {
  const mode = typeof stateOrError === "boolean" ? (stateOrError ? "error" : "ok") : stateOrError;
  const el = document.getElementById("host-status");
  if (el) {
    el.textContent = text;
    el.dataset.state = mode === "error" ? "error" : "ok";
  }
  const dot = document.getElementById("host-status-dot");
  if (dot) dot.dataset.state = mode;
}

function showToast(message: string, tone: "success" | "error" | "info" = "info"): void {
  const toast = document.getElementById("sm-toast");
  if (!toast) return;
  toast.textContent = message;
  toast.dataset.tone = tone;
  toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 2600);
}

function paintVersion(): void {
  const badge = document.getElementById("app-version");
  if (badge) badge.textContent = `v${SURFACE_VERSION}`;
  const footer = document.getElementById("footer-version");
  if (footer) footer.textContent = `v${SURFACE_VERSION}`;
}

function showBanner(message: string): void {
  const banner = document.getElementById("host-banner");
  if (!banner) return;
  banner.textContent = message;
  banner.hidden = !message;
}

paintVersion();

function render(): void {
  for (const btn of document.querySelectorAll<HTMLButtonElement>("[data-tab]")) {
    const active = btn.dataset.tab === state.tab;
    btn.setAttribute("aria-selected", active ? "true" : "false");
  }
  const quotaPill = document.getElementById("header-quota-pill");
  if (quotaPill) {
    const weekly = state.quota?.value?.weekly?.percent_remaining;
    if (weekly != null) {
      quotaPill.textContent = `${weekly}% weekly left`;
      quotaPill.hidden = false;
      quotaPill.dataset.tone = weekly <= 10 ? "danger" : "accent";
    } else {
      quotaPill.hidden = true;
    }
  }
  const headerModel = document.getElementById("header-model-pill");
  if (headerModel) {
    const m = state.config?.model;
    if (m) {
      headerModel.textContent = m;
      headerModel.hidden = false;
    } else {
      headerModel.hidden = true;
    }
  }
  const connectMeta = document.querySelector<HTMLElement>('[data-tab-meta="connect"]');
  if (connectMeta) {
    if (state.clients.length > 0) {
      const connected = state.clients.filter((c) => c.connected).length;
      connectMeta.textContent = `${connected}/${state.clients.length}`;
      connectMeta.hidden = false;
    } else {
      connectMeta.hidden = true;
    }
  }
  const memoryMeta = document.querySelector<HTMLElement>('[data-tab-meta="memory"]');
  if (memoryMeta) {
    memoryMeta.hidden = state.l2.promotion_candidates.length === 0;
  }
  const historyMeta = document.querySelector<HTMLElement>('[data-tab-meta="history"]');
  if (historyMeta) {
    const total = state.stats?.total_calls ?? 0;
    if (total > 0) {
      historyMeta.textContent = String(total);
      historyMeta.hidden = false;
    } else {
      historyMeta.hidden = true;
    }
  }
  const panels: Record<SurfaceState["tab"], [string, () => string]> = {
    overview: ["tab-overview", () => renderOverview(state)],
    connect: ["tab-connect", () => renderConnect(state)],
    memory: ["tab-memory", () => renderMemory(state)],
    history: ["tab-history", () => renderHistory(state)],
  };
  for (const [key, [elId, fn]] of Object.entries(panels)) {
    const el = document.getElementById(elId);
    if (!el) continue;
    const isActive = key === state.tab;
    el.hidden = !isActive;
    if (isActive) el.innerHTML = fn();
  }
  wireHandlers();
}

async function loadAll(): Promise<void> {
  if (!client) return;
  const [auth, quota, models, config, clients, stats, l1, l2, l3, history] = await Promise.all([
    client.backend("auth.status"),
    client.backend("quota.get"),
    client.backend("models.list"),
    client.backend("config.get"),
    client.backend("clients.status"),
    client.backend("stats.summary"),
    client.backend("memory.l1_list"),
    client.backend("memory.l2_list"),
    client.backend("memory.l3_list"),
    client.backend("history.list", { limit: 60, tool: state.historyFilter }),
  ]);
  state.auth = auth;
  state.quota = quota;
  state.models = models;
  state.config = config;
  state.clients = clients;
  state.stats = stats;
  state.l1 = l1;
  state.l2 = l2;
  state.l3 = l3;
  state.history = history;
  render();
}

async function runAction(label: string, fn: () => Promise<void>, successToast?: string): Promise<void> {
  if (!client) {
    showBanner("Ponpoko Host bridge is not connected (standalone preview).");
    setStatus("Standalone preview", "error");
    return;
  }
  showBanner("");
  setStatus(label, "busy");
  const refreshBtn = document.getElementById("btn-refresh-all");
  refreshBtn?.setAttribute("aria-busy", "true");
  try {
    await fn();
    await loadAll();
    setStatus("Ready", "ok");
    if (successToast) showToast(successToast, "success");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setStatus(msg, "error");
    showBanner(msg);
  } finally {
    refreshBtn?.removeAttribute("aria-busy");
  }
}

function wireHandlers(): void {
  document.getElementById("btn-toggle-key")?.addEventListener("click", () => {
    const input = document.getElementById("api-key-input") as HTMLInputElement | null;
    const btn = document.getElementById("btn-toggle-key");
    if (!input || !btn) return;
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    btn.setAttribute("aria-pressed", show ? "true" : "false");
    btn.title = show ? "Hide API key" : "Show API key";
    btn.setAttribute("aria-label", btn.title);
  });

  document.querySelectorAll<HTMLButtonElement>("[data-copy-text]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const text = btn.dataset.copyText ?? "";
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        showToast("Copied to clipboard", "success");
      } catch {
        showToast("Clipboard unavailable", "error");
      }
    }),
  );

  document.querySelectorAll<HTMLElement>("[data-jump-tab]").forEach((el) =>
    el.addEventListener("click", () => {
      const target = el.dataset.jumpTab as SurfaceState["tab"] | undefined;
      if (!target) return;
      state.tab = target;
      render();
    }),
  );

  document.querySelectorAll<HTMLElement>("[data-focus-id]").forEach((el) =>
    el.addEventListener("click", () => {
      const id = el.dataset.focusId;
      if (id) document.getElementById(id)?.focus();
    }),
  );

  document.getElementById("btn-save-key")?.addEventListener("click", () => {
    const input = document.getElementById("api-key-input") as HTMLInputElement | null;
    const key = input?.value.trim() ?? "";
    if (!key) return;
    void runAction("Saving API key…", async () => {
      await client!.backend("auth.save", { api_key: key });
    }, "API key saved");
  });

  document.getElementById("btn-test-key")?.addEventListener("click", () => {
    void runAction("Testing Synthetic connection…", async () => {
      await client!.backend("auth.test");
    });
  });

  document.getElementById("btn-clear-key")?.addEventListener("click", () => {
    void runAction("Clearing stored API key…", async () => {
      await client!.backend("auth.clear");
    });
  });

  document.getElementById("btn-refresh-quota")?.addEventListener("click", () => {
    void runAction("Refreshing quota…", async () => {
      await client!.backend("quota.refresh");
    });
  });

  document.getElementById("chk-auto-quota")?.addEventListener("change", (e) => {
    state.autoRefreshQuota = (e.target as HTMLInputElement).checked;
    if (autoTimer) {
      clearInterval(autoTimer);
      autoTimer = null;
    }
    if (state.autoRefreshQuota) {
      autoTimer = setInterval(() => {
        void runAction("Auto-refreshing quota…", async () => {
          await client!.backend("quota.refresh");
        });
      }, 60_000);
    }
  });

  document.getElementById("btn-refresh-models")?.addEventListener("click", () => {
    void runAction("Refreshing model catalog…", async () => {
      await client!.backend("models.refresh");
    });
  });

  document.getElementById("btn-reset-recommended")?.addEventListener("click", () => {
    void runAction("Applying recommended settings…", async () => {
      await client!.backend("config.set", {
        model: DEFAULT_MODEL,
        max_output_tokens: DEFAULT_OUTPUT_TOKENS,
        reasoning_effort: "medium",
      });
    });
  });

  document.getElementById("config-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    void runAction("Saving settings…", async () => {
      await client!.backend("config.set", {
        model: (document.getElementById("cfg-model") as HTMLSelectElement).value,
        max_output_tokens: Number((document.getElementById("cfg-max-output") as HTMLInputElement).value),
        reasoning_effort: (document.getElementById("cfg-reasoning-effort") as HTMLSelectElement).value as "none" | "low" | "medium" | "high",
        agent_default_max_turns: Number((document.getElementById("cfg-max-turns") as HTMLInputElement).value),
        l2_promotion_threshold: Number((document.getElementById("cfg-l2-thresh") as HTMLInputElement).value),
        l3_max_tokens: Number((document.getElementById("cfg-l3-cap") as HTMLInputElement).value),
        block_fast_mode: (document.getElementById("cfg-block-fast") as HTMLInputElement).checked,
        agent_enabled: (document.getElementById("cfg-agent-enabled") as HTMLInputElement).checked,
      });
    });
  });

  document.getElementById("pg-prompt")?.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      document.getElementById("btn-pg-run")?.click();
    }
  });

  document.getElementById("btn-pg-run")?.addEventListener("click", () => {
    const prompt = (document.getElementById("pg-prompt") as HTMLTextAreaElement)?.value.trim() ?? "";
    if (!prompt) return;
    void runAction("Running 1-shot playground…", async () => {
      const res = await client!.backend("playground.run", { prompt });
      const thinking = res.usage.reasoning_tokens ? ` · ${res.usage.reasoning_tokens} reasoning` : "";
      state.playgroundOutput = `[${res.model} · first token ${res.first_token_ms}ms → ${res.latency_ms}ms · ${res.usage.input_tokens}/${res.usage.output_tokens} tok${thinking}]\n${res.content}`;
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-client-connect]").forEach((btn) =>
    btn.addEventListener("click", () => {
      void runAction("Connecting MCP client…", async () => {
        await client!.backend("clients.connect", { id: btn.dataset.clientConnect! });
      });
    }),
  );
  document.querySelectorAll<HTMLButtonElement>("[data-client-disconnect]").forEach((btn) =>
    btn.addEventListener("click", () => {
      void runAction("Disconnecting MCP client…", async () => {
        await client!.backend("clients.disconnect", { id: btn.dataset.clientDisconnect! });
      });
    }),
  );
  document.querySelectorAll<HTMLButtonElement>("[data-client-skill]").forEach((btn) =>
    btn.addEventListener("click", () => {
      void runAction("Installing skill…", async () => {
        await client!.backend("clients.install_skill", { id: btn.dataset.clientSkill! });
      });
    }),
  );

  document.querySelectorAll<HTMLButtonElement>("[data-l1-close]").forEach((btn) =>
    btn.addEventListener("click", () => {
      void runAction("Closing session…", async () => {
        await client!.backend("memory.l1_close", { id: btn.dataset.l1Close!, cleanup_worktree: true });
      });
    }),
  );
  document.querySelectorAll<HTMLButtonElement>("[data-l1-del]").forEach((btn) =>
    btn.addEventListener("click", () => {
      void runAction("Deleting L1 session…", async () => {
        await client!.backend("memory.l1_delete", { id: btn.dataset.l1Del! });
      });
    }),
  );

  document.getElementById("l2-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const idRaw = (document.getElementById("l2-id") as HTMLInputElement | null)?.value.trim();
    const id = idRaw ? Number(idRaw) : undefined;
    void runAction("Saving L2 fix…", async () => {
      await client!.backend("memory.l2_upsert", {
        ...(id ? { id } : {}),
        scope: (document.getElementById("l2-scope") as HTMLInputElement).value,
        signature: (document.getElementById("l2-sig") as HTMLInputElement).value,
        root_cause: (document.getElementById("l2-cause") as HTMLInputElement).value,
        resolution: (document.getElementById("l2-fix") as HTMLInputElement).value,
      });
    });
  });

  document.getElementById("btn-l2-cancel")?.addEventListener("click", () => {
    const idEl = document.getElementById("l2-id") as HTMLInputElement | null;
    if (idEl) idEl.value = "";
    const banner = document.getElementById("l2-edit-banner");
    if (banner) banner.hidden = true;
    (document.getElementById("l2-scope") as HTMLInputElement).value = "global";
    (document.getElementById("l2-sig") as HTMLInputElement).value = "";
    (document.getElementById("l2-cause") as HTMLInputElement).value = "";
    (document.getElementById("l2-fix") as HTMLInputElement).value = "";
  });

  document.querySelectorAll<HTMLButtonElement>("[data-l2-edit]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const entry = state.l2.entries.find((m) => m.id === Number(btn.dataset.l2Edit));
      if (!entry) return;
      (document.getElementById("l2-id") as HTMLInputElement).value = String(entry.id);
      const banner = document.getElementById("l2-edit-banner");
      const label = document.getElementById("l2-edit-label");
      if (banner) banner.hidden = false;
      if (label) label.textContent = `Editing #${entry.id}`;
      (document.getElementById("l2-scope") as HTMLInputElement).value = entry.scope;
      (document.getElementById("l2-sig") as HTMLInputElement).value = entry.signature;
      (document.getElementById("l2-cause") as HTMLInputElement).value = entry.root_cause;
      (document.getElementById("l2-fix") as HTMLInputElement).value = entry.resolution;
      document.getElementById("l2-sig")?.focus();
    }),
  );

  document.querySelectorAll<HTMLButtonElement>("[data-l2-toggle]").forEach((btn) =>
    btn.addEventListener("click", () => {
      void runAction("Updating L2 entry…", async () => {
        await client!.backend("memory.l2_toggle", { id: Number(btn.dataset.l2Toggle), enabled: btn.dataset.enabled === "1" });
      });
    }),
  );
  document.querySelectorAll<HTMLButtonElement>("[data-l2-del]").forEach((btn) =>
    btn.addEventListener("click", () => {
      void runAction("Deleting L2 entry…", async () => {
        await client!.backend("memory.l2_delete", { id: Number(btn.dataset.l2Del) });
      });
    }),
  );

  document.getElementById("l3-content")?.addEventListener("input", (e) => {
    const text = (e.target as HTMLTextAreaElement).value;
    const maxTok = state.l3.max_tokens || 400;
    const est = estimateTokens(text);
    const countEl = document.getElementById("l3-token-count");
    if (countEl) countEl.textContent = `${est} / ${maxTok} tok`;
    const barEl = document.getElementById("l3-token-bar");
    if (barEl) barEl.style.width = `${Math.min(100, Math.round((est / maxTok) * 100))}%`;
    const meterEl = document.getElementById("l3-token-meter");
    if (meterEl) {
      meterEl.classList.toggle("sm-progress-danger", est > maxTok);
      meterEl.classList.toggle("sm-progress-warn", est <= maxTok && est > maxTok * 0.85);
    }
  });

  document.getElementById("l3-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    void runAction("Promoting new L3 version…", async () => {
      await client!.backend("memory.l3_promote", {
        content: (document.getElementById("l3-content") as HTMLTextAreaElement).value,
        note: (document.getElementById("l3-note") as HTMLInputElement).value,
      });
    });
  });
  document.querySelectorAll<HTMLButtonElement>("[data-l3-activate]").forEach((btn) =>
    btn.addEventListener("click", () => {
      void runAction("Activating L3 version…", async () => {
        await client!.backend("memory.l3_activate", { version: Number(btn.dataset.l3Activate) });
      });
    }),
  );
  document.querySelectorAll<HTMLButtonElement>("[data-l3-del]").forEach((btn) =>
    btn.addEventListener("click", () => {
      void runAction("Deleting L3 version…", async () => {
        await client!.backend("memory.l3_delete", { version: Number(btn.dataset.l3Del) });
      });
    }),
  );

  document.querySelectorAll<HTMLButtonElement>("[data-memory-tab]").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.memoryTab = btn.dataset.memoryTab as SurfaceState["memoryTab"];
      render();
    }),
  );

  document.getElementById("history-filter")?.addEventListener("change", (e) => {
    state.historyFilter = (e.target as HTMLSelectElement).value;
    void runAction("Filtering history…", async () => {});
  });
  document.getElementById("btn-clear-history")?.addEventListener("click", () => {
    void runAction("Clearing history…", async () => {
      await client!.backend("history.clear");
    });
  });
}

async function boot(): Promise<void> {
  document.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.tab = btn.dataset.tab as SurfaceState["tab"];
      render();
    }),
  );
  document.getElementById("btn-refresh-all")?.addEventListener("click", () => {
    void runAction("Refreshing…", async () => {});
  });

  const hosted = window.parent !== window && new URLSearchParams(location.search).has("view");
  if (!hosted) {
    setStatus("Standalone preview (no Ponpoko Host bridge)");
    document.documentElement.dataset.ppReady = "true";
    render();
    return;
  }

  client = createSurfaceClient<SyntheticMethods>();
  const unbindTheme = bindSurfaceTheme(client);
  addEventListener(
    "pagehide",
    () => {
      if (autoTimer) clearInterval(autoTimer);
      unbindTheme();
      client?.dispose();
    },
    { once: true },
  );

  try {
    await client.ready();
    await loadAll();
    setStatus("Ready");
    document.documentElement.dataset.ppReady = "true";
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to connect to Ponpoko Host.";
    setStatus(msg, true);
    showBanner(msg);
    document.documentElement.dataset.ppReady = "error";
  }
}

void boot();
