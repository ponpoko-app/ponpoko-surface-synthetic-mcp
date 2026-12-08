import { describe, expect, it } from "bun:test";
import { ChangedFileDiagnostics, matchChangedFileReference } from "../src/core/diagnostics.ts";

describe("changed-file diagnostics", () => {
  it("retains sub-package output with context even after unrelated noise", () => {
    const capture = new ChangedFileDiagnostics(["app/src/shell/useSurfaceBackend.ts"]);
    capture.push("warning react(refs): Cannot update ref value during render\n");
    capture.push("  ╭─[src/shell/useSurfaceBackend.ts:34:10]\n");
    capture.push("34 |     ref.current = value\n35 |     return ref.current\n");
    for (let index = 0; index < 20; index += 1) capture.push(`unrelated noise ${index}\n`);
    capture.end();
    const output = capture.output();
    expect(output).toContain("warning react(refs)");
    expect(output).toContain("src/shell/useSurfaceBackend.ts:34:10");
    expect(output).toContain("return ref.current");
    expect(output).not.toContain("unrelated noise 19");
  });

  it("does not attribute an ambiguous suffix to a changed file", () => {
    const paths = ["app/src/index.ts", "web/src/index.ts"];
    expect(matchChangedFileReference("src/index.ts:4:2", paths)).toBeNull();
    expect(matchChangedFileReference("app/src/index.ts:4:2", paths)).toBe("app/src/index.ts");
    const capture = new ChangedFileDiagnostics(paths);
    capture.push("warning\nsrc/index.ts:4:2\nambiguous detail\n");
    capture.end();
    expect(capture.output()).toBe("");
  });

  it("keeps every bounded capture within its byte budget plus its marker", () => {
    const capture = new ChangedFileDiagnostics(["src/a.ts"], 180);
    for (let index = 0; index < 30; index += 1) {
      capture.push(`warning ${index}\nsrc/a.ts:${index}:1\n${"x".repeat(40)}\n`);
    }
    capture.end();
    expect(capture.output().length).toBeLessThanOrEqual(220);
    expect(capture.output()).toContain("related diagnostics truncated");
  });
});
