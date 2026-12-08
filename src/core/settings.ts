import type { Database } from "bun:sqlite";
import { DEFAULT_MODEL, DEFAULT_OUTPUT_TOKENS, MAX_AGENT_TURNS, MAX_OUTPUT_TOKENS, MIN_OUTPUT_TOKENS, type ReasoningEffort } from "./synthetic.ts";

export interface AppSettings {
  model: string;
  max_output_tokens: number;
  reasoning_effort: ReasoningEffort;
  block_fast_mode: boolean;
  agent_enabled: boolean;
  agent_default_max_turns: number;
  agent_command_timeout_ms: number;
  l2_promotion_threshold: number;
  l3_max_tokens: number;
}

export const DEFAULT_SETTINGS: AppSettings = {
  model: DEFAULT_MODEL,
  max_output_tokens: DEFAULT_OUTPUT_TOKENS,
  reasoning_effort: "medium",
  block_fast_mode: true,
  agent_enabled: true,
  agent_default_max_turns: MAX_AGENT_TURNS,
  agent_command_timeout_ms: 300_000,
  l2_promotion_threshold: 2,
  l3_max_tokens: 400,
};

const LIFTED_MARKER = "limits_lifted_v0_8";
const LIFTED_TIMEOUT_MARKER = "command_timeout_lifted_v0_9_7";
const DEFAULT_MODEL_V011_MARKER = "default_model_v0_11";

export function migrateDefaultModelV011(db: Database): boolean {
  const done = db.query("SELECT 1 FROM settings WHERE key = ?").get(DEFAULT_MODEL_V011_MARKER);
  if (done) return false;
  const settings = getSettings(db);
  const patch: Partial<AppSettings> = {};
  if (settings.model === "hf:zai-org/GLM-5.3-Flash") {
    patch.model = DEFAULT_MODEL;
  }
  if (settings.reasoning_effort === "low") {
    patch.reasoning_effort = DEFAULT_SETTINGS.reasoning_effort;
  }
  const migrated = Object.keys(patch).length > 0;
  if (migrated) {
    updateSettings(db, patch);
  }
  db.query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(DEFAULT_MODEL_V011_MARKER, JSON.stringify(true));
  return migrated;
}

export function liftCommandTimeoutDefault(db: Database): boolean {
  const done = db.query("SELECT 1 FROM settings WHERE key = ?").get(LIFTED_TIMEOUT_MARKER);
  if (done) return false;
  const settings = getSettings(db);
  let lifted = false;
  if (settings.agent_command_timeout_ms <= 30_000 && settings.agent_command_timeout_ms < DEFAULT_SETTINGS.agent_command_timeout_ms) {
    updateSettings(db, { agent_command_timeout_ms: DEFAULT_SETTINGS.agent_command_timeout_ms });
    lifted = true;
  }
  db.query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(LIFTED_TIMEOUT_MARKER, JSON.stringify(true));
  return lifted;
}

export function liftSettingsToNewDefaults(db: Database): { max_output_tokens: boolean; agent_default_max_turns: boolean } {
  const lifted = { max_output_tokens: false, agent_default_max_turns: false };
  const done = db.query("SELECT 1 FROM settings WHERE key = ?").get(LIFTED_MARKER);
  if (done) return lifted;
  const settings = getSettings(db);
  if (settings.max_output_tokens < DEFAULT_OUTPUT_TOKENS) {
    updateSettings(db, { max_output_tokens: DEFAULT_OUTPUT_TOKENS });
    lifted.max_output_tokens = true;
  }
  if (settings.agent_default_max_turns < DEFAULT_SETTINGS.agent_default_max_turns) {
    updateSettings(db, { agent_default_max_turns: DEFAULT_SETTINGS.agent_default_max_turns });
    lifted.agent_default_max_turns = true;
  }
  db.query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(LIFTED_MARKER, JSON.stringify(true));
  return lifted;
}

export function getSettings(db: Database): AppSettings {
  const rows = db.query("SELECT key, value FROM settings").all() as Array<{ key: string; value: string }>;
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const raw: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  for (const [k, v] of map.entries()) {
    try {
      raw[k] = JSON.parse(v);
    } catch {
      raw[k] = v;
    }
  }
  const reasoningEffort: ReasoningEffort =
    raw.reasoning_effort === "none" || raw.reasoning_effort === "low" || raw.reasoning_effort === "medium" || raw.reasoning_effort === "high"
      ? raw.reasoning_effort
      : DEFAULT_SETTINGS.reasoning_effort;
  return {
    model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : DEFAULT_SETTINGS.model,
    max_output_tokens: clampInt(raw.max_output_tokens, MIN_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS, DEFAULT_SETTINGS.max_output_tokens),
    reasoning_effort: reasoningEffort,
    block_fast_mode: Boolean(raw.block_fast_mode ?? true),
    agent_enabled: Boolean(raw.agent_enabled ?? true),
    agent_default_max_turns: clampInt(raw.agent_default_max_turns, 1, MAX_AGENT_TURNS, DEFAULT_SETTINGS.agent_default_max_turns),
    agent_command_timeout_ms: clampInt(raw.agent_command_timeout_ms, 2000, 1_800_000, DEFAULT_SETTINGS.agent_command_timeout_ms),
    l2_promotion_threshold: clampInt(raw.l2_promotion_threshold, 1, 10, DEFAULT_SETTINGS.l2_promotion_threshold),
    l3_max_tokens: clampInt(raw.l3_max_tokens, 100, 1200, DEFAULT_SETTINGS.l3_max_tokens),
  };
}

export function updateSettings(db: Database, patch: Partial<AppSettings>): AppSettings {
  const merged = { ...getSettings(db), ...patch };
  const upsert = db.query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  const tx = db.transaction(() => {
    for (const [k, v] of Object.entries(merged)) {
      upsert.run(k, JSON.stringify(v));
    }
  });
  tx();
  return getSettings(db);
}


function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}
