# CLI Reference

[Home](README.md) › [Using Tandem](maps/using-tandem.md)

The `tandem` command is the entry point for the npm-installed Tandem package. It dispatches to a small set of subcommands. The server and `tandem setup` log to stderr. `tandem doctor`, `tandem license`, `tandem activate`, `tandem deactivate`, `--help` and `--version` print their results on stdout. Only the stdio subcommands (`tandem mcp-stdio`, `tandem channel`, `tandem monitor`) reserve stdout for the MCP wire protocol.

## Subcommands

### `tandem`

Starts the Tandem server ([Hocuspocus](glossary.md#hocuspocus) on `:3478` + MCP HTTP on `:3479`). Browser auto-open was removed in v0.12.0 (#637) — the Tauri desktop app is the primary editor; with the npm package, open `http://127.0.0.1:3479` in your browser once the server is running. This is the command you run day-to-day after installing the npm package.

```bash
tandem
```

The server stays attached to the terminal. Press `Ctrl+C` to stop.

### `tandem setup`

Bare `tandem setup` prints setup guidance and points at the in-app integration wizard (the recommended path). `tandem setup --apply` writes Tandem's MCP entries to the integrations it detects (Claude Code, Claude Desktop, OpenCode and Codex) non-interactively, and, unless only OpenCode or Codex was asked for, installs the Claude Code skill at `~/.claude/skills/tandem/SKILL.md` (installed if absent, and re-written unless the installed copy is stamped with a newer version).

```bash
tandem setup            # guidance only
tandem setup --apply    # write config non-interactively
```

**Flags (with `--apply`):**

| Flag | Effect |
|---|---|
| `--force` | Write entries to default paths regardless of auto-detection. Useful if your AI client config lives at a non-standard location. |
| `--target=claude-code\|claude-desktop\|opencode\|codex` | Restrict the apply to specific client(s). Repeatable. |
| `--with-channel-shim` | Also register the `tandem-channel` stdio entry, which powers Claude Code's `--dangerously-load-development-channels` real-time push. On a target with no push transport (Claude Desktop) it neither creates nor removes an entry. |
| `--without-channel-shim` | Remove the `tandem-channel` entry. This is the only `tandem setup` flag that removes it — absent both flags, an existing registration is preserved, on every target kind. (`tandem --uninstall-scrub` also removes it, along with every other Tandem entry, and the in-app wizard removes it when you confirm a diff that lists it.) Mutually exclusive with `--with-channel-shim`. |
| `--without-opencode-wake` | Remove the plugin that wakes OpenCode, and leave it out of later setups too. Unless you have switched it off, setting up OpenCode adds `plugins/tandem-wake.js` to OpenCode's settings folder: when something new arrives in Tandem, it starts a turn in the last OpenCode session that used Tandem (one for each folder OpenCode is open in), until 12 hours after you last wrote in that session. It needs OpenCode 1.4 or newer. Instead of the flag you can rename that file to `tandem-wake.off`. |
| `--with-opencode-wake` | Add that plugin again after you switched it off. Removing OpenCode in the wizard and connecting it again does the same. |

**Codex.** Tandem adds its entry to `config.toml` in `$CODEX_HOME` (default `~/.codex`) and changes nothing else in the file. Codex must have been started once, so that the folder exists. The new entry lets Codex read, comment, reply, and resolve or revise comments without asking you; it still asks before it edits a document, unless your Codex settings allow that. If you already have a `tandem` entry there, only its address is corrected, and the command prints any setting that would make Codex stop to ask before it replies. A file Tandem won't change (a link, or a layout it can't edit safely) is left alone, and the command says what to change yourself.

If the Tandem plugin is installed and `--apply` writes a Claude Code entry, it warns that the plugin already provides the `tandem_*` tools, so they would appear twice, and suggests `claude plugin uninstall <plugin>`. It still writes the entry.

### `tandem doctor`

Diagnoses setup issues: Node version (and whether it has the latest Node security fix) and toolchain, macOS App Translocation, MCP registration in `.mcp.json` / `~/.claude.json` / the Claude Desktop config (including whether an entry is a shape an older Tandem wrote, and which part this version would write differently: `transport` or `npx-version`), the Claude CLI and the Tandem plugin, a stale global install, ports, the licence state (silent on a build that ships licensing dark), `/health`, the SSE event stream, and annotation-store and `integrations.json` health. Exits `1` when any check fails. `--json` emits a single machine-readable report on stdout instead of the human-readable list.

The Node security check (`node-security`) only warns. It compares your Node against the newest Node security release it knows about on your line (one per supported line, kept in `src/cli/node-security-floors.json` and checked against nodejs.org in CI), and names that release, so a Node that meets the 22.12.0 floor can still get a warning. It also warns on a prerelease Node (an alpha, release candidate or nightly) and on a Node whose line has reached end of life (dates kept in `src/shared/node-eol.json`, copied from Node's release schedule and checked against it in CI), naming the end-of-life date and the next supported LTS line. Any other line it has no fix for is pointed at the next line up. The desktop app ships its own Node, so this matters for the npm install.

```bash
tandem doctor
tandem doctor --json
```

The desktop app's **Settings → Help & about → Copy diagnostics** button runs the same checks, minus the five source-checkout-only items (`node-modules`, `dev-repo`, `npm-staleness`, `mcp-json`, `orphaned-vite`) -- they read `process.cwd()`, which is arbitrary for a desktop or npm-global install. See [troubleshooting.md → Sharing diagnostics](troubleshooting.md#sharing-diagnostics).

### `tandem --uninstall-scrub`

Removes every reference Tandem wrote into other programs' config: `mcpServers.tandem` / `mcpServers["tandem-channel"]` from `~/.claude.json` and any detected Claude Desktop config, the `tandem` entry in OpenCode's and Codex's settings, the bundled skill at `~/.claude/skills/tandem/` (only when it holds nothing Tandem didn't install), the start-at-login registration on macOS/Linux, and (Windows) Cowork plugin registration plus, when run as administrator, the `Tandem Cowork*` firewall rules. The Cowork scan covers both places Claude Desktop keeps its Cowork workspaces, `%LOCALAPPDATA%\Packages\Claude_*\…\local-agent-mode-sessions` (or an `AnthropicPBC.Claude*` package) and `%APPDATA%\Claude\local-agent-mode-sessions`, and its log names each folder it checked and what it removed. It refuses a junction or symlink it finds in those folders rather than following it, and it also deletes the temporary copy an interrupted Cowork settings write leaves behind, which can hold the auth token. It goes where the `%APPDATA%` and `%LOCALAPPDATA%` variables point. A value outside your user folder is skipped with a warning, and if you have changed `%APPDATA%` from the Windows default it may look somewhere the desktop app never wrote. Uninstalling the desktop app covers both cases, unless the folder is redirected to a network share, which neither removes.

**The Windows uninstaller does not run this command.** It runs the desktop binary's own narrower scrub — Cowork workspace entries, `cowork-meta.json`, the firewall rules, and the start-at-login registration — because this CLI's bundle is not shipped as a Tauri resource. The MCP entries and the bundled skill survive a Windows uninstall unless you run the command yourself. On every platform, run it **before** removing the app, while the binary still exists:

```bash
tandem --uninstall-scrub
```

It never deletes your data (sessions, annotations, document backups, keychain entries) — see [data-locations.md](data-locations.md) for what stays and how to remove it manually.

### `tandem rotate-token`

Generates a new 32-byte [auth token](glossary.md#auth-token), posts it to the running server's `/api/rotate-token` endpoint, and updates Claude's MCP configs to the new value. The previous token remains valid for a **60-second grace window**.

```bash
tandem rotate-token
```

Fails if `TANDEM_AUTH_TOKEN` **or** `CLAUDE_PLUGIN_OPTION_AUTH_TOKEN` is set in the environment — the rotation routine refuses to overwrite a token it does not manage, because whatever injected it (Tauri, or Claude Code's plugin host) would re-inject the old value on the next launch. See [configuration.md](configuration.md#lan-exposure) for where the token lives and why Tandem listens on this computer only.

### `tandem mcp-stdio`

Runs Tandem as a stdio MCP server that proxies to a local HTTP Tandem instance. It exists for clients that only speak MCP over stdio: the plugin's entries use it, and it is the fallback form of the Claude Desktop entry.

```bash
tandem mcp-stdio
```

Not intended for direct user invocation — the plugin manifest wires it up. Reads `TANDEM_URL` to find the local server.

Tandem's generated `tandem` entries prefer the bundled `dist/stdio-bridge/index.js` with an absolute Node path (`src/server/integrations/apply.ts`), because a bare `npx` resolves against the PATH a GUI-launched client inherits, which on macOS often contains no Node. Claude Desktop's entry has done this since v0.22.1; its fallback is `npx … mcp-stdio`. Claude Code's entry in `~/.claude.json` has used the bridge since v0.31.0, with `TANDEM_URL` and `TANDEM_AUTH_TOKEN` in its `env`; where the bridge can't be set up durably, Claude Code gets the direct HTTP entry instead, never `npx`. `tandem mcp-stdio` is the runtime behind the bridge and the `npx` fallback.

### `tandem channel`

Runs the Tandem channel shim as a stdio MCP server. Subscribes to `/api/events` on Tandem's behalf and re-emits the events as MCP notifications. Activated by Claude Code's `--dangerously-load-development-channels server:tandem-channel` flag.

```bash
tandem channel
```

Not intended for direct user invocation — a `tandem-channel` MCP entry wires it up: the one `tandem setup --apply --with-channel-shim` writes, or the one the Tandem plugin carries in its manifest. Either stays inert unless the session is started with the channel flag.

### `tandem monitor`

Runs the Tandem [plugin monitor](glossary.md#plugin-monitor): subscribes to `/api/events` and writes a payload-free wake line to stdout for Claude Code to surface as a notification (the event's type only — the details come from `tandem_checkInbox`). This is the flagless alternative to the [channel shim](glossary.md#channel-shim) — it needs no `--dangerously-load-development-channels` — under four conditions.

It **starts on first use of the Tandem skill**, not at session start: the manifest arms it with `on-skill-invoke`, so a session that never mentions Tandem never spawns it (#1354). It requires **Claude Code 2.1.212 or newer** (on older versions the plugin installs fine and the monitor simply never runs, with nothing to say so). And it must be able to resolve Node from the PATH Claude Code itself was started with: monitors are spawned through a non-login shell, so a GUI-launched Claude Code often cannot run it and reports `exit 127`. Start `claude` from a terminal. Node.js 22.12.0 or newer must be installed at all: the desktop app's own Node is not on that PATH, so a desktop-only machine cannot run the plugin ([Plugin tools missing: Node.js not found](troubleshooting.md#plugin-tools-missing-nodejs-not-found)).

The fourth condition is the one nobody can act on: the plugin monitor sits behind the same remote, per-account Claude Code feature gate as Claude Code's own `Monitor` tool, and that gate **defaults to off**. Both read the identical gate — see [ADR-049](decisions.md) and its 2026-08-09 amendment, plus [docs/spikes/plugin-monitor-tty-activation.md](spikes/plugin-monitor-tty-activation.md). It is not observable from Tandem's source and no `tandem doctor` check can assert it, which is why the plugin monitor cannot cover for an account where that gate is off. The channel shim is the fallback that can. (A session can also lack the `Monitor` tool because a permission rule denies every Bash command; the plugin monitor doesn't follow those rules and still runs.)

Neither this nor the channel shim is involved in a session Tandem auto-launches; those are woken over the [supervisor](glossary.md#supervisor)'s stdin ([ADR-047](decisions.md#adr-047-claude-code-push-transport-activation)).

```bash
tandem monitor
```

Not intended for direct user invocation — the plugin's `experimental.monitors[]` entry runs it as `npx -y tandem-editor@<version> monitor`. Reads `TANDEM_URL` to find the local server. Do not run this *and* the channel shim: each delivers independently, so a session with both receives every event twice.

Each line it prints is a **wake, not a report**: the event type and an instruction to call `tandem_checkInbox`, never the annotation body, chat text, document slice or filename. That matches [ADR-049](decisions.md) decision 2, which every other push path already follows — a line here becomes an unsolicited model turn, and a model that answers from a payload never polls, so the item is never marked surfaced. The full event is still read inside the monitor process to attribute the "Claude is working" indicator to a document; it just does not reach the model.

### `tandem activate <license|path>`

Activates a signed license, given either the license blob itself or a path to the `.license` file you were emailed. Verification is offline — an Ed25519 signature checked against a public key baked into the build — so activation works air-gapped, and a key that does not verify is refused before anything is sent or written.

If Tandem is running at `TANDEM_URL` (default `http://127.0.0.1:3479`; it must be `http://127.0.0.1:<port>`), the CLI hands the key to it. Tandem saves it into its own [app-data directory](glossary.md#app-data-directory) and starts its Claude again if the licence had stopped it, and the CLI prints "picked the license up straight away". Otherwise — nothing is running, something that is not Tandem answers, or `TANDEM_URL` names another host — the CLI writes `license.json` into the app-data directory itself, as before. If a running Tandem refuses the key, its reason is printed, the command exits `1` and nothing else is written.

```bash
tandem activate ~/Downloads/tandem.license
tandem activate "eyJ...blob..."
```

The desktop equivalent is Settings → License. From v1.0, Tandem's AI features need an activated key once the trial ends ([licensing gate](glossary.md#licensing-gate)); activating as soon as the key arrives is worth doing anyway, because an unactivated key is easy to lose.

### `tandem deactivate`

Removes this device's license (#1943). **Local only:** it deletes `license.json` and the grace-period record `license-grace.json` from the app-data directory, releases no seat and sends nothing to anyone. `trial.json` is left alone, so a device past its trial has the AI features off afterwards (the editor is unaffected). There is no confirmation prompt, matching `tandem activate`; Settings → License asks first.

Like `tandem activate`, it asks a Tandem running at `TANDEM_URL` (a literal `http://127.0.0.1:<port>`) to do it, so it removes the license from that Tandem's own app-data directory (`POST /api/license/deactivate`); otherwise it removes it from the CLI's own store. If the running Tandem refuses (the file is locked, say), its reason is printed, the command exits `1`, and nothing is removed locally. A Claude that Tandem already started keeps running; its next request is decided by the new license state.

Activate the same key again any time from the email it came in. The exception is a key that was already failing its check on this version (it was signed by a key this build doesn't trust, or it needs a newer Tandem): activation refuses it too, and the command says so.

```bash
tandem deactivate
```

### `tandem license`

Prints the current license or trial status: whether enforcement is on at all (it is off until v1.0), then either the licensee's email and license type plus what updates the key includes, or the days remaining on the trial. Every issued key includes all future updates, and the command says so; only a key hand-signed with a dated window shows one. An expired window is called out explicitly, because "Tandem keeps running but new releases are no longer offered" otherwise shows up only as the app saying you are up to date forever. On a build where licensing is enforced, an installed license that fails its check shows its grace period (#2231): the date the AI features stay on until, the days left, and what to do. On a build that ships the gate dark, the output is unchanged.

```bash
tandem license
```

### `tandem start`

Explicit alias for bare `tandem`. Identical behavior; useful in scripts and service units where an explicit verb reads better than a bare command.

```bash
tandem start
```

### `tandem --version` / `tandem -v`

Prints the installed Tandem version and exits.

### `tandem --help` / `tandem -h`

Prints usage and exits.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Success. |
| `1` | Fatal error. Stack trace logged to stderr. Also: an unknown subcommand; `tandem doctor` when any check failed; `tandem setup --apply` when every target's write failed, when no `--target` value was recognised, when both `--with-channel-shim` and `--without-channel-shim` were given, or when `--with-channel-shim` is given and `dist/channel/index.js` is missing; `tandem activate` when no key was given or the key could not be read or verified; and `tandem activate` / `tandem deactivate` when the running Tandem refused or the local write or removal failed. |
| `2` | `tandem doctor` only — the diagnostic itself crashed, so no verdict was reached. Distinct from `1` on purpose: `1` means "checks ran and something is wrong", `2` means "nothing was established". |

**`tandem rotate-token` on a refusal.** If the running server rejects the rotation — most often a 403, because `/api` is loopback-only for non-GET methods — the CLI restores the *previous* token to disk, leaves every MCP config untouched, and exits `0`: nothing changed, so nothing needs recovering. It exits `1` only in the narrower case where that rollback itself failed; the token file then holds a value the server will not accept, and the stderr message prints the old token's fingerprint so you can put it back by hand.

## npm run scripts (source checkouts only)

**For contributors.** These commands are available only when running Tandem from a source checkout (`git clone` + `npm install`). They aren't shipped with the npm package or the desktop app, and you don't need any of them to use Tandem. Setup and workflow for contributors are in [CONTRIBUTING.md](../CONTRIBUTING.md).

### Development

| Script | What it runs |
|---|---|
| `npm run dev:standalone` | **Recommended.** Starts the backend (`:3478` / `:3479`) and frontend (`:5173`) concurrently. |
| `npm run dev:server` | Backend only: Hocuspocus + MCP HTTP. |
| `npm run dev:client` | Frontend only: Vite dev server on `:5173`. |
| `npm run dev` | Alias for `vite` (frontend only). |
| `npm run dev:tauri` | Downloads the bundled Node sidecar, builds `tandem-reaper`, then runs `tauri dev` (Vite hot-reload + Rust rebuild). |

### Build

| Script | What it runs |
|---|---|
| `npm run build` | Production build: typecheck, Vite client build, font-asset check, then tsup's five bundles — `dist/server`, `dist/cli`, `dist/channel`, `dist/monitor`, `dist/stdio-bridge` — then writes `dist/THIRD_PARTY_NOTICES.txt`. The client step is `scripts/build-client.mjs`, not a bare `vite build`. |
| `npm run build:server` | tsup only — bundles server, CLI, channel shim, monitor and the stdio bridge into `dist/`. A missing `dist/stdio-bridge/` is not a build error: the generated `tandem` MCP entry silently falls back to bare `npx` behind a `log::warn!`. |
| `npm run build:reaper` | Builds the `tandem-reaper` sidecar. Both declared `externalBin`s must exist or `tauri dev` / `tauri build` fails its existence check. |
| `npm run build:tauri` | Downloads the Node sidecar, builds `tandem-reaper`, then runs the Tauri production build with the repo's own `@tauri-apps/cli` — produces installers. |
| `npm run check:fonts` | Validates that all referenced font assets are present. Requires a prior `npm run build`: it inspects the built `dist/client/index.html` and errors if that file is absent. |

### Testing

| Script | What it runs |
|---|---|
| `npm run test:coverage` | The same vitest run with coverage on. **The measurement only** — it no longer chains the manifest and the gate (#1862): any vitest exit short-circuited the `&&` chain, so the gate never ran and the job's red said nothing about the floors. |
| `npm run coverage:manifest` | `scripts/ci/coverage-manifest.mjs` — writes `coverage/baseline-manifest.json`, and refuses (exit **1**) a measurement it judges partial. Run it **after** `test:coverage`. |
| `npm run coverage:gate` | `scripts/ci/coverage-gate.mjs` — the per-module floors. Run it **after** `coverage:manifest`: it exits **3**, "the gate could not evaluate", when there is no manifest to vouch for the measurement, and 3 is its convention alone (`coverage-manifest.mjs` exits 1 on every refusal). |
| `npm test` | Vitest unit tests. **Needs Python 3.10+ on `PATH`** (as `python3` or `python`) — see the acceptance-harness row below for why, and CONTRIBUTING.md's Prerequisites. |
| `npm run test:e2e` | Playwright E2E tests (auto-starts servers via `webServer` config). |
| `npm run test:e2e:ui` | Playwright UI mode for interactive E2E debugging. |
| `npm run test:acceptance-harness` | First-use arming acceptance harness (#1393), through the fail-closed runner `scripts/spikes/run_acceptance_tests.py` — launched by `scripts/spikes/run-acceptance-harness.mjs`, which resolves `python3` then `python`. Also run by CI's `check` job (#1399). The 82-test harness itself is still **not** run by `npm test` or the pre-push hook, but **Python is a prerequisite of those anyway**: `tests/scripts/acceptance-harness-wiring.test.ts` spawns that runner against broken fixtures and fails, rather than skips, with no interpreter on `PATH`. Preconditions: Python 3.10+ on `PATH` as `python3` or `python` (needed for `npm test` too), and — for this command alone — the `v0.21.0` tag present, which is where the harness reads its immutable v9 skill baseline. A fresh shallow clone has neither. Takes **no arguments**: unittest flags and selectors (`-v`, `-k`, `Class.test_name`) are refused with exit 2, because the runner always loads the whole module and honouring them is not possible — run `python -m unittest test_session_monitor_acceptance <args>` directly to narrow, remembering that bare `unittest` is not the gate. |
| `npm run capture:screenshots` | Re-captures README screenshots via Playwright. |
| `npm run capture:design-baselines` | Regenerates the design-system baseline gallery, a single self-contained HTML page (`docs/design-system-impl/preview/baselines/baselines.html`) showing each covered surface in light and dark. |

### Diagnostics and linting

| Script | What it runs |
|---|---|
| `npm run doctor` | End-to-end setup check (Node version, MCP config, server health, ports). |
| `npm run perf:gate` | Performance gate. |
| `npm run typecheck` | TypeScript + svelte-check across server and client. **It does not reach `tests/`.** |
| `npm run typecheck:tests` | The only thing that typechecks the test tree — three configs (`tsconfig.tests.{node,client,e2e}.json`). Run by CI and the pre-push hook. |
| `npm run lint` | ESLint across the repo. |
| `npm run format` | Biome auto-format. |
| `npm run check:tokens` | Scans `src/client/` for raw hex / rgba violations of the semantic-token system. |
| `npm run check:links` | Resolves every relative Markdown link, `#anchor` and local image in the repo, and checks that every live doc is reachable from `docs/README.md`. CI's `check` job runs it; run it yourself before and after moving any doc — a moved file with a dangling inbound link is worse than one left where it was. |

### Audits

| Script | What it runs |
|---|---|
| `npm run audit:dead-code` | Knip dead-code report. |
| `npm run audit:origins` | Audits Y.Doc origin tagging (ADR-031) across `src/`. |
| `npm run audit:ymap-keys` | Confirms Y.Map keys come from the `shared/constants.ts` constants. |

### Other

| Script | What it runs |
|---|---|
| `npm run server` | Run the server directly via tsx (no watch mode). |
| `npm run start:server` | Run the bundled server (`node dist/server/index.js`). |
| `npm run channel` | Run the channel shim via tsx. |
| `npm run start:channel` | Run the bundled channel shim. |
| `npm run preview` | Vite preview of the built client. |

## Related

- [Using Tandem map](maps/using-tandem.md): the rest of the user docs, from install to keyboard shortcuts.
- [Configuration](configuration.md): the environment variables these commands read.
- [Troubleshooting → Quick diagnostic](troubleshooting.md#quick-diagnostic): what to do with what `tandem doctor` reports.
- [Data locations](data-locations.md#uninstalling-cleanly): what `tandem --uninstall-scrub` removes and what it leaves.
- [Connecting an AI map](maps/connecting-ai.md): the setup routes `tandem setup` is one of.
- [How licensing works](licensing-explained.md): background for `tandem activate` and `tandem license`.
- [CONTRIBUTING](../CONTRIBUTING.md): how the npm run scripts fit into building and checking a change.
- [Glossary](glossary.md): Hocuspocus, the channel shim, the plugin monitor and other terms used here.
