# Configuration

[Home](README.md) › [Using Tandem](maps/using-tandem.md)

Tandem is configured via environment variables. Defaults work for local single-user use; you only need to override these for non-default ports or alternate [app-data](glossary.md#app-data-directory) locations.

A copy-paste template lives at [.env.example](../.env.example) in the repo root.

## Environment variables

### Ports and transport

| Variable | Default | Description |
|---|---|---|
| `TANDEM_PORT` | `3478` | Hocuspocus WebSocket port (editor ↔ server). |
| `TANDEM_MCP_PORT` | `3479` | MCP HTTP + REST API port (AI client ↔ server). The stdio bridge also reads it, from your AI client's environment: it sends the auth token only to the default port or this one. See [troubleshooting](troubleshooting.md#mcp-shows-connected-but-tandem-tools-fail). |
| `TANDEM_URL` | `http://127.0.0.1:3479` | URL the channel shim and other clients use to reach the MCP HTTP endpoint. Must match `TANDEM_MCP_PORT` if you override it. |
| `TANDEM_TRANSPORT` | `http` | Transport mode. Leave it unset. `http` is the default and what every supported setup uses; any other value (such as `stdio`) runs a legacy mode where the server speaks MCP over stdin/stdout, and nothing in Tandem sets it for you. The plugin's `tandem mcp-stdio` entry is not this mode: it is a separate bridge that talks to the normal HTTP server. |
| `TANDEM_REQUEST_TIMEOUT_MS` | `30000` | Per-request timeout (ms) for the stdio bridge. Increase if your environment has slow loopback. Must be a positive integer no greater than `MAX_TIMEOUT_MS` (2³¹−1, in `src/cli/mcp-stdio.ts`); an out-of-range value is ignored with a stderr warning and the 30000 default is used. |

### Startup behavior

| Variable | Default | Description |
|---|---|---|
| `TANDEM_NO_SAMPLE` | unset | Set to `1` to skip auto-opening `sample/welcome.md` on first run. The desktop app sets it for a start after which it opens files that were waiting. |
| `TANDEM_CLAUDE_CMD` | `claude` | The Claude Code executable the auto-launcher spawns. A bare name is resolved against `PATH` (absolute entries only; on Windows only `<name>.exe`); a full path also works (it is quoted, so spaces are fine). A **relative** path is refused, because it would resolve against Tandem's Claude's working folder. Unset, the launcher also looks in the native installer's `~/.local/bin` after `PATH` (#2199). Set it if Claude Code is installed under a non-standard name, or on Windows to point past an npm wrapper the launcher can't start — see [troubleshooting](troubleshooting.md#tandem-cant-start-claude-on-windows-but-claude-works-in-a-terminal). |
| `TANDEM_OPENCODE_CMD` | `opencode` | The OpenCode executable the desktop app starts when [OpenCode is the assistant Tandem runs](user-guide.md#using-opencode-instead). A bare name is looked up on `PATH`; a full path also works. It doesn't affect setup or `tandem doctor`, or an OpenCode you open yourself. |
| `TANDEM_DISABLE_LAUNCHER` | unset | Set to `1` to disable the auto-launcher, which otherwise spawns and supervises Claude Code as a managed child process (HTTP mode only, when a `claude-code` integration is configured). Useful for running the server in isolation. |
| `TANDEM_DISABLE_FIRST_RUN_WIZARD` | unset | Set to `1` to suppress the integration setup wizard's first-run auto-open. Useful for scripted/CI setups where the wizard would otherwise appear on a fresh profile. It also suppresses the one-time v1.0 setup walkthrough, and it wins over `TANDEM_FORCE_V1_WALKTHROUGH`. |
| `TANDEM_OPEN_FILE` | unset | Absolute path to a file the server should open on startup. Set by the Tauri runtime when Tandem is launched via an OS file association; not intended for manual use. |
| `TANDEM_TAURI_SIDECAR` | unset | Set to `1` by the Tauri runtime when the server is running as a sidecar process. Suppresses noisy stderr logs in production builds. Not intended for manual use. |
| `TANDEM_CHANNEL_DIST` | unset | Absolute path to the bundled channel-shim entry point, injected by the Tauri runtime so `tandem setup --apply --with-channel-shim` registers the shipped shim rather than a source checkout. Not intended for manual use. |
| `TANDEM_STDIO_BRIDGE_DIST` | unset | Absolute path to the bundled stdio-bridge entry point, injected by the Tauri runtime so `tandem setup --apply` registers the shipped bridge rather than falling back to a bare `npx`. Exact sibling of `TANDEM_CHANNEL_DIST`. Not intended for manual use. |
| `TANDEM_REAPER_PATH` | unset | Absolute path to the `tandem-reaper` sidecar, injected by the Tauri runtime; the supervisor falls back to its own resolution when unset or when the path does not exist. Not intended for manual use. |
| `TANDEM_DEFER_LAUNCHER` | unset | Set to `1` by the Tauri runtime on a start-at-login launch, so the auto-launcher holds off until you open the window. **Not the same as `TANDEM_DISABLE_LAUNCHER`:** this one is temporary and self-releasing, and it is ignored unless `TANDEM_TAURI_SIDECAR=1` (otherwise an exported var would permanently disable the launcher on the npm install, which has no way to release it). `TANDEM_DISABLE_LAUNCHER=1` outranks it. Not intended for manual use. |
| `TANDEM_DISABLE_AUTOSTART` | unset | Set to `1` to make a start-at-login launch behave like an ordinary one — the window shows and the AI launcher is not deferred. Debugging escape hatch; does not remove the OS registration (turn the setting off in Settings → General for that). Desktop app only. |

### Binding and authentication

| Variable | Default | Description |
|---|---|---|
| `TANDEM_BIND_HOST` | `127.0.0.1` | **Not supported in this version** beyond `127.0.0.1`, `localhost` or `::1`. Any other value stops the server at start (in stdio mode it is ignored with a note instead); see [LAN exposure](#lan-exposure). |
| `TANDEM_AUTH_TOKEN` | auto-generated | Override the auth token. Tandem auto-generates a 32-byte base64url token on first run. The npm install stores it in an `auth-token` file in the npm app-data folder (see [the note below](#app-data-directories)); the desktop app keeps it in your OS keychain (falling back to that same `auth-token` file, see below) and passes it to its server through this variable. Manual use is rare. |
| `TANDEM_ALLOW_UNAUTHENTICATED_LAN` | unset | **Has no effect in this version** — it only ever applied to a non-loopback bind. |
| `TANDEM_LAN_IP` | unset | **Has no effect in this version** — it only ever applied to a non-loopback bind. If set, it must still be a valid IP address, or the server will not start. |
| `TANDEM_MODELS_DEV_ORIGIN` | unset | **For development and tests only.** The saved model settings can be changed only from Tandem's own window (the desktop app, or the page Tandem serves at `http://127.0.0.1:3479`). This names exactly one more page that may change them, as an origin: either `http://127.0.0.1:<port>` with an explicit port other than 80 — for example `http://127.0.0.1:5173` for the Vite dev client — or one of the desktop window's three origins (`http://tauri.localhost`, `https://tauri.localhost`, `tauri://localhost`), for a debug desktop window attached to a development server. Anything else (a list, a wildcard, `localhost`, another computer) is refused with a line in the log, and the server starts without it. Any page served on that port can then change those settings, and Tandem announces each change made that way. The same page can also read this device's licence (the licensee's email and licence id) in Settings → License and activate or remove it, because the licence routes trust the same own-window test (#2707). `npm run dev:standalone` sets it for the server it starts. **It works only with a server run from source** (`npm run dev:server`, `npm run dev:standalone`) and in the E2E harness (a release build started with the harness's own `--tandem-e2e-harness` argument, which nothing Tandem ships passes): any other release build (the desktop app, an npm install, or `node dist/server/index.js`) ignores it and logs one line saying so, even when it inherits the variable from a terminal that exported it or a login session that sets it. Do not set it for everyday use. See [security.md](security.md#open-findings) (#2410). |

**Two variables you don't set, but that outrank the ones you do.** When Claude Code's plugin host runs one of Tandem's stdio subcommands (`tandem mcp-stdio`, `tandem channel`) it injects `CLAUDE_PLUGIN_OPTION_SERVER_URL` and `CLAUDE_PLUGIN_OPTION_AUTH_TOKEN` from the plugin's user config. Those take **precedence over** `TANDEM_URL` and `TANDEM_AUTH_TOKEN` respectively; a blank value counts as absent, so an empty plugin option falls through rather than masking your setting. This precedence applies only to those subcommands and to `tandem rotate-token` — the server itself reads `TANDEM_URL` / `TANDEM_AUTH_TOKEN` directly. That precedence is also why `tandem rotate-token` refuses to run when either auth variable is set: whatever injected the token would put the old value back on the next launch. The [plugin wake](glossary.md#plugin-wake) reads none of these variables: it uses only `http://127.0.0.1:3479`.

### App-data and storage

| Variable | Default | Description |
|---|---|---|
| `TANDEM_APP_DATA_DIR` | platform default (see below) | Override the app-data root that holds sessions, durable annotations, `license.json` and `trial.json`. It does not move the auth token, which stays where the note under [App-data directories](#app-data-directories) says. Pointing it somewhere new presents a fresh trial and an apparently-unlicensed device — the license is still on disk under the old root. |
| `TANDEM_DATA_DIR` | repo-relative | Override the project-relative data dir used to locate `sample/welcome.md`: the first-run auto-open opens `<TANDEM_DATA_DIR>/sample/welcome.md`, and Settings' Replay tutorial restores (or recreates) and opens it (one resolver, `src/server/sample-path.ts`). The desktop app sets it to its app-data dir. Distinct from `TANDEM_APP_DATA_DIR`; most users don't need this. |
| `TANDEM_ANNOTATION_STORE` | unset | Set to `off` to disable durable annotation persistence (annotations then live only in session files). |

### Crash reporting and licensing

| Variable | Default | Description |
|---|---|---|
| `TANDEM_SENTRY_DSN` | unset | The **only** switch that turns crash reporting on. Set it to a [Sentry](https://sentry.io) or self-hosted [GlitchTip](https://glitchtip.com) DSN you control and Tandem reports crashes to *your* endpoint. The report text is scrubbed of home-directory paths, secrets, and document payloads; a desktop native-crash report also carries a minidump, scrubbed only in part: its environment, command line and open-file paths are removed, but raw thread stack memory and full module paths (which can name your user account) are not. Unset (the default), no crash-reporting code path is initialized at all. See [security.md](security.md#telemetry-none-by-default-crash-reporting-strictly-opt-in). |
| `TANDEM_LICENSE_GATE` | unset | Set to `1` to force the licensing gate on in `tsx`/`vitest` runs, where the `__LICENSE_GATE_ENABLED__` build define is absent. Development and testing only — in shipped builds the gate is fixed at build time by `LICENSE_GATE_ENABLED` in `tsup.config.ts`, which has been on since v1.0. |

### Development and tests only

None of these is for everyday use. Each row says whether a release build reads it.

| Variable | Default | Description |
|---|---|---|
| `TANDEM_OWNERSHIP` | unset | Only in `tsx`/`vitest` runs: `1` turns multi-session document ownership on and any other value turns it off; unset, it follows the release literal, which is on since the flip (ADR-054). A release build ignores it. |
| `TANDEM_ACP` | unset | Only in `tsx`/`vitest` runs: `1` lets Tandem run an assistant other than Claude Code, and any other value turns that off; unset, it follows the release literal, which is on (ADR-060). A release build ignores it. |
| `TANDEM_CODEX_AGENT` | unset | The same, for running Codex. It has no effect while `TANDEM_ACP` is off. |
| `TANDEM_CLIENT_CONFIG_HOME` | a scratch folder | A stand-in home folder for the Claude Code and Claude Desktop configs a server run from source reads and writes, so development never touches your real `~/.claude.json`. Ignored by a release build, which always uses your real home. Replaces the `client-config-home/` folder in [app data](data-locations.md#app-data-directory). |
| `TANDEM_FORCE_V1_WALKTHROUGH` | unset | Set to `1` to show the one-time v1.0 setup walkthrough on a build that isn't a 1.0 or later release, such as a release candidate, so it can be smoke-tested. A packaged build honours it. It can only switch the walkthrough on; `TANDEM_DISABLE_FIRST_RUN_WIZARD=1` wins. |
| `TANDEM_LICENSE_RETRY_MS` | `30000` | How often the stdio bridge retries while Tandem refuses its AI for want of a licence. A test seam, but a release build reads it too; floored at 1 second. |

## LAN exposure

Tandem listens on this computer only. [Listening on a LAN address](glossary.md#lan-bind) is not in this version ([ADR-056](decisions.md#adr-056-the-non-loopback-bind-ships-dark)): starting the server with any other `TANDEM_BIND_HOST` exits with a message saying so (stdio mode, which does not listen on it, ignores it with a note). The desktop app always listens on `127.0.0.1`.

Don't port-forward around this (an `ssh -L` tunnel and the like). A forwarded connection arrives from `127.0.0.1`, so it can look to Tandem like a program on your own computer: no token needed, and write access. That is more than LAN mode allowed.

The [auth token](glossary.md#auth-token) still exists. Tandem creates one on first run: the npm install keeps it in an `auth-token` file in its default app-data folder, and the desktop app keeps it in your OS keychain. Claude's MCP configs carry it. `tandem rotate-token` replaces the npm install's token file. It does not change a token the desktop app holds in the keychain, but a desktop app with no keychain entry reads that same file and so picks up the new token on its next launch (see [data-locations.md](data-locations.md)).

### Rotating the token

```bash
tandem rotate-token
```

Generates a new 32-byte token for the npm install's `auth-token` file (never the desktop app's keychain token), posts it to `/api/rotate-token`, and updates Claude's MCP configs, and OpenCode's if you connected it. (Codex's entry holds no token.) The old token remains valid for a **60-second grace window** so connected clients can pick up the new value without a disconnect. Tokens are stored with mode `0o600`, written atomically (temp file + rename), and compared in constant time against a SHA-256 hash on each request.

The CLI rolls the token file back if the server refuses the rotation, rather than leaving you on a credential the server will never accept.

See [security.md](security.md) for the full security model.

## App-data directories

Tandem stores sessions and durable annotations under a per-user app-data root. **The desktop app and the npm install use separate roots**, each with its own sessions, annotations and licence files. The location depends on how you installed Tandem and on the OS:

| OS | npm install | Desktop app |
|---|---|---|
| Windows | `%LOCALAPPDATA%\tandem\Data\` (e.g. `C:\Users\you\AppData\Local\tandem\Data\`) | `%APPDATA%\com.tandem.editor\` |
| macOS | `~/Library/Application Support/tandem/` | `~/Library/Application Support/com.tandem.editor/` |
| Linux | `$XDG_DATA_HOME/tandem/` (defaults to `~/.local/share/tandem/`) | `$XDG_DATA_HOME/com.tandem.editor/` (defaults to `~/.local/share/com.tandem.editor/`) |

The first desktop launch copies an existing npm folder across once and leaves the original in place. [data-locations.md](data-locations.md#app-data-directory) is the full list of what Tandem keeps and where, including how to remove it.

The main entries ([data-locations.md](data-locations.md#app-data-directory) lists every file):

| Path | Purpose |
|---|---|
| `sessions/` | One file per opened document, named by a 64-character hash of the file path (URL-encoded path only for `upload://` scratchpads). Holds the Y.Doc snapshot and ephemeral state; for a scratchpad it is the only copy on disk, deleted when its tab is closed. |
| `sessions/__tandem_ctrl__.json` | Cross-document state — chat history, Solo/Tandem mode, multi-doc UI state. |
| `annotations/` | Durable annotation store. One `.json` file per document. Corrupt files are renamed to `<name>.json.corrupt.<timestamp>` and quarantined instead of deleted. |
| `auth-token` | npm install only: the auto-generated auth token, mode `0o600`. It always lives in the npm folder above, even when `TANDEM_APP_DATA_DIR` points elsewhere. The desktop app keeps its token in the OS keychain instead, but falls back to this file both ways: it reads it when the keychain has no entry (adopting a token an npm install already created) and writes it when the keychain can't store it. While neither gives it a token it can trust, it uses the one in `auth-token.stand-in` beside this file. |
| `annotations/store.lock` | PID file for the annotation writer, used for cross-process safety. Lives inside `annotations/`, not at the app-data root. |
| `last-seen-version` | Tracks the last Tandem version to launch — drives the CHANGELOG auto-open on upgrade. |
| `autostart-seen` | Linux only, and only when start-at-login is on. Marks that at least one login launch has happened, so the first one always shows a window even if the tray icon turns out to be invisible. |

To override the root entirely:

```bash
export TANDEM_APP_DATA_DIR=/path/to/your/data
tandem
```

To clear state, quit Tandem first, then delete the relevant subdirectory. See [troubleshooting.md](troubleshooting.md#reset-session-state) for the procedure.

## Start at login (desktop app)

Settings → General → **Start Tandem at login**. Off by default; desktop app only. The npm CLI's `tandem start` is a foreground process with no OS registration to manage.

A login launch starts **hidden in the tray** and does **not** launch your AI assistant. Claude Code is spawned the first time you open the window — [ADR-038](decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration) §2 grounds auto-launch in the user invoking Tandem, and the OS starting it at login isn't that.

**Autostart means the document server is always listening.** With it on, Tandem restores your open documents into memory at every login, serves them over Hocuspocus on `:3478`, and binds the MCP/API server on `:3479` — for as long as you're signed in, whether or not you have opened the window. Tandem trusts loopback callers: they are exempt from bearer auth, and `GET /api/document/raw` and `GET /api/document/compare` (which also reads the file on disk and its backups in Version history) are loopback-only but unauthenticated. That trust now holds around the clock rather than only while you're at the machine. Nothing about the registration itself is privileged — `HKCU\...\Run`, `~/.config/autostart`, and `~/Library/LaunchAgents` are all user-writable.

Where the registration lives:

| OS | Location |
|---|---|
| Windows | `HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\Run`, value `Tandem` (plus a matching `Explorer\StartupApproved\Run` value). Always the per-user key, never the machine-wide `HKLM` one, even when Tandem runs as administrator (#2160) |
| macOS | `~/Library/LaunchAgents/Tandem.plist` |
| Linux | `~/.config/autostart/Tandem.desktop` (always home-relative; `XDG_CONFIG_HOME` is not consulted) |

**These are outside the app-data root** — deleting `TANDEM_APP_DATA_DIR` does not remove them. Turn the setting off in Settings, or delete the entry above by hand. On Windows the uninstaller removes it (but deliberately not during an upgrade).

The toggle reads the OS on every Settings open rather than caching a value, so changes you make in Task Manager → Startup, System Settings → Login Items, or `~/.config/autostart` show up correctly. If your system blocks the write, the toggle stays where it was and reports the failure instead of pretending it worked.

**Developer note:** leave this off on a machine where you run Tandem from source. The danger runs from the desktop app to your dev server, not the other way: the desktop app's server, including one started at login, runs the same check for a running Tandem but proceeds whatever it finds (`decideStartupAction` returns `proceed` for the desktop sidecar), and ends any Tandem on `:3478`/`:3479`, which includes a `npm run dev:server` you left running. (It never ends another program: see [Port already in use](troubleshooting.md#port-already-in-use).) The other direction is safe. `tandem start` and `npm run dev:server` check for a live Tandem first and exit with an error instead of stopping it, and `npm run test:e2e` runs on its own reserved ports (listed in `scripts/test-ports.ts`), never these two. Set `TANDEM_DISABLE_AUTOSTART=1` to neutralize a login launch without removing the registration.

## Related

- [Using Tandem map](maps/using-tandem.md): the rest of the user docs.
- [Data locations](data-locations.md): everything Tandem stores, including outside the app-data folder, and how to remove it.
- [CLI reference](cli.md): the `tandem` commands, including `tandem rotate-token`.
- [Troubleshooting → Port already in use](troubleshooting.md#port-already-in-use): when the default ports are taken.
- [Security → Auth tokens](security.md#auth-tokens): how the token is checked and who must present it.
- [ADR-056](decisions.md#adr-056-the-non-loopback-bind-ships-dark): why Tandem listens on this computer only.
- [Glossary](glossary.md#app-data-directory): the app-data directory, auth token and LAN bind in plain language.
