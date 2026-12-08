import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface WorktreeOwner {
  session_id: string;
  data_dir: string;
  repo_path: string;
  created_at: string;
}

export function worktreeRoot(): string {
  return join(tmpdir(), "synthetic-mcp-worktrees");
}

export function ownerMarkerPath(sessionId: string): string {
  return join(worktreeRoot(), ".owners", `${sessionId.slice(0, 8)}.json`);
}

export function readOwnerMarker(sessionId: string): WorktreeOwner | null {
  try {
    const parsed = JSON.parse(readFileSync(ownerMarkerPath(sessionId), "utf8")) as WorktreeOwner;
    return typeof parsed?.data_dir === "string" ? parsed : null;
  } catch {
    return null;
  }
}

export function writeOwnerMarker(owner: WorktreeOwner): void {
  try {
    mkdirSync(dirname(ownerMarkerPath(owner.session_id)), { recursive: true });
    writeFileSync(ownerMarkerPath(owner.session_id), `${JSON.stringify(owner, null, 2)}\n`, { mode: 0o600 });
  } catch {}
}

export function removeOwnerMarker(sessionId: string): void {
  try {
    rmSync(ownerMarkerPath(sessionId), { force: true });
  } catch {}
}
