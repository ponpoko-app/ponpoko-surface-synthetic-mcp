import { describe, expect, it } from "bun:test";
import { extendOwnedPaths, matchesOwnedPath, outsideOwnedPaths } from "../src/core/ownership.ts";
import { validateFanoutPayload } from "../src/core/fanout-contract.ts";

describe("ownership path laws", () => {
  it("keeps literal directory ownership and makes glob crossing explicit", () => {
    expect(matchesOwnedPath("src/a.ts", "src")).toBe(true);
    expect(matchesOwnedPath("src/nested/a.ts", "src")).toBe(true);
    expect(matchesOwnedPath("src/a.tsx", "src/*.tsx")).toBe(true);
    expect(matchesOwnedPath("src/nested/a.tsx", "src/*.tsx")).toBe(false);
    expect(matchesOwnedPath("src/nested/a.tsx", "src/**")).toBe(true);
    expect(matchesOwnedPath("src/nested/a.tsx", "**/*.tsx")).toBe(true);
    expect(matchesOwnedPath("src/ab.tsx", "src/?.tsx")).toBe(false);
    expect(matchesOwnedPath("src/a.tsx", "src/?.tsx")).toBe(true);
    expect(matchesOwnedPath("outside/a.tsx", "src/**")).toBe(false);
  });

  it("filters every path outside the declared set and only expands on explicit additions", () => {
    expect(outsideOwnedPaths(["src/a.tsx", "src/nested/b.tsx", "other/c.ts"], ["src/*.tsx"])).toEqual(["src/nested/b.tsx", "other/c.ts"]);
    expect(outsideOwnedPaths(["anything.ts"], undefined)).toEqual([]);
    expect(extendOwnedPaths(["src/*.tsx"], ["src/steps.tsx"])).toEqual(["src/*.tsx", "src/steps.tsx"]);
    expect(extendOwnedPaths(undefined, undefined)).toBeUndefined();
    expect(extendOwnedPaths(undefined, ["src/a.ts"])).toBeUndefined();
    expect(validateFanoutPayload({ action: "steer", batch_id: "batch-1", job_id: "fix", feedback: "Allow the helper", allow_paths: ["src/*.tsx"] })).toMatchObject({ valid: true, action: "steer" });
  });
});
