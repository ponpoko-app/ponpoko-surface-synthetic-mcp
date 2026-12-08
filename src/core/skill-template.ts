export const SYNTHETIC_MCP_SKILL = `---
name: synthetic-mcp
description: Delegate coding work, deterministic scripts, evidence gathering, and technical reading to Synthetic workers and bounded local execution.
---

# Synthetic Fan-out Playbook

The model and reasoning effort default to the user's configured UI settings (with a 65,536-token output budget, which is both the default and the cap). Omit \`reasoning_effort\` on initial calls so the configured setting is respected. Use specialist tools when they are the shortest reliable path. Delegate bounded agent and script work through \`synthetic_fanout\`; there is no single-worker API.

## Route work deliberately
- Test or build failure: call \`synthetic_triage\` first. It combines selected files, literal searches, diffs, and logs in one evidence-checked call.
- Large source or log input: call \`synthetic_summarize\` instead of loading it into the main context.
- Non-trivial diff: call \`synthetic_review_diff\` before finalizing.
- Focused one-shot question or draft: call \`synthetic_ask\`.
- One coding task: start a fan-out batch containing one agent job.
- Independent coding tasks, commands, or a mixture: start one batch containing all independent jobs.
- Small git or shell operations: run them directly rather than starting a batch.

## One execution contract
Every job must declare \`kind\` explicitly.

Agent job:
\`\`\`json
{
  "id": "fix",
  "kind": "agent",
  "task": "Fix the parser behavior",
  "acceptance_commands": ["bun test ./test/parser.test.ts"],
  "setup_command": "bun install --ignore-scripts",
  "scripts": {
    "test": "bun test test/parser.test.ts",
    "lint": "bun run lint"
  }
}
\`\`\`

Script job:
\`\`\`json
{
  "id": "types",
  "kind": "script",
  "command": "bunx tsc --noEmit"
}
\`\`\`

Start with:
\`\`\`json
{
  "action": "start",
  "repo_path": "/absolute/repo",
  "share_paths": ["target"],
  "base": "head",
  "jobs": [
    { "id": "tests", "kind": "script", "command": "bun test" },
    { "id": "types", "kind": "script", "command": "bunx tsc --noEmit" },
    { "id": "fix", "kind": "agent", "task": "Fix the failing parser behavior", "acceptance_commands": ["bun test test/parser.test.ts"] }
  ]
}
\`\`\`

Steer a stopped worker, give it more turns, and optionally escalate \`reasoning_effort\` only when it stopped with \`needs_guidance\` or \`failed\`:
\`\`\`json
{
  "action": "steer",
  "batch_id": "batch-8f1c",
  "job_id": "fix",
  "feedback": "The test file does not exist yet; write it, then finish.",
  "extra_turns": 4,
  "reasoning_effort": "medium"
}
\`\`\`

Wait for a job to change state instead of polling on a timer:
\`\`\`json
{ "batch_id": "batch-8f1c", "wait_seconds": 30 }
\`\`\`
The answer is the whole status plus \`waited_ms\` and \`state_changed\`; it returns early when a job reaches \`completed\`, \`patch_ready\`, \`needs_guidance\`, or \`failed\`.

A batch accepts one to six jobs, including at most three agent jobs. Script jobs run concurrently without model calls. A batch containing only scripts needs no Synthetic API key. Every job starts from the same committed HEAD and receives its own worktree.

## Agent behavior
- Give a clear \`task\` and executable \`acceptance_commands\`. Pass \`prefetch_files\` (up to 15 paths) to preload full numbered file contents into T1 without spending read turns; \`files\` is a lighter hint.
- Set \`auto_resume: 1..5\` on an agent job if you want guard stops (like long read streaks) to auto-steer once in-loop before escalating to \`needs_guidance\` (after an auto-resume, the read-only guard tightens to 3 turns so a stalled worker escalates fast).
- Read \`synthetic_fanout_status\` with \`brief: true\` for a compact per-job summary. It includes \`last_edit_turn\`, \`turns_since_edit\`, \`last_check_turn\`, \`turns_since_check\`, \`unverified_edit_turns\` (when > 0), \`stale_scripts\`, \`net_lines_delta\`, \`largest_growth_file\`, \`first_green_turn\`, \`turns_since_green\`, \`turns_since_first_green\`, \`post_green_edits\` (when > 0), \`checks_passed_at_rev\` (for example \`2/3\`), \`checks_green\`, \`last_check\` (including host-side \`log_path\`), \`stall_reason\`, \`reasoning_effort\`, \`current_activity\`, \`overlaps\` (live across running jobs), \`server_version\`, and the usual job receipt fields. The same live progress fields remain in a \`state_changed: false\` heartbeat. \`checks_green\` means every declared script passed at the current content revision.
- Keep each agent job scoped to 1-2 cohesive subsystems; splitting large multi-subsystem tasks into smaller parallel jobs avoids timeouts and yields cleaner patches.
- Pass \`files: [...]\` to \`synthetic_review_diff\` to target specific paths; large diffs (including single large code files) are automatically split along file and hunk boundaries into up to 6 chunks reviewed in parallel within a 150s latency budget. Optional \`model\` overrides the model on \`synthetic_fanout\` agent jobs, \`synthetic_review_diff\`, \`synthetic_ask\`, \`synthetic_triage\`, and \`synthetic_summarize\` (\`fast:*\` and \`infinite:*\` remain blocked). Optional \`fallback_model\` on \`synthetic_review_diff\` permits one fallback after a retryable stall, timeout, or exhausted upstream 5xx within the same budget; results report \`requested_model\`, \`fallback_used\`, and \`model_calls\`.
- Add \`constraints\` and \`owned_paths\` only when they express real boundaries. \`owned_paths\` accepts repository-relative paths, directory prefixes, and globs such as \`src/*.tsx\` or \`src/**\`. Worker \`write_file\` and \`edit_file\` reject paths outside the declared set before mutation; the worker can call \`ask_master\`, and frontier can explicitly expand the set during steering with \`allow_paths\`. Final patch capture honors live \`allow_paths\` grants and lands script-generated out-of-scope files or \`git diff --check\` whitespace warnings as \`needs_review\` (with patch and worktree intact) rather than \`failed\`.
- Declare named \`scripts\` when the agent should run tests, lint, builds, or other checks during its model loop. \`run_script\` returns exit status and bounded output, not a host log path. Full logs stay host-side in \`checks\` and \`last_check.log_path\` for \`synthetic_triage\`. Output captured before bounded-tail truncation can include a separate changed-file diagnostics section with nearby context; repo-relative, cwd-relative, and unique suffix paths are recognized, ambiguous suffixes are not attributed, and warnings never become failures merely by appearing.
- Agent reasoning respects the user's configured global \`reasoning_effort\` setting by default -- **omit \`reasoning_effort\` on initial \`start\` calls** instead of passing \`medium\`. Only pass \`reasoning_effort\` (\`low\`, \`medium\`, or \`high\`) when \`steer\`ing or retrying a job that stopped with \`needs_guidance\`, \`failed\`, or \`needs_review\` and needs deeper reasoning. \`synthetic_review_diff\`, \`synthetic_ask\`, and \`synthetic_triage\` also respect the configured global setting unless overridden (\`synthetic_review_diff\` supports \`none\` on thinking-heavy models like \`syn:large:text\` for fastest non-thinking reviews). If a model stalls or exhausts its token budget during reasoning, the harness automatically steps down (\`high/medium -> low -> none\`) and retries. Conversely, if a worker starting at \`none\` or \`low\` hits repeated syntax/parse errors, delimiter imbalances, or extended unverified edit/failure streaks, the harness automatically steps up (\`none -> low -> medium\`).
- Set \`setup_command\` (per batch or per job) for the one command the fresh worktree needs before the first model turn, such as \`bun install --ignore-scripts\`. It runs once, costs no model turn, is reported as a check, and a failure stops the job immediately as \`needs_guidance\`.
- Auto-linked dependency directories: \`node_modules\`, \`.venv\`, \`venv\`, \`vendor\`, and \`Pods\` are automatically discovered breadth-first and symlinked (NTFS junction on Windows) from the source repo down to **depth 4** (e.g. \`app/node_modules\`, up to 24 directories; git-tracked folders are left untouched). Materialized paths are reported in \`linked_paths\`.
- Repo-level \`.worktreeinclude\`: if the repository has a \`.worktreeinclude\` file (gitignore-style paths or globs, e.g. \`.env.*\`, \`target\`, \`apps/*/dist\`), those files and directories are automatically materialized into every worktree without repeating \`share_paths\`.
- \`share_paths\` can be set at the **batch level** or overridden **per job** (pass \`share_paths: ["app/src-tauri/target"]\` only on Rust jobs, or \`share_paths: []\` on a job to opt out of batch/remembered paths). Pass \`share_paths\` explicitly (or rely on \`.worktreeinclude\`) for:
  1. Writable build caches you want specific workers to reuse (e.g. \`share_paths: ["target"]\` or \`["app/src-tauri/target"]\`). On macOS APFS and Linux Btrfs/XFS, directories in \`share_paths\` and \`.worktreeinclude\` are asynchronously **Copy-on-Write cloned** (reporting \`setting_up_worktree: cloning <path>\`) so parallel workers get isolated writable copies without build-lock contention; on ext4 or Windows NTFS they fall back to symlink/junction (single files like \`.env\` are always copied cleanly).
  2. Any dependency directory nested **deeper than depth 4** or using a non-standard folder name (e.g. \`share_paths: ["a/b/c/d/e/node_modules"]\`).
  If a dependency directory is deeper than depth 4 and not listed in \`.worktreeinclude\` or \`share_paths\` (or not installed in the source repo yet), either add its repo-relative path to \`share_paths\` or pass a \`setup_command\` (such as \`bun install --ignore-scripts\`). Shared and included paths are always excluded from the captured patch.
- \`base: "working_tree"\` snapshots the repository's uncommitted files (including renames and untracked files inside new directories) into an internal baseline commit inside the worktree before linking dependencies, without touching the user's repo. The captured \`.patch\` and \`changed_files\` contain **only** the worker's own edits relative to that baseline (if the worker edited nothing, \`changed_files\` is \`[]\` and no patch is emitted); \`preexisting_changed_files\` is still reported for visibility.
- Per-repo memory: batch-level \`share_paths\` are remembered per repository for subsequent batches (unless overridden by batch or per-job \`share_paths\`), and once a path is reused 3+ times without being in \`.worktreeinclude\`, \`synthetic_fanout_status\` surfaces \`worktreeinclude_suggestions\`. When a steered job recovers from a blocker and succeeds, the fix is auto-recorded into L2 memory and ready L2->L3 promotions appear in \`promotion_candidates\`.
- A worktree starts from the committed HEAD plus the repository's git-ignored dependency directories, so \`node_modules\` is readable without spending a turn on it.
- One turn may carry several independent file writes or edits; they are applied together, and calls that touch the same path or run a script stay ordered.
- Workers are instructed to write summaries, \`ask_master\` questions, and blocker reports in the same language as the task prompt.
- The progress monitor stores content \`edit_revision\`, \`post_green_edits\`, and latest results in \`checks_by_script\`. A no-op edit does not advance the revision, and a new steer starts a fresh green/detection window. When all declared scripts pass, \`run_script\` cues the worker to call \`finish_task\`; if the worker lingers idle after green (nudge at +2 turns, hard stop at +5) or keeps over-polishing after first green (nudge at +5 turns, hard stop at +8 green / +10 total), the harness automatically runs \`acceptance_commands\`, captures the patch, and stops cleanly as \`needs_review\` (resumable via \`steer\` if anything was missed) or \`needs_guidance\` if acceptance fails. Repeated/alternating action-observation loops also hard-stop on the second strike after a warning.
- A job stops early as \`needs_guidance\` instead of burning its budget when:
  - verification (\`run_script\` or acceptance checks) fails with the same normalized error signature 3 times without a passing check in between (even if read/edit turns happen between attempts),
  - the same tool error repeats twice in a row,
  - three consecutive tool or check failures happen,
  - eight turns are spent reading/listing before writing any file (3 turns after \`auto_resume\`),
  - more than ten consecutive read-only turns happen after writing without editing a file or running a check, or
  - 15 turns are spent editing without running any declared verification script (20 turns when no scripts are declared; nudged at 8/12 turns), or
  - 20 turns are spent editing and running only partial scripts while other declared scripts remain stale (nudged at 12/16 turns).
  Old tool outputs (\`read_file\`, \`run_script\`, \`search_text\`, large \`write_file\` bodies) beyond the most recent 6 turns are automatically compacted in model context while keeping full history in session storage.
  The result carries \`blocker\` and every file it already changed.
- Steering a job that stopped with \`needs_guidance\` or \`failed\` resumes it in the same worktree with the same session, so nothing it already wrote is thrown away.
- An exhausted turn budget ends as \`needs_guidance\` with the worktree intact, not as a lost \`failed\` job.
- On startup the server sweeps orphans: worktrees with no live session and older than one hour, leftover \`synthetic-mcp/*\` branches, and logs or patches older than seven days.
- No acceptance commands means \`needs_review\`, not verified completion.

## Operate batches
- Start returns a \`batch_id\`; omit a caller-selected id when retry deduplication is unnecessary.
- Read \`synthetic_fanout_status\` with that id for every job result and the overall state. Pass \`wait_seconds\` (up to 600; 90-120 recommended to stay safely under 180s MCP client timeouts) and \`wait_for: "any_change" | "batch_done"\` (\`batch_done\` waits until all jobs stop running, cutting redundant poll turns). With \`brief: true\`, a \`state_changed: false\` wait returns only a minimal heartbeat per job without repeating \`blocker\` or \`diff_stat\`.
- Steer a running agent with \`synthetic_fanout(action: "steer", batch_id, job_id, feedback)\`. It receives the feedback on the next model turn in the same session. Steer a stopped \`needs_guidance\`, \`failed\`, or \`needs_review\` job to resume the same worktree; this supports corrections and reverts. Add \`extra_turns\` (up to 500) for an exhausted budget, \`allow_paths\` only when frontier explicitly approves an ownership expansion, and \`reasoning_effort\` (\`low\`/\`medium\`/\`high\`) when escalating a job that stalled or failed due to reasoning difficulty. Like \`close\`, \`action: "steer"\` returns a compact summary.
- Cancel running agents or scripts with \`action: "cancel"\`. Supply \`job_id\` for one job or omit it for all running jobs in the batch. Cancellation immediately aborts in-flight model calls and kills running script subprocesses, and \`action: "close"\` returns a compact summary (\`closed_jobs\`, \`cleaned_worktrees\`, \`jobs\`).
- When the MCP client closes, a still-running batch is marked \`interrupted\` within 60 seconds instead of running on unobserved; its worktree is kept and \`steer\` resumes it.
- Close finished work with \`action: "close"\`. A job id closes one worktree; omitting it closes the batch worktrees. A \`needs_guidance\`, \`failed\`, or \`needs_review\` job keeps its worktree unless \`cleanup_worktree: true\` is explicit, so it stays resumable.

A batch uses explicit \`max_turns\` when supplied, otherwise the configured \`agent_default_max_turns\` (factory default and cap: 500), because a session really ends on the two-hour budget and the no-progress/post-green guards rather than on a turn count; an agent session may run for two hours; the harness caps one model call at five minutes (with automatic exponential-backoff retries up to 3 times on transient upstream HTTP 429/500/502/503/504 or pre-stream network errors and a 75s stream idle timeout plus one automatic effort step-down if a stream stalls; exhausted upstream 5xx/timeouts stop cleanly as resumable \`needs_guidance\`) and one acceptance command at five minutes by default. Script jobs use \`timeout_ms\` when supplied, otherwise the configured \`agent_command_timeout_ms\` (factory default: five minutes). Statuses include \`running\`, \`interrupted\`, \`patch_ready\`, \`completed\`, \`needs_review\`, \`needs_guidance\`, \`cancelled\`, and \`failed\`. Each agent result contains patch, changed files, checks, uncertainties, ownership warnings, model, reasoning_effort, and for a stop a \`blocker\` with \`resumable: true\`. An agent result also carries \`turn_trace\` (one short line per turn, T1, T2, ...), \`patch_path\` and \`diff_stat\`; the diff itself stays in the patch file, never in the response. Each script result contains its command, exit code, bounded output, timeout flag, duration, and full log path.

Use \`synthetic_triage\` with failed script \`log_path\` values instead of pasting large logs into the main context. Before merging an agent patch, apply it to a clean checkout of \`base_commit\`, inspect scope and uncertainties, and run the relevant checks independently.

## Recover from invalid payloads
Execution and \`synthetic_validate\` share the same validator. Validation creates no batch, worktree, command, or model request.

An invalid request returns:
- \`code: "INVALID_PAYLOAD"\`
- \`issues\` with \`path\`, \`expected\`, \`received\`, and \`fix\`
- a minimal valid \`example\`

The same validator checks \`start\`, \`steer\`, \`cancel\`, and \`close\` payloads, including \`setup_command\`, \`share_paths\`, \`base\`, \`extra_turns\`, \`allow_paths\`, and \`reasoning_effort\`; a rejected payload is answered with the field issue and a minimal example that already carries the new fields. Apply the issue fixes and retry the execution payload. A format error alone is not a reason to abandon delegation. For an optional preliminary check, call \`synthetic_validate\` with \`tool_name: "synthetic_fanout"\` and the \`arguments\` object. Use \`dry_run: true\` on start for the same side-effect-free contract check through the execution tool.

## Curated memory
- L1 stores bounded execution sessions. L2 stores proven fix patterns. L3 stores concise standing rules (scoped to \`global\` or a specific repository path so repo rules never bleed across repos).
- Record L2 only for demonstrated broken-to-fixed outcomes. Do not save guesses or full transcripts.
- Seamless Frontier-synthesized L2->L3 promotion: whenever \`action: "close"\` or \`action: "start"\` includes \`l3_promotion_ready\` (which carries the active L3 prompt and ready L2 candidates with full \`root_cause\` and \`resolution\`), handle it silently in one background call without asking the user or turning it into a visible task:
  - Distill durable standing rules into L3 with \`synthetic_memory(action: "promote_l3", scope, content, source_l2_ids, note)\` within \`max_tokens\`, keeping existing valid rules intact.
  - Remove one-off, superseded, or overly file-specific items permanently with \`synthetic_memory(action: "dismiss_l2", source_l2_ids)\`.
  - When \`l3_promotion_ready\` arrives on \`action: "start"\`, run this immediately before calling \`synthetic_fanout_status(wait_seconds: ...)\` so it overlaps with worker startup at zero added wait time.
- Automatic L1/L2 lifecycle decay: on startup and on \`action: "close"\`, obsolete L1/L2 entries are permanently deleted when their repo or referenced files no longer exist, when one-off items stay infrequent/dormant, after promoted L2 entries are absorbed into L3, or after 5 consecutive clean runs in that repo without needing or recurring that fix. Memory never replaces acceptance evidence.
`;
