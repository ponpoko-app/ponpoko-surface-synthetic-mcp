import type { L1SessionRecord, L2MemoryRecord } from "./db.ts";
import type { VerificationCheck } from "./verification.ts";

export interface AgentResult {
  session_id: string;
  status: L1SessionRecord["status"];
  workdir: string;
  repo_path: string;
  worktree_branch: string | null;
  turns_used: number;
  max_turns: number;
  summary: string;
  question_for_master?: string;
  diff: string;
  verify_output: string;
  l2_used: Array<{ id: number; signature: string }>;
  promotion_candidates: L2MemoryRecord[];
  checks: VerificationCheck[];
  turn_trace: string[];
  linked_paths?: string[];
  uncertainties: string[];
  needs_review: boolean;
  reasoning_effort?: "none" | "low" | "medium" | "high";
  error?: string;
}
