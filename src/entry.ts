// Unified entrypoint for synthetic-mcp v1.19.0.
// Dispatches to the reconstructed backend or MCP CLI bundle so a single
// compiled executable stays under surface-sdk's 256 MiB credential_guard limit.
const backendFlag = process.argv.indexOf("--backend");
if (backendFlag !== -1) {
  process.argv.splice(backendFlag, 1);
  await import("./recovered/backend.bundle.js");
} else {
  await import("./recovered/mcp.bundle.js");
}
