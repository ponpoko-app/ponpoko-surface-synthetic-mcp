import type { WorkingTreeSnapshot } from "./agent-tools.ts";
import type { VerificationCheck } from "./verification.ts";

interface Batch {
  id: string;
  repo_path: string;
  setup_command?: string;
  share_paths?: string[];
  base?: "head" | "working_tree";
  snapshot?: WorkingTreeSnapshot;
  base_commit: string;
  heartbeat_ms: number;
  request_json: string;
}

interface JobRecord {
  job_id: string;
  session_id: string;
  result_json: string | null;
}

interface Receipt {
  kind: "agent" | "script";
  status: "patch_ready" | "completed" | "needs_guidance" | "needs_review" | "cancelled" | "no_changes" | "failed";
  model?: string;
  reasoning_effort?: "none" | "low" | "medium" | "high";
  worktree: string | null;
  summary: string;
  patch_path?: string;
  diff_stat?: string;
  changed_files?: string[];
  check?: "git_diff_check_passed" | "git_diff_check_failed";
  turns_used?: number;
  turn_trace?: string[];
  linked_paths?: string[];
  checks?: VerificationCheck[];
  uncertainties?: string[];
  needs_review?: boolean;
  blocker?: string;
  timeout_stage?: string;
  resumable?: boolean;
  outside_owned_paths?: string[];
  command?: string;
  exit_code?: number | null;
  output?: string;
  timed_out?: boolean;
  duration_ms?: number;
  log_path?: string | null;
}

