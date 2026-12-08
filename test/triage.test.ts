import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/core/db.ts";
import { toolTriage } from "../src/core/tools.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "synthetic-triage-"));
  dirs.push(dir);
  return dir;
}

it("delegates the diff, source, and log tail in one MCP call and checks the reported evidence", async () => {
  const repo = tempDir();
  const data = tempDir();
  const quote = "TypeError: greeting must be a string";
  const sourceLine = "export const greeting = 42;";
  const runGit = (...args: string[]) => {
    expect(Bun.spawnSync(["git", ...args], { cwd: repo, stderr: "pipe", stdout: "pipe" }).exitCode).toBe(0);
  };
  runGit("init");
  writeFileSync(join(repo, "app.ts"), "export const greeting = 'hello';\n");
  writeFileSync(join(repo, ".env"), "SECRET=old\n");
  runGit("add", ".");
  runGit("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "base");
  writeFileSync(join(repo, "app.ts"), `// Greeting\n${sourceLine}\n`);
  writeFileSync(join(repo, ".env"), "SECRET=never-send-this\n");
  writeFileSync(join(repo, "scratch.txt"), "untracked contents\n");
  const log = join(data, "build.log");
  writeFileSync(log, `early setup\n${"noise\n".repeat(4000)}${quote}\n`);

  let requests = 0;
  let requestBody = "";
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      requests++;
      requestBody = await req.text();
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
        summary: "The build reports a greeting type mismatch.",
        findings: [
          { title: "Check the greeting type", next_step: "Restore the expected string.", source_id: "log-1", quote },
          { title: "Greeting is numeric", next_step: "Inspect app.ts.", source_id: "file-1", quote: sourceLine },
          { title: "Invented finding", next_step: "Ignore this.", source_id: "diff", quote: "This string is absent." },
        ],
      }) } }] });
    },
  });
  try {
    const frames = [
      { id: 1, method: "initialize" },
      { id: 2, method: "tools/list" },
      { id: 3, method: "tools/call", params: { name: "synthetic_triage", arguments: { repo_path: repo, file_paths: ["app.ts", "missing.ts"], log_paths: [log] } } },
    ].map((frame) => JSON.stringify({ jsonrpc: "2.0", ...frame })).join("\n") + "\n";
    const proc = Bun.spawn([process.execPath, "src/mcp.ts"], {
      stdin: new Blob([frames]), stdout: "pipe", stderr: "inherit",
      env: { ...process.env, PONPOKO_SURFACE_DATA_DIR: data, SYNTHETIC_API_KEY: "test", SYNTHETIC_API_BASE_URL: server.url.href },
    });
    const replies = (await new Response(proc.stdout).text()).trim().split("\n").map((line) => JSON.parse(line));
    expect(await proc.exited).toBe(0);
    expect(replies.find(({ id }) => id === 2).result.tools.map(({ name }: { name: string }) => name)).toContain("synthetic_triage");
    const report = JSON.parse(replies.find(({ id }) => id === 3).result.content[0].text);
    expect(report.status).toBe("partial");
    expect(report.sources.map(({ status }: { status: string }) => status)).toEqual(["included", "included", "skipped", "truncated"]);
    expect(report.findings).toHaveLength(2);
    expect(report.findings[0].evidence).toEqual({ source_id: "log-1", path: log, quote });
    expect(report.findings[1].evidence.line).toBe(2);
    expect(report.issue).toContain("matching evidence quote");
    expect(requests).toBe(1);
    expect(requestBody).toContain("diff --git");
    expect(requestBody).toContain(quote);
    expect(requestBody).not.toContain("early setup");
    expect(requestBody).not.toContain("never-send-this");
    expect(requestBody).not.toContain("untracked contents");
    expect(JSON.stringify(report)).not.toContain("noise");
  } finally {
    server.stop(true);
  }
});

it("reports absent evidence without credentials or a model request", async () => {
  const dir = tempDir();
  const db = openDb(join(dir, "state.sqlite3"));
  try {
    const report = await toolTriage(db, { log_paths: [join(dir, "missing.log")], log_text: "   " }, { PONPOKO_SURFACE_DATA_DIR: dir });
    expect(report.status).toBe("no_evidence");
    expect(report.sources.map(({ status }) => status)).toEqual(["skipped", "empty"]);
    expect(report.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
  } finally {
    db.close();
  }
});

it("finds tracked context from log locations and literal search terms without explicit file paths", async () => {
  const repo = tempDir();
  const data = tempDir();
  const anchor = "return decodeGreeting(payload);";
  const runGit = (...args: string[]) => {
    expect(Bun.spawnSync(["git", ...args], { cwd: repo, stderr: "pipe", stdout: "pipe" }).exitCode).toBe(0);
  };
  runGit("init");
  writeFileSync(join(repo, "entry.ts"), `export function main(payload) {\n  ${anchor}\n}\n`);
  const decoderBody = "return value.trim();";
  writeFileSync(join(repo, "decoder.ts"), `export const decodeGreeting = (value) => {\n  ${decoderBody}\n};\n`);
  writeFileSync(join(repo, ".env"), "decodeGreeting=secret-value\n");
  runGit("add", ".");
  runGit("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "base");
  writeFileSync(join(repo, "untracked.ts"), "const decodeGreeting = untracked;\n");

  let body = "";
  const server = Bun.serve({ port: 0, async fetch(req) {
    body = await req.text();
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
      summary: "The exception originates in the decoder call.",
      findings: [
        { title: "Check decoder input", next_step: "Inspect payload.", source_id: "location-1", quote: anchor },
        { title: "Decoder assumes string input", next_step: "Verify the payload type.", source_id: "search", quote: decoderBody },
      ],
    }) } }] });
  } });
  const db = openDb(join(data, "state.sqlite3"));
  try {
    const report = await toolTriage(db, {
      repo_path: repo, log_text: "TypeError\n  at main (entry.ts:2:10)\n  at setup (untracked.ts:1:1)\n  at .env:1:1",
      search_terms: ["decodeGreeting"],
    }, { PONPOKO_SURFACE_DATA_DIR: data, SYNTHETIC_API_KEY: "test", SYNTHETIC_API_BASE_URL: server.url.href });
    expect(report.status).toBe("complete");
    expect(report.sources.map(({ id, status }) => [id, status])).toEqual([
      ["diff", "empty"], ["search", "included"], ["log-inline", "included"], ["location-1", "included"],
    ]);
    expect(report.findings[0].evidence).toMatchObject({ path: join(repo, "entry.ts"), line: 2, quote: anchor });
    expect(report.findings[1].evidence).toMatchObject({ path: join(repo, "decoder.ts"), line: 2, quote: decoderBody });
    expect(body).toContain("decoder.ts:1:export const decodeGreeting");
    expect(body).toContain("decoder.ts:2:  return value.trim();");
    expect(body).not.toContain("secret-value");
    expect(body).not.toContain("decodeGreeting = untracked");
  } finally {
    db.close();
    server.stop(true);
  }
});

it("combines selected-file and search evidence in one request with the shared output budget", async () => {
  const repo = tempDir();
  const data = tempDir();
  const selectedLine = "export const selected = true;";
  const searchedLine = "export const searchHit = needle;";
  const runGit = (...args: string[]) => {
    expect(Bun.spawnSync(["git", ...args], { cwd: repo, stderr: "pipe", stdout: "pipe" }).exitCode).toBe(0);
  };
  runGit("init");
  writeFileSync(join(repo, "selected.ts"), `${selectedLine}\n`);
  writeFileSync(join(repo, "searched.ts"), `${searchedLine}\n`);
  runGit("add", ".");
  runGit("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "base");

  let requests = 0;
  let requestBody: { model: string; max_tokens: number; messages: Array<{ content: string }> } | undefined;
  const server = Bun.serve({ port: 0, async fetch(req) {
    requests++;
    requestBody = await req.json() as typeof requestBody;
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
      summary: "Both requested evidence sources are available.",
      findings: [
        { title: "Selected file", next_step: "Inspect selected.ts.", source_id: "file-1", quote: selectedLine },
        { title: "Search match", next_step: "Inspect searched.ts.", source_id: "search", quote: searchedLine },
      ],
    }) } }] });
  } });
  const db = openDb(join(data, "state.sqlite3"));
  try {
    const report = await toolTriage(db, {
      repo_path: repo,
      file_paths: ["selected.ts"],
      search_terms: ["needle"],
    }, { PONPOKO_SURFACE_DATA_DIR: data, SYNTHETIC_API_KEY: "test", SYNTHETIC_API_BASE_URL: server.url.href });
    const payload = JSON.parse(requestBody!.messages[1].content) as { sources: Array<{ id: string; content: string }> };
    expect(requests).toBe(1);
    expect(requestBody!.model).toBe("syn:large:text");
    expect(requestBody!.max_tokens).toBe(65536);
    expect(payload.sources.find(({ id }) => id === "file-1")?.content).toContain(selectedLine);
    expect(payload.sources.find(({ id }) => id === "search")?.content).toContain(`searched.ts:1:${searchedLine}`);
    expect(report.findings).toHaveLength(2);
    expect(report.findings[0].evidence).toMatchObject({ path: join(repo, "selected.ts"), line: 1, quote: selectedLine });
    expect(report.findings[1].evidence).toMatchObject({ path: join(repo, "searched.ts"), line: 1, quote: searchedLine });
  } finally {
    db.close();
    server.stop(true);
  }
});
