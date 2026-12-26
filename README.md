# Synthetic MCP

Cross-OS **Synthetic.new** worker MCP server, quota monitor, 1-click client connector, and 3-layer memory dashboard — built as a **Host Native Multi-Page Ponpoko Surface** (`v1.20.0`).

## Pages

### Overview
- Live server health, active model, and reasoning effort controls at a glance.
- Weekly & session quota monitor with threshold highlights and one-click refresh.
- Process management (status, restart) and quick API key configuration dialog.

### Connect
- **1-click MCP client connector** for **Claude Code**, **Codex**, and **Antigravity**.
- Automatic connection status detection, skill installation, and clean disconnect.
- Built-in playground to test worker calls directly inside Ponpoko.

### Memory
- **3-layer persistent memory dashboard** for coding agents:
  - **L3 Prompt:** Versioned system instructions with promotion and activation controls.
  - **L2 Fixes:** Verified bugfixes and reusable patterns with toggle/edit/delete support.
  - **L1 Sessions:** Active working sessions with worktree cleanup and close controls.

### History
- Complete worker call history with duration, status, and token usage metrics.
- Running task monitor with safe terminate actions.
- Summary statistics and one-click history clearing.

## Capabilities
- Local MCP server bridging AI coding assistants to Synthetic.new worker models.
- Cross-OS portable bundle (`bin/synthetic-mcp` + Bun JS runtime, ~350 KB).
- Persistent local storage and API key management kept strictly on your machine.
- Full Ponpoko theme integration (`--pp-*` tokens, light & dark modes).

## Build from Source

```sh
bun install --ignore-scripts
bun run build
```

## License

MIT
