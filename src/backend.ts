import { createInterface } from "node:readline";
import { closeWorktreeSession } from "./core/agent.ts";
import { connectClient, disconnectClient, installClientSkill, listClientStatuses, type ClientId } from "./core/clients.ts";
import { clearApiKey, getAuthStatus, resolveApiKey, saveApiKey } from "./core/credentials.ts";
import {
  clearInvocations,
  getCache,
  getSettings,
  getStatsSummary,
  listInvocations,
  openDb,
  setCache,
  updateSettings,
  type AppSettings,
} from "./core/db.ts";
import {
  activateL3Version,
  deleteL1Session,
  deleteL2Memory,
  deleteL3Version,
  getPromotionCandidates,
  listL1Sessions,
  listL2Memories,
  listL3Prompts,
  promoteToL3,
  pruneMemory,
  recordL2Memory,
  toggleL2Memory,
} from "./core/memory.ts";
import { sweepOrphans } from "./core/gc.ts";
import { fetchModels, fetchQuota, type QuotaInfo, type SyntheticModelInfo } from "./core/synthetic.ts";
import { toolAsk } from "./core/tools.ts";

const db = openDb();
try {
  pruneMemory(db);
} catch {
  // Best-effort startup memory prune.
}
void sweepOrphans(db).catch((err) => {
  process.stderr.write(`Orphan sweep skipped: ${err instanceof Error ? err.message : String(err)}\n`);
});

type Handler = (params: Record<string, unknown>) => unknown | Promise<unknown>;

function requireKey(): string {
  const { apiKey } = resolveApiKey();
  if (!apiKey) throw new Error("API key is not configured.");
  return apiKey;
}

const handlers: Record<string, Handler> = {
  "auth.status": () => getAuthStatus(),
  "auth.save": (p) => saveApiKey(String(p.api_key ?? "")),
  "auth.clear": () => clearApiKey(),
  "auth.test": async () => {
    const key = requireKey();
    const quota = await fetchQuota(key);
    const updated_at = setCache(db, "quota", quota);
    return { ok: true, quota, updated_at };
  },

  "quota.get": () => {
    const cached = getCache<QuotaInfo>(db, "quota");
    return cached ? { value: { weekly: cached.value?.weekly ?? null }, updated_at: cached.updated_at } : null;
  },
  "quota.refresh": async () => {
    const key = requireKey();
    const quota = await fetchQuota(key);
    const updated_at = setCache(db, "quota", quota);
    return { value: quota, updated_at };
  },

  "models.list": () => getCache<SyntheticModelInfo[]>(db, "models"),
  "models.refresh": async () => {
    const key = requireKey();
    const models = await fetchModels(key);
    const updated_at = setCache(db, "models", models);
    return { value: models, updated_at };
  },

  "config.get": () => getSettings(db),
  "config.set": (p) => updateSettings(db, p as Partial<AppSettings>),

  "clients.status": () => listClientStatuses(),
  "clients.connect": (p) => connectClient(p.id as ClientId),
  "clients.disconnect": (p) => disconnectClient(p.id as ClientId),
  "clients.install_skill": (p) => installClientSkill(p.id as ClientId),

  "history.list": (p) => listInvocations(db, Number(p.limit ?? 50), typeof p.tool === "string" ? p.tool : undefined),
  "history.clear": () => {
    clearInvocations(db);
    return { ok: true };
  },
  "stats.summary": () => getStatsSummary(db),

  "playground.run": async (p) => {
    return toolAsk(db, {
      prompt: String(p.prompt ?? ""),
    });
  },

  "memory.l1_list": () => listL1Sessions(db),
  "memory.l1_close": (p) => closeWorktreeSession(db, String(p.id ?? ""), p.cleanup_worktree !== false),
  "memory.l1_delete": (p) => {
    deleteL1Session(db, String(p.id ?? ""));
    return { ok: true };
  },

  "memory.l2_list": () => ({
    entries: listL2Memories(db),
    promotion_candidates: getPromotionCandidates(db),
  }),
  "memory.l2_upsert": (p) =>
    recordL2Memory(db, {
      id: typeof p.id === "number" ? p.id : undefined,
      scope: typeof p.scope === "string" ? p.scope : "global",
      signature: String(p.signature ?? ""),
      root_cause: String(p.root_cause ?? ""),
      resolution: String(p.resolution ?? ""),
      enabled: p.enabled !== false,
    }),
  "memory.l2_toggle": (p) => {
    toggleL2Memory(db, Number(p.id), Boolean(p.enabled));
    return { ok: true };
  },
  "memory.l2_delete": (p) => {
    deleteL2Memory(db, Number(p.id));
    return { ok: true };
  },

  "memory.l3_list": () => ({
    versions: listL3Prompts(db),
    max_tokens: getSettings(db).l3_max_tokens,
  }),
  "memory.l3_promote": (p) =>
    promoteToL3(db, {
      scope: typeof p.scope === "string" ? p.scope : undefined,
      content: String(p.content ?? ""),
      source_l2_ids: Array.isArray(p.source_l2_ids) ? (p.source_l2_ids as number[]) : [],
      note: typeof p.note === "string" ? p.note : "",
    }),
  "memory.l3_activate": (p) => activateL3Version(db, Number(p.version)),
  "memory.l3_delete": (p) => {
    deleteL3Version(db, Number(p.version));
    return { ok: true };
  },
};

function send(frame: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(frame) + "\n");
}

async function dispatch(req: { id?: unknown; method?: string; params?: unknown }): Promise<void> {
  if (req.id === undefined || req.id === null) return;
  const method = req.method?.trim() ?? "";
  const handler = handlers[method];
  if (!handler) {
    send({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: `Method '${method}' not found` },
    });
    return;
  }

  try {
    const params = req.params && typeof req.params === "object" && !Array.isArray(req.params) ? (req.params as Record<string, unknown>) : {};
    const result = await handler(params);
    send({ jsonrpc: "2.0", id: req.id, result: result ?? null });
  } catch (err) {
    send({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
    });
  }
}

const pending = new Set<Promise<void>>();
let stdinClosed = false;

function maybeExit(): void {
  if (stdinClosed && pending.size === 0) {
    db.close();
    process.exit(0);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const req = JSON.parse(trimmed) as { id?: unknown; method?: string; params?: unknown };
    const p = dispatch(req).finally(() => {
      pending.delete(p);
      maybeExit();
    });
    pending.add(p);
  } catch (err) {
    process.stderr.write(`Backend invalid JSON: ${err instanceof Error ? err.message : String(err)}\n`);
  }
});

rl.on("close", () => {
  stdinClosed = true;
  maybeExit();
});
