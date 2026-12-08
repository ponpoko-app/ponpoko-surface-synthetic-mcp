import type { AuthStatus } from "../core/credentials.ts";
import type { ClientStatus } from "../core/clients.ts";
import type { AppSettings, InvocationRecord, L1SessionRecord, L2MemoryRecord, L3PromptRecord } from "../core/db.ts";
import type { QuotaInfo, SyntheticModelInfo } from "../core/synthetic.ts";

export interface SurfaceState {
  tab: "overview" | "connect" | "memory" | "history";
  memoryTab: "l1" | "l2" | "l3";
  auth: AuthStatus | null;
  quota: { value: QuotaInfo; updated_at: string } | null;
  models: { value: SyntheticModelInfo[]; updated_at: string } | null;
  config: AppSettings | null;
  clients: ClientStatus[];
  stats: {
    total_calls: number;
    error_calls: number;
    input_tokens: number;
    output_tokens: number;
    avg_latency_ms: number;
    active_l1_sessions: number;
    l2_entries: number;
    active_l3_version: number;
  } | null;
  l1: L1SessionRecord[];
  l2: { entries: L2MemoryRecord[]; promotion_candidates: L2MemoryRecord[] };
  l3: { versions: L3PromptRecord[]; max_tokens: number };
  history: InvocationRecord[];
  historyFilter: string;
  autoRefreshQuota: boolean;
  playgroundOutput: string;
}

export type SyntheticMethods = {
  "auth.status": [undefined, AuthStatus];
  "auth.save": [{ api_key: string }, AuthStatus];
  "auth.clear": [undefined, AuthStatus];
  "auth.test": [undefined, { ok: boolean; quota: QuotaInfo; updated_at: string }];
  "quota.get": [undefined, { value: QuotaInfo; updated_at: string } | null];
  "quota.refresh": [undefined, { value: QuotaInfo; updated_at: string }];
  "models.list": [undefined, { value: SyntheticModelInfo[]; updated_at: string } | null];
  "models.refresh": [undefined, { value: SyntheticModelInfo[]; updated_at: string }];
  "config.get": [undefined, AppSettings];
  "config.set": [Partial<AppSettings>, AppSettings];
  "clients.status": [undefined, ClientStatus[]];
  "clients.connect": [{ id: string }, ClientStatus];
  "clients.disconnect": [{ id: string }, ClientStatus];
  "clients.install_skill": [{ id: string }, ClientStatus];
  "history.list": [{ limit?: number; tool?: string }, InvocationRecord[]];
  "history.clear": [undefined, { ok: boolean }];
  "stats.summary": [undefined, NonNullable<SurfaceState["stats"]>];
  "playground.run": [{ prompt: string }, { model: string; content: string; first_token_ms: number; latency_ms: number; usage: { input_tokens: number; output_tokens: number; reasoning_tokens: number } }];
  "memory.l1_list": [undefined, L1SessionRecord[]];
  "memory.l1_close": [{ id: string; cleanup_worktree?: boolean }, L1SessionRecord];
  "memory.l1_delete": [{ id: string }, { ok: boolean }];
  "memory.l2_list": [undefined, { entries: L2MemoryRecord[]; promotion_candidates: L2MemoryRecord[] }];
  "memory.l2_upsert": [{ id?: number; scope: string; signature: string; root_cause: string; resolution: string }, unknown];
  "memory.l2_toggle": [{ id: number; enabled: boolean }, { ok: boolean }];
  "memory.l2_delete": [{ id: number }, { ok: boolean }];
  "memory.l3_list": [undefined, { versions: L3PromptRecord[]; max_tokens: number }];
  "memory.l3_promote": [{ content: string; source_l2_ids?: number[]; note?: string }, L3PromptRecord];
  "memory.l3_activate": [{ version: number }, L3PromptRecord];
  "memory.l3_delete": [{ version: number }, { ok: boolean }];
};
