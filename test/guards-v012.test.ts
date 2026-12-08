import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyUniqueEdit, checkDelimiterBalance } from "../src/core/agent-edit.ts";
import {
  coarseVerifySignature,
  normalizeVerifyErrorSignature,
  stopSymptom,
} from "../src/core/agent-guards.ts";
import {
  classifyDiagnosticPaths,
  extractCommandSubdirs,
  extractExistingDiagnosticPaths,
} from "../src/core/diagnostics.ts";
import { chunkDiffForReview } from "../src/core/review.ts";
import { HeadTailBuffer } from "../src/core/scripts.ts";

describe("v0.12.0 harness upgrades", () => {
  it("HeadTailBuffer preserves small output and keeps head+tail when truncated", () => {
    const small = new HeadTailBuffer(200);
    small.push("hello world");
    expect(small.render()).toBe("hello world");

    const large = new HeadTailBuffer(100);
    large.push("HEAD_START:" + "a".repeat(80));
    large.push("b".repeat(80) + ":TAIL_END");
    const rendered = large.render();
    expect(rendered).toContain("HEAD_START:");
    expect(rendered).toContain(":TAIL_END");
    expect(rendered).toContain("chars omitted; showing head+tail");
  });

  it("extracts existing diagnostic paths across cd subdirs and classifies owned_paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "syn-diag-"));
    try {
      mkdirSync(join(dir, "app/src-tauri/src"), { recursive: true });
      writeFileSync(join(dir, "app/src-tauri/src/lib.rs"), "fn main() {}\n");
      writeFileSync(join(dir, "app/src-tauri/src/other.rs"), "fn other() {}\n");
      expect(extractCommandSubdirs("cd app/src-tauri && cargo check")).toEqual(["app/src-tauri"]);
      const paths = extractExistingDiagnosticPaths(
        "error[E0599]: no method\n  --> src/lib.rs:42:5\n  --> src/other.rs:10:1",
        dir,
        "cd app/src-tauri && cargo check",
      );
      expect(paths).toEqual(["app/src-tauri/src/lib.rs", "app/src-tauri/src/other.rs"]);
      const classified = classifyDiagnosticPaths(paths, ["app/src-tauri/src/lib.rs"]);
      expect(classified.inScope).toEqual(["app/src-tauri/src/lib.rs"]);
      expect(classified.outOfScope).toEqual(["app/src-tauri/src/other.rs"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applyUniqueEdit rejects ambiguous targets, preserves $&, and returns a numbered snippet", () => {
    expect(() => applyUniqueEdit("dup\ndup\n", "dup", "x", "a.ts")).toThrow(/matched 2 places/);
    const res = applyUniqueEdit("l1\nl2\ntarget\nl4\nl5", "target", "$&replaced", "a.ts");
    expect(res.nextContent).toContain("$&replaced");
    expect(res.editedStartLine).toBe(3);
    expect(res.snippet).toContain("3: $&replaced");
  });

  it("checkDelimiterBalance ignores Rust lifetimes and flags real brace/paren imbalances", () => {
    const rustOk = "fn foo<'a>(x: &'a str) -> &'static str { x }";
    expect(checkDelimiterBalance("a.rs", rustOk, `${rustOk}\n// comment {`)).toBeNull();
    const broken = checkDelimiterBalance("a.rs", "fn a() {\n  ok();\n}", "fn a() {\n  ok();\n");
    expect(broken).toContain("Syntax balance warning");
    expect(broken).toContain("{}: +1");
  });

  it("normalizeVerifyErrorSignature strips line numbers and error counts", () => {
    const a = normalizeVerifyErrorSignature(
      "run_script:check",
      "error[E0308] at src/main.rs:42:5\nerror: could not compile `app` due to 2 previous errors",
    );
    const b = normalizeVerifyErrorSignature(
      "run_script:check",
      "error[E0308] at src/main.rs:99:12\nerror: could not compile `app` due to 7 previous errors",
    );
    expect(a).toBe(b);
    expect(coarseVerifySignature("run_script:check", 101, ["src/a.rs", "src/b.rs"])).toBe(
      "run_script:check:exit=101:src/a.rs,src/b.rs",
    );
  });

  it("stopSymptom triggers on out-of-scope diagnostics, post-green regression, and coarse streaks", () => {
    const base = {
      sameErrorStreak: 0,
      sameErrorSignature: "",
      failureStreak: 0,
      exploreStreak: 0,
      lastFailure: "err",
      wroteFiles: true,
    };
    expect(
      stopSymptom({ ...base, outOfScopeDiagStreak: 2, outOfScopePaths: ["src/other.rs"] }),
    ).toContain('allow_paths: ["src/other.rs"]');
    expect(
      stopSymptom({ ...base, postGreenFailedChecks: 3, greenCheckpointRef: "abc123" }),
    ).toContain("Post-green regression");
    expect(
      stopSymptom({ ...base, coarseVerifyStreak: 5, coarseVerifySignature: "run_script:test:exit=101:src/a.rs" }),
    ).toContain("same file(s)");
    expect(stopSymptom({ ...base, failedCheckStreak: 8 })).toContain("8 consecutive failing checks");
  });

  it("chunkDiffForReview deprioritizes large low-priority files", () => {
    const diff = [
      "diff --git a/big.svg b/big.svg\nnew file\n--- /dev/null\n+++ b/big.svg\n@@ -0,0 +1,1 @@\n+" + "x".repeat(20_000),
      "diff --git a/src/real.ts b/src/real.ts\n--- a/src/real.ts\n+++ b/src/real.ts\n@@ -1,1 +1,1 @@\n-a\n+b",
    ].join("\n");
    const { chunks } = chunkDiffForReview(diff, 2_000, 2);
    expect(chunks[0]).toContain("src/real.ts");
  });
});
