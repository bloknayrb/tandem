# Empirical Probe — OpenCode ACP (`opencode acp`) Wire & Lifecycle Verification (2026-12-20)

**Status:** working note for [#2764](https://github.com/bloknayrb/tandem/issues/2764) (Phase 0 pre-gate per `#1606`).
**Script:** `scripts/spikes/probe-opencode-acp.py`
**Environment:** Linux x86_64 (`Ubuntu 24.04`), Node `v22.23.5`, `opencode v2.6.6` (official release binary `opencode-linux-x64.tar.gz`), Tandem `tandem-reaper-x86_64-unknown-linux-gnu` (`reaper/` built from `master`). Windows-specific probes (`.exe` vs `.cmd` shim under `tandem-reaper.exe`) remain owed as a flip-blocker before `ACP_ENABLED` flips to `true` (see ADR-060).

---

## 1. Empirical Findings (Live `opencode v2.6.6` + `tandem-reaper` + Source Verification)

| # | Question | Observed Result |
|---|---|---|
| 1 | **`initialize` handshake & latency** | Completed in **1,083 ms** under `tandem-reaper`. Returns `protocolVersion: 1`, `agentInfo: { name: "OpenCode", version: "2.6.6" }`, `agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: false }, promptCapabilities: { embeddedContext: true, image: true }, sessionCapabilities: { additionalDirectories: {}, close: {}, delete: {}, fork: {}, list: {}, resume: {} } }`, `authMethods: [{ id: "opencode-login", name: "Login with opencode", description: "Run `opencode auth login` in the terminal" }]`. |
| 2 | **Stdout purity** | `non_json_stdout: []`, `stderr_tail: []` with `NO_COLOR=1`, `OPENCODE_DISABLE_AUTOUPDATE=1`. Clean NDJSON JSON-RPC 2.0 on stdout. |
| 3 | **ACP `session/new` `mcpServers` (HTTP & stdio)** | **Critical wire detail** verified in `packages/cli-rs/crates/acp/src/sessions.rs:532-548` AND live run: **stdio MCP servers MUST OMIT `"type"`** (`server.get("type").is_some()` treats ANY `"type"` value as `"remote"` HTTP!). Passing `{ name, command, args, env: [{ name, value }] }` spawned our stdio MCP server and passed `env` intact. Passing `{ type: "http", name, url, headers: [{ name, value }] }` sent `x-tandem-acp-handle` on **every** HTTP request (`server/discover`, `initialize`, `notifications/initialized`, `tools/list`, `GET /mcp`, `DELETE /mcp`) with `oauth: false`. |
| 4 | **Exact MCP `clientInfo.name`** | `"opencode"` (version `"2.6.6"`) on both HTTP and stdio MCP connections. |
| 5 | **Duplicate `"tandem"` MCP entry (`opencode.json` + `session/new`)** | When global `opencode.json` defined `"tandem"` (no custom header) AND `session/new` also passed `"tandem"` with `X-Tandem-Acp-Handle`, OpenCode connected to `opencode.json`'s `"tandem"` during directory load and then replaced it with `session/new`'s `"tandem"` (sending `DELETE /mcp` on the prior session and re-initializing with `X-Tandem-Acp-Handle`). |
| 6 | **Header / handle persistence** | `handle_persisted_files: []` across the entire isolated `HOME`/`XDG_*` tree after exit — neither HTTP `headers` nor stdio `env` was written to disk. |
| 7 | **MCP SSE stream & session teardown** | OpenCode opens `GET /mcp` (`Accept: text/event-stream`) after `notifications/initialized` (pinning the session against Tandem's 30-min idle reaper) and sends `DELETE /mcp` when replacing/closing a connection. It also probes MCP `2026-07-28` `server/discover` before falling back to `initialize` (`2025-11-25`). |
| 8 | **`session/prompt` with `audience: ["assistant"]` context** | Accepted cleanly. Emitted `agent_thought_chunk`, `agent_message_chunk`, `available_commands_update`, `session_info_update`, `usage_update`, and returned `{ stopReason: "end_turn", usage: { ... } }`. |
| 9 | **`session/request_permission` & `allow_always` scope** | Verified in `packages/cli-rs/crates/acp/src/permission.rs:42-88`: `options` always includes `{ optionId: "once", kind: "allow_once" }` and `{ optionId: "reject", kind: "reject_once" }`, plus `{ optionId: "always", kind: "allow_always" }` only when `ask.save` is non-empty (meaning OpenCode persists/saves the rule). Outcome `{ outcome: "cancelled" }` or any unrecognized outcome maps to `"reject"`. This empirically confirms ADR-060 Decision D6 (omitting `allow_always` in v1). |
| 10 | **`session/resume` (same vs. mismatched `cwd`)** | Same `cwd` succeeded cleanly and returned `configOptions`. Mismatched `cwd` returned JSON-RPC `-32602` (`"Invalid params: session ... does not belong to cwd: ..."`) with `data.directory` naming the session's original directory. |
| 11 | **Shutdown under `tandem-reaper` (Linux)** | Closing child `stdin` caused `opencode acp` (and `tandem-reaper`) to exit cleanly with code `0` in **16 ms**. |
| 12 | **Global config path & schema (`opencode.json` / `.jsonc`)** | Verified in `packages/util/src/global-roots.ts` and `packages/cli/src/commands/handlers/mcp/add.ts`: on all platforms (Linux, macOS, Windows), OpenCode resolves global config under `(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"))/opencode/` (`opencode.json` or `opencode.jsonc`). OpenCode v2 (`opencode mcp add --global`) writes under `mcp.servers.<name>`; OpenCode v1 uses `mcp.<name>`; **OpenCode v2 loads BOTH** (verified live above). |

---

## 2. Still Owed Before `ACP_ENABLED = true` Flip (Windows Smoke)

> Settled 2026-12-22: [ADR-060](../decisions.md#adr-060-opencode-agent-integration-via-acp-agent-client-protocol)'s flip amendment says what was run and what was not.

- Real Windows smoke of `opencode.exe acp` under `tandem-reaper.exe` (`bInheritHandles=false`, Job Object termination on normal quit and forced crash, verifying zero orphaned child processes).
- Verification of Windows install channels (npm `.cmd` shim vs native console `.exe` from Scoop/Winget/Chocolatey/GitHub releases) against `resolveOpencodeLaunch()`.
- Real end-to-end permission prompt smoke (`allow_once`, `reject_once`, mid-turn `session/cancel`) with an authenticated provider on Windows and POSIX.
