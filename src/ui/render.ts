import { DEFAULT_MODEL, DEFAULT_OUTPUT_TOKENS, MAX_AGENT_TURNS, MAX_OUTPUT_TOKENS, MIN_OUTPUT_TOKENS } from "../core/synthetic.ts";
import type { SurfaceState } from "./types.ts";

export function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtCountdown(iso: string | null): string {
  if (!iso) return "Unknown";
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return iso;
  if (ms <= 0) return "Refresh for latest";
  const mins = Math.floor(ms / 60_000);
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return hrs > 0 ? `${hrs}h ${rem}m` : `${rem}m`;
}

function fmtTimestamp(iso: string | null | undefined): string {
  if (!iso) return "Never";
  return iso.replace("T", " ").slice(0, 19);
}

const INT_FMT = new Intl.NumberFormat("en-US");
function fmtInt(n: number | null | undefined): string {
  return INT_FMT.format(Math.round(n ?? 0));
}

function fmtLatency(ms: number | null | undefined): string {
  const v = Math.round(ms ?? 0);
  return v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${v} ms`;
}

function repoBasename(path: string): string {
  const cleaned = path.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}

export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  return trimmed ? Math.ceil(trimmed.length / 4) : 0;
}

const ICON_COPY = `<svg class="sm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;
const ICON_EYE = `<svg class="sm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;
const ICON_GAUGE = `<svg class="sm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 14 4-4"></path><path d="M3.34 19a10 10 0 1 1 17.32 0"></path></svg>`;
const ICON_KEY = `<svg class="sm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7.5" cy="15.5" r="5.5"></circle><path d="m21 2-9.6 9.6"></path><path d="m15.5 7.5 3 3L22 7l-3-3"></path></svg>`;
const ICON_SLIDERS = `<svg class="sm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"></line><line x1="4" y1="10" x2="4" y2="3"></line><line x1="12" y1="21" x2="12" y2="12"></line><line x1="12" y1="8" x2="12" y2="3"></line><line x1="20" y1="21" x2="20" y2="16"></line><line x1="20" y1="12" x2="20" y2="3"></line><line x1="1" y1="14" x2="7" y2="14"></line><line x1="9" y1="8" x2="15" y2="8"></line><line x1="17" y1="16" x2="23" y2="16"></line></svg>`;
const ICON_SPARK = `<svg class="sm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"></path></svg>`;

function copyBtn(text: string, label: string): string {
  return `<button type="button" class="pp-icon-button sm-copy-btn" data-copy-text="${esc(text)}" title="${esc(label)}" aria-label="${esc(label)}">${ICON_COPY}</button>`;
}

function clientEmblem(id: string): string {
  if (id === "antigravity") {
    return `<svg class="sm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2 3 20h4l5-11 5 11h4L12 2Z"></path></svg>`;
  }
  if (id === "codex") {
    return `<svg class="sm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>`;
  }
  return `<svg class="sm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 17 10 11 4 5"></polyline><line x1="12" y1="19" x2="20" y2="19"></line></svg>`;
}

function l1Tone(status: string): string {
  if (status === "completed" || status === "patch_ready") return "success";
  if (status === "failed" || status === "cancelled") return "danger";
  if (status === "needs_guidance" || status === "needs_review" || status === "interrupted") return "attention";
  if (status === "closed") return "default";
  return "accent";
}

const STANDARD_MODELS = [
  DEFAULT_MODEL,
  "syn:large:vision",
  "syn:small:vision",
  "syn:small:text",
  "hf:zai-org/GLM-5.3",
  "hf:moonshotai/Kimi-K3.1-Pro",
  "hf:openai/gpt-oss-120b",
  "hf:zai-org/GLM-5.3-Flash",
  "hf:Qwen/Qwen3.8-27B",
  "hf:thinkingmachines/Inkling-2-Mini",
  "syn:large:text",
];

export function renderOverview(state: SurfaceState): string {
  const auth = state.auth;
  const weekly = state.quota?.value?.weekly;
  const percentRemaining = weekly?.percent_remaining ?? null;
  const progressClass = percentRemaining !== null && percentRemaining <= 10
    ? "sm-progress-danger" : percentRemaining !== null && percentRemaining <= 25 ? "sm-progress-warn" : "";
  const quotaTone = percentRemaining === null ? "default" : percentRemaining <= 10 ? "danger" : percentRemaining <= 25 ? "attention" : "success";
  const quotaLabel = percentRemaining === null ? "No data" : percentRemaining <= 10 ? "Critical" : percentRemaining <= 25 ? "Low" : "Healthy";

  const cfg = state.config;
  const models = state.models?.value ?? [];
  const model = cfg?.model ?? DEFAULT_MODEL;
  const effort = cfg?.reasoning_effort ?? "medium";

  const modelOptions = (selected: string) => {
    const ids = new Set<string>(STANDARD_MODELS);
    if (selected) ids.add(selected);
    for (const m of models) ids.add(m.id);
    return [...ids]
      .map((id) => `<option value="${esc(id)}" ${id === selected ? "selected" : ""}>${esc(id)}</option>`)
      .join("");
  };

  const onboarding = !auth?.configured
    ? `<div class="sm-onboarding">
        <div class="sm-onboarding-steps">
          <span class="sm-step-pill"><span class="sm-step-num">1</span> Paste your Synthetic API key</span>
          <span class="sm-step-pill"><span class="sm-step-num">2</span> Connect your MCP client</span>
          <span class="sm-step-pill"><span class="sm-step-num">3</span> Run 1-shot or fan-out jobs</span>
        </div>
        <div class="sm-actions">
          <button type="button" class="pp-button sm-btn-sm" data-variant="primary" data-focus-id="api-key-input">Add API Key</button>
          <button type="button" class="pp-button sm-btn-sm" data-jump-tab="connect">Open Connect</button>
        </div>
      </div>`
    : "";

  return `
    ${onboarding}

    <div class="sm-grid-2">
      <article class="pp-card sm-card-flex">
        <div class="sm-card-head">
          <div class="sm-card-title">${ICON_GAUGE}<h2>Weekly Quota</h2></div>
          <div class="sm-actions">
            <span class="pp-badge" data-tone="${quotaTone}">${quotaLabel}</span>
            <button id="btn-refresh-quota" type="button" class="pp-button sm-btn-sm">Refresh</button>
          </div>
        </div>
        <div class="sm-quota-hero">
          <strong class="pp-num sm-quota-value">${percentRemaining !== null ? `${percentRemaining}% remaining` : "No weekly quota data"}</strong>
        </div>
        ${percentRemaining !== null ? `<div class="pp-progress sm-quota-progress ${progressClass}" role="progressbar" aria-label="Weekly quota remaining" aria-valuenow="${percentRemaining}">
          <div class="pp-progress-bar" style="width: ${Math.min(100, Math.max(0, percentRemaining))}%"></div>
        </div>` : ""}
        <div class="sm-meta-strip">
          <div class="sm-meta-item">
            <span class="sm-meta-label">Next refill</span>
            <span class="sm-meta-val pp-num">${esc(fmtCountdown(weekly?.next_regen_at ?? null))}</span>
          </div>
          <div class="sm-meta-item">
            <span class="sm-meta-label">Updated</span>
            <span class="sm-meta-val pp-num" title="${esc(state.quota?.updated_at ?? "")}">${esc(fmtTimestamp(state.quota?.updated_at))}</span>
          </div>
        </div>
        <div class="sm-card-footer">
          <label class="sm-check"><input id="chk-auto-quota" type="checkbox" ${state.autoRefreshQuota ? "checked" : ""}> Auto-refresh every 60s</label>
        </div>
      </article>

      <article class="pp-card sm-card-flex">
        <div class="sm-card-head">
          <div class="sm-card-title">${ICON_KEY}<h2>API Key &amp; Auth</h2></div>
          <span class="pp-badge" data-tone="${auth?.configured ? "success" : "attention"}">
            ${auth?.configured ? `Configured (${esc(auth.source)})` : "Not configured"}
          </span>
        </div>
        <div class="pp-field">
          <label for="api-key-input">Synthetic API Key ${auth?.masked ? `<span class="pp-badge sm-mono">${esc(auth.masked)}</span>` : ""}</label>
          <div class="sm-secret-wrap">
            <input id="api-key-input" class="pp-input" type="password" autocomplete="off" placeholder="<YOUR_API_KEY>">
            <button id="btn-toggle-key" type="button" class="pp-icon-button" aria-pressed="false" title="Show API key" aria-label="Show API key">${ICON_EYE}</button>
          </div>
        </div>
        <div class="sm-copy-row">
          <span class="sm-path-line" title="${esc(auth?.credentials_path ?? "")}">
            Stored at: ${esc(auth?.credentials_path ?? "—")}
          </span>
          ${auth?.credentials_path ? copyBtn(auth.credentials_path, "Copy credentials path") : ""}
        </div>
        <div class="sm-card-footer">
          <div class="sm-actions">
            <button id="btn-save-key" type="button" class="pp-button" data-variant="primary">Save Key</button>
            <button id="btn-test-key" type="button" class="pp-button">Test</button>
          </div>
          <button id="btn-clear-key" type="button" class="pp-button" data-variant="danger">Clear</button>
        </div>
      </article>
    </div>

    <article class="pp-card sm-card-flex">
      <div class="sm-card-head">
        <div class="sm-card-title">${ICON_SLIDERS}<h2>Model &amp; Guardrails</h2></div>
        <div class="sm-actions">
          <button id="btn-reset-recommended" type="button" class="pp-button sm-btn-sm">Use Recommended</button>
          <button id="btn-refresh-models" type="button" class="pp-button sm-btn-sm">Refresh Models (${models.length})</button>
        </div>
      </div>
      <form id="config-form" class="pp-stack">
        <p class="sm-form-section-title">Inference &amp; Limits</p>
        <div class="sm-form-grid-2">
          <div class="pp-field">
            <label for="cfg-model">Model</label>
            <select id="cfg-model" class="pp-input">${modelOptions(model)}</select>
          </div>
          <div class="pp-field">
            <label for="cfg-max-output">Max Output Tokens</label>
            <input id="cfg-max-output" class="pp-input" type="number" min="${MIN_OUTPUT_TOKENS}" max="${MAX_OUTPUT_TOKENS}" value="${cfg?.max_output_tokens ?? DEFAULT_OUTPUT_TOKENS}">
          </div>
        </div>
        <div class="sm-form-grid-2">
          <div class="pp-field">
            <label for="cfg-reasoning-effort">Reasoning Effort</label>
            <select id="cfg-reasoning-effort" class="pp-input">
              <option value="none" ${effort === "none" ? "selected" : ""}>none (no thinking, fastest)</option>
              <option value="low" ${effort === "low" ? "selected" : ""}>low (fast)</option>
              <option value="medium" ${effort === "medium" ? "selected" : ""}>medium (recommended)</option>
              <option value="high" ${effort === "high" ? "selected" : ""}>high (slower)</option>
            </select>
          </div>
          <div class="pp-field">
            <label for="cfg-max-turns">Agent Max Turns</label>
            <input id="cfg-max-turns" class="pp-input" type="number" min="1" max="${MAX_AGENT_TURNS}" value="${cfg?.agent_default_max_turns ?? MAX_AGENT_TURNS}">
          </div>
        </div>
        <p class="sm-form-section-title">Memory &amp; Safety</p>
        <div class="sm-form-grid-2">
          <div class="pp-field">
            <label for="cfg-l2-thresh">L2 Promotion Threshold</label>
            <input id="cfg-l2-thresh" class="pp-input" type="number" min="1" max="10" value="${cfg?.l2_promotion_threshold ?? 2}">
            <span class="sm-field-hint">Occurrences before an L2 fix is suggested for L3.</span>
          </div>
          <div class="pp-field">
            <label for="cfg-l3-cap">L3 Hard Token Cap</label>
            <input id="cfg-l3-cap" class="pp-input" type="number" min="100" max="1200" value="${cfg?.l3_max_tokens ?? 400}">
            <span class="sm-field-hint">Maximum tokens injected into worker system prompts.</span>
          </div>
        </div>
        <div class="sm-card-footer">
          <div class="sm-actions">
            <label class="sm-toggle-pill"><input id="cfg-block-fast" type="checkbox" ${cfg?.block_fast_mode !== false ? "checked" : ""}> Block <code>fast:*</code> (2x quota)</label>
            <label class="sm-toggle-pill"><input id="cfg-agent-enabled" type="checkbox" ${cfg?.agent_enabled !== false ? "checked" : ""}> Enable agent jobs</label>
          </div>
          <button type="submit" class="pp-button" data-variant="primary">Save Settings</button>
        </div>
      </form>
    </article>

    <article class="pp-card sm-card-flex">
      <div class="sm-card-head">
        <div class="sm-card-title">${ICON_SPARK}<h2>Quick Playground</h2></div>
        <div class="sm-actions">
          <span class="pp-badge sm-mono">${esc(model)} · ${esc(effort)}</span>
          <button id="btn-pg-run" type="button" class="pp-button" data-variant="primary">Run 1-Shot</button>
        </div>
      </div>
      <div class="pp-field">
        <label for="pg-prompt">Prompt <span class="sm-field-hint">(⌘↵ / Ctrl+↵ to run)</span></label>
        <textarea id="pg-prompt" class="pp-input" rows="3" placeholder="Say hello in one sentence."></textarea>
      </div>
      ${
        state.playgroundOutput
          ? `<div class="sm-output-shell">
              <div class="sm-output-bar">
                <span>Response</span>
                ${copyBtn(state.playgroundOutput, "Copy response")}
              </div>
              <pre id="pg-output" class="sm-pre">${esc(state.playgroundOutput)}</pre>
            </div>`
          : ""
      }
    </article>
  `;
}

export function renderConnect(state: SurfaceState): string {
  const connectedCount = state.clients.filter((c) => c.connected).length;
  const skillCount = state.clients.filter((c) => c.skill_installed).length;

  return `
    <article class="pp-card sm-connect-hero">
      <div class="sm-connect-brand">
        <img src="assets/icon.png" class="sm-hero-logo" width="40" height="40" alt="Synthetic MCP">
        <div>
          <div class="sm-card-head" style="margin-bottom: 2px;">
            <h2>1-Click MCP &amp; Skill Connector</h2>
          </div>
          <p class="sm-muted" style="margin: 0;">After rebuilding or updating this surface, reconnect or restart your MCP client so it loads the new binary.</p>
        </div>
      </div>
      <div class="sm-actions">
        <span class="pp-badge" data-tone="${connectedCount > 0 ? "success" : "default"}">${connectedCount}/${state.clients.length} connected</span>
        <span class="pp-badge" data-tone="${skillCount > 0 ? "accent" : "default"}">${skillCount}/${state.clients.length} skills</span>
        <span class="pp-badge">macOS · Windows · Linux</span>
      </div>
    </article>

    <div class="pp-stack">
      ${
        state.clients.length === 0
          ? `<div class="pp-empty">
              <p>No supported MCP clients were detected in this environment.</p>
            </div>`
          : state.clients
              .map(
                (c) => `
        <article class="pp-card sm-card-flex sm-client-card" data-connected="${c.connected ? "true" : "false"}">
          <div class="sm-card-head">
            <div class="sm-actions">
              <span class="sm-client-emblem">${clientEmblem(c.id)}</span>
              <h3>${esc(c.name)}</h3>
              <span class="pp-badge" data-tone="${c.connected ? (c.command_matches ? "success" : "attention") : "default"}">
                ${c.connected ? (c.command_matches ? "Connected" : "Path mismatch") : "Disconnected"}
              </span>
              ${c.skill_installed ? '<span class="pp-badge" data-tone="success">Skill Installed</span>' : ""}
              ${c.binary_exists ? "" : '<span class="pp-badge" data-tone="attention">Binary missing</span>'}
            </div>
            <div class="sm-actions">
              <button type="button" class="pp-button sm-btn-sm" data-variant="primary" data-client-connect="${esc(c.id)}">${c.connected ? "Reconnect" : "Connect MCP"}</button>
              <button type="button" class="pp-button sm-btn-sm" data-client-skill="${esc(c.id)}">${c.skill_installed ? "Update Skill" : "Install Skill"}</button>
              ${c.connected ? `<button type="button" class="pp-button sm-btn-sm" data-variant="danger" data-client-disconnect="${esc(c.id)}">Disconnect</button>` : ""}
            </div>
          </div>
          <div class="sm-kv">
            <span class="sm-kv-label">Config</span>
            <div class="sm-kv-val"><span class="sm-path-line" title="${esc(c.config_path)}">${esc(c.config_path)}</span>${copyBtn(c.config_path, `Copy ${c.name} config path`)}</div>
            <span class="sm-kv-label">Skill</span>
            <div class="sm-kv-val"><span class="sm-path-line" title="${esc(c.skill_path)}">${esc(c.skill_path)}</span>${copyBtn(c.skill_path, `Copy ${c.name} skill path`)}</div>
            <span class="sm-kv-label">Binary</span>
            <div class="sm-kv-val"><span class="sm-path-line" title="${esc(c.expected_command)}">${esc(c.expected_command)}</span>${copyBtn(c.expected_command, `Copy ${c.name} binary path`)}</div>
          </div>
          ${c.error ? `<div class="pp-banner" data-tone="error">${esc(c.error)}</div>` : ""}
        </article>`,
              )
              .join("")
      }
    </div>
  `;
}

function renderMemoryL1(state: SurfaceState): string {
  return `
    <article class="pp-card">
      <div class="sm-card-head">
        <h2>Layer 1 — Short-Term Sessions (${state.l1.length})</h2>
        <span class="sm-muted">Active ping-pong worktrees and session state</span>
      </div>
      ${
        state.l1.length === 0
          ? `<div class="pp-empty"><p>No L1 sessions recorded yet. Start a fan-out batch to see live worktree sessions here.</p></div>`
          : `<div class="sm-table-wrap">
              <table class="pp-table">
                <thead><tr><th>ID</th><th>Repo</th><th>Status</th><th>Turns</th><th>Task / Diff</th><th>Actions</th></tr></thead>
                <tbody>
                  ${state.l1
                    .map(
                      (s) => `<tr>
                    <td class="sm-mono sm-nowrap" title="${esc(s.id)}">${esc(s.id.slice(0, 8))}</td>
                    <td>
                      <div><strong>${esc(repoBasename(s.repo_path))}</strong></div>
                      <div class="sm-path-line" title="${esc(s.repo_path)}">${esc(s.repo_path)}</div>
                    </td>
                    <td class="sm-nowrap"><span class="pp-badge" data-tone="${l1Tone(s.status)}">${esc(s.status)}</span></td>
                    <td class="pp-num sm-nowrap">${s.turns_used}/${s.max_turns}</td>
                    <td>
                      <div>${esc(s.task.slice(0, 120))}</div>
                      ${s.last_error ? `<div class="sm-muted sm-preview-err">${esc(s.last_error.slice(0, 120))}</div>` : ""}
                      ${s.last_diff || s.last_verify_output ? `<details class="sm-details"><summary class="sm-muted">Diff / Verify</summary>${s.last_diff ? `<pre class="sm-pre">${esc(s.last_diff)}</pre>` : ""}${s.last_verify_output ? `<pre class="sm-pre">${esc(s.last_verify_output)}</pre>` : ""}</details>` : ""}
                    </td>
                    <td class="sm-nowrap">
                      <div class="sm-cell-actions">
                        ${s.status !== "closed" ? `<button type="button" class="pp-button sm-btn-sm" data-l1-close="${esc(s.id)}">Close</button>` : ""}
                        <button type="button" class="pp-button sm-btn-sm" data-variant="danger" data-l1-del="${esc(s.id)}">Delete</button>
                      </div>
                    </td>
                  </tr>`,
                    )
                    .join("")}
                </tbody>
              </table>
            </div>`
      }
    </article>
  `;
}

function renderMemoryL2(state: SurfaceState): string {
  return `
    <article class="pp-card">
      <div class="sm-card-head">
        <h2>Layer 2 — Long-Term Fix Bank (${state.l2.entries.length})</h2>
        <span class="sm-muted">Selectively retrieved (top ≤ 3, 0 tokens if unmatched)</span>
      </div>
      <form id="l2-form" class="pp-stack" style="margin-bottom: var(--pp-space-4);">
        <input id="l2-id" type="hidden" value="">
        <div id="l2-edit-banner" class="sm-edit-banner" hidden>
          <span id="l2-edit-label">Editing fix</span>
          <span class="sm-muted">Submit to update or Clear Form to cancel</span>
        </div>
        <div class="sm-form-grid-2">
          <div class="pp-field"><label for="l2-scope">Scope</label><input id="l2-scope" class="pp-input" value="global" placeholder="global or /repo/path"></div>
          <div class="pp-field"><label for="l2-sig">Signature</label><input id="l2-sig" class="pp-input" placeholder="Error pattern or file glob"></div>
        </div>
        <div class="sm-form-grid-2">
          <div class="pp-field"><label for="l2-cause">Root Cause</label><input id="l2-cause" class="pp-input" placeholder="What broke (1 line)"></div>
          <div class="pp-field"><label for="l2-fix">Resolution</label><input id="l2-fix" class="pp-input" placeholder="How to fix it (1 line)"></div>
        </div>
        <div class="sm-actions">
          <button type="submit" class="pp-button" data-variant="primary">Add / Update L2 Fix</button>
          <button id="btn-l2-cancel" type="button" class="pp-button" data-variant="ghost">Clear Form</button>
        </div>
      </form>
      ${
        state.l2.entries.length === 0
          ? `<div class="pp-empty"><p>No L2 fixes recorded yet. Proven broken-to-fixed patterns appear here automatically.</p></div>`
          : `<div class="sm-table-wrap">
              <table class="pp-table">
                <thead><tr><th>ID</th><th>Scope</th><th>Signature</th><th>Root Cause → Resolution</th><th>Hits</th><th>Actions</th></tr></thead>
                <tbody>
                  ${state.l2.entries
                    .map(
                      (m) => `<tr class="${m.enabled ? "" : "sm-row-disabled"}">
                    <td class="pp-num sm-nowrap">#${m.id}</td>
                    <td class="sm-mono">${esc(m.scope)}</td>
                    <td>
                      <strong>${esc(m.signature)}</strong>
                      ${m.promoted_to_l3 ? ' <span class="pp-badge" data-tone="accent">Promoted</span>' : ""}
                      ${!m.enabled ? ' <span class="pp-badge" data-tone="default">Disabled</span>' : ""}
                    </td>
                    <td><div>${esc(m.root_cause)}</div><div class="sm-muted">→ ${esc(m.resolution)}</div></td>
                    <td class="pp-num sm-nowrap">${m.occurrences}× (used ${m.retrieved_count})</td>
                    <td class="sm-nowrap">
                      <div class="sm-cell-actions">
                        <button type="button" class="pp-button sm-btn-sm" data-l2-edit="${m.id}">Edit</button>
                        <button type="button" class="pp-button sm-btn-sm" data-l2-toggle="${m.id}" data-enabled="${m.enabled ? "0" : "1"}">${m.enabled ? "Disable" : "Enable"}</button>
                        <button type="button" class="pp-button sm-btn-sm" data-variant="danger" data-l2-del="${m.id}">Delete</button>
                      </div>
                    </td>
                  </tr>`,
                    )
                    .join("")}
                </tbody>
              </table>
            </div>`
      }
    </article>
  `;
}

function renderMemoryL3(state: SurfaceState): string {
  const maxTok = state.l3.max_tokens || 400;
  const activeContent = state.l3.versions.find((v) => v.is_active === 1)?.content ?? "";
  const estTok = estimateTokens(activeContent);
  const pct = Math.min(100, Math.round((estTok / maxTok) * 100));
  const meterClass = estTok > maxTok ? "sm-progress-danger" : estTok > maxTok * 0.85 ? "sm-progress-warn" : "";

  return `
    <article class="pp-card">
      <div class="sm-card-head">
        <h2>Layer 3 — System Prompt Versions (Cap: ${maxTok} tokens)</h2>
        <span class="sm-muted">Distilled rules injected into every worker run</span>
      </div>
      <form id="l3-form" class="pp-stack" style="margin-bottom: var(--pp-space-4);">
        <div class="pp-field">
          <label for="l3-content">New Distilled System Prompt Version</label>
          <textarea id="l3-content" class="pp-input" rows="4">${esc(activeContent)}</textarea>
          <div class="sm-token-meter">
            <div class="sm-token-meter-head">
              <span>Estimated token budget</span>
              <span id="l3-token-count" class="pp-num">${estTok} / ${maxTok} tok</span>
            </div>
            <div id="l3-token-meter" class="pp-progress ${meterClass}">
              <div id="l3-token-bar" class="pp-progress-bar" style="width: ${pct}%"></div>
            </div>
          </div>
        </div>
        <div class="pp-field">
          <label for="l3-note">Version Note</label>
          <div class="sm-inline-input">
            <input id="l3-note" class="pp-input" placeholder="e.g. Promoted #1, #2">
            <button type="submit" class="pp-button" data-variant="primary">Save &amp; Activate</button>
          </div>
        </div>
      </form>
      <div class="sm-table-wrap">
        <table class="pp-table">
          <thead><tr><th>Version</th><th>Scope</th><th>Tokens</th><th>Note</th><th>Prompt Content</th><th>Actions</th></tr></thead>
          <tbody>
            ${state.l3.versions
              .map(
                (v) => `<tr class="${v.is_active ? "sm-row-active" : ""}">
                <td class="sm-nowrap"><strong>v${v.version}</strong> ${v.is_active ? '<span class="pp-badge" data-tone="success">Active</span>' : ""}</td>
                <td class="sm-mono">${esc(v.scope || "global")}</td>
                <td class="pp-num sm-nowrap">${v.token_count} / ${maxTok}</td>
                <td>${esc(v.note || "—")}</td>
                <td><pre class="sm-pre">${esc(v.content)}</pre></td>
                <td class="sm-nowrap">
                  <div class="sm-cell-actions">
                    ${!v.is_active ? `<button type="button" class="pp-button sm-btn-sm" data-l3-activate="${v.version}">Activate</button>` : ""}
                    ${!v.is_active ? `<button type="button" class="pp-button sm-btn-sm" data-variant="danger" data-l3-del="${v.version}">Delete</button>` : ""}
                  </div>
                </td>
              </tr>`,
              )
              .join("")}
          </tbody>
        </table>
      </div>
    </article>
  `;
}

export function renderMemory(state: SurfaceState): string {
  const candidates = state.l2.promotion_candidates;
  const activeL3 = state.l3.versions.find((v) => v.is_active === 1)?.version ?? 1;
  const subTab = state.memoryTab ?? "l1";

  return `
    ${
      candidates.length
        ? `<div class="pp-banner" data-tone="attention">
            <span><strong>${candidates.length} L2 fix(es) reached the promotion threshold</strong> — distill them into a concise L3 version.</span>
            <button type="button" class="pp-button sm-btn-sm" data-memory-tab="l3">Open L3 Prompt</button>
          </div>`
        : ""
    }

    <div class="sm-nav-bar">
      <nav class="pp-segmented sm-subtabs" role="tablist" aria-label="Memory layers">
        <button type="button" role="tab" data-memory-tab="l1" aria-selected="${subTab === "l1" ? "true" : "false"}">L1 Sessions (${state.l1.length})</button>
        <button type="button" role="tab" data-memory-tab="l2" aria-selected="${subTab === "l2" ? "true" : "false"}">L2 Fix Bank (${state.l2.entries.length})</button>
        <button type="button" role="tab" data-memory-tab="l3" aria-selected="${subTab === "l3" ? "true" : "false"}">L3 Prompt (v${activeL3})</button>
      </nav>
    </div>

    ${subTab === "l1" ? renderMemoryL1(state) : subTab === "l2" ? renderMemoryL2(state) : renderMemoryL3(state)}
  `;
}

export function renderHistory(state: SurfaceState): string {
  const s = state.stats;
  return `
    <div class="sm-stats-grid">
      <div class="pp-stat">
        <div class="sm-stat-head"><span class="pp-stat-label">Total Calls</span></div>
        <span class="pp-stat-value">${fmtInt(s?.total_calls)}</span>
        <span class="pp-stat-meta">${fmtInt(s?.error_calls)} error(s)</span>
      </div>
      <div class="pp-stat">
        <div class="sm-stat-head"><span class="pp-stat-label">Tokens (In / Out)</span></div>
        <span class="pp-stat-value">${fmtInt(s?.input_tokens)} / ${fmtInt(s?.output_tokens)}</span>
        <span class="pp-stat-meta">Cumulative usage</span>
      </div>
      <div class="pp-stat">
        <div class="sm-stat-head"><span class="pp-stat-label">Avg Latency</span></div>
        <span class="pp-stat-value">${fmtLatency(s?.avg_latency_ms)}</span>
        <span class="pp-stat-meta">End-to-end</span>
      </div>
      <div class="pp-stat">
        <div class="sm-stat-head"><span class="pp-stat-label">Memory (L1 / L2 / L3)</span></div>
        <span class="pp-stat-value">${fmtInt(s?.active_l1_sessions)} / ${fmtInt(s?.l2_entries)} / v${s?.active_l3_version ?? 1}</span>
        <span class="pp-stat-meta">Active layers</span>
      </div>
    </div>

    <article class="pp-card">
      <div class="sm-card-head">
        <h2>Invocation History</h2>
        <div class="sm-actions">
          <select id="history-filter" class="pp-input" style="width: auto;">
            <option value="all" ${state.historyFilter === "all" ? "selected" : ""}>All Tools</option>
            <option value="synthetic_ask" ${state.historyFilter === "synthetic_ask" ? "selected" : ""}>synthetic_ask</option>
            <option value="synthetic_summarize" ${state.historyFilter === "synthetic_summarize" ? "selected" : ""}>synthetic_summarize</option>
            <option value="synthetic_review_diff" ${state.historyFilter === "synthetic_review_diff" ? "selected" : ""}>synthetic_review_diff</option>
            <option value="synthetic_triage" ${state.historyFilter === "synthetic_triage" ? "selected" : ""}>synthetic_triage</option>
            <option value="synthetic_fanout" ${state.historyFilter === "synthetic_fanout" ? "selected" : ""}>synthetic_fanout</option>
          </select>
          <button id="btn-clear-history" type="button" class="pp-button sm-btn-sm" data-variant="danger">Clear History</button>
        </div>
      </div>
      ${
        state.history.length === 0
          ? `<div class="pp-empty"><p>No invocations recorded yet. Tool calls from your MCP client will appear here.</p></div>`
          : `<div class="sm-table-wrap">
              <table class="pp-table">
                <thead><tr><th>Time</th><th>Tool</th><th>Model</th><th>Status</th><th>Tokens</th><th>Latency</th><th>Preview</th></tr></thead>
                <tbody>
                  ${state.history
                    .map(
                      (h) => `<tr>
                    <td class="sm-muted sm-nowrap">${esc(fmtTimestamp(h.created_at))}</td>
                    <td class="sm-nowrap"><span class="sm-tool-pill">${esc(h.tool)}</span></td>
                    <td class="sm-mono">${esc(h.model)}</td>
                    <td class="sm-nowrap"><span class="pp-badge" data-tone="${h.status === "ok" ? "success" : "danger"}">${esc(h.status)}</span></td>
                    <td class="pp-num sm-nowrap">${fmtInt(h.input_tokens)}/${fmtInt(h.output_tokens)}</td>
                    <td class="pp-num sm-nowrap">${fmtLatency(h.latency_ms)}</td>
                    <td>
                      <div class="sm-muted">${esc(h.request_preview.slice(0, 90))}</div>
                      <div class="${h.error_message ? "sm-preview-err" : ""}">${esc((h.error_message || h.response_preview).slice(0, 120))}</div>
                    </td>
                  </tr>`,
                    )
                    .join("")}
                </tbody>
              </table>
            </div>`
      }
    </article>
  `;
}
