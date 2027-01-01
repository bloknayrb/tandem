# Troubleshooting

[Home](README.md) › [Troubleshooting and your data](maps/troubleshooting-and-data.md)

Common first-launch and runtime issues, with diagnostic steps.

**Contents**

- **Setup and connection:** [Quick diagnostic](#quick-diagnostic) · [Windows SmartScreen warning](#windows-smartscreen-warning) · ["MCP failed to connect"](#claude-code-says-mcp-failed-to-connect) · [Connected but tools fail](#mcp-shows-connected-but-tandem-tools-fail) · [Claude doesn't know Tandem](#claude-doesnt-seem-to-know-what-tandem-is) · [Tandem can't start Claude on Windows](#tandem-cant-start-claude-on-windows-but-claude-works-in-a-terminal) · ["Set up Claude Code" when it is installed](#tandem-says-set-up-claude-code-but-claude-code-is-already-installed) · [Port already in use](#port-already-in-use) · [`TANDEM_BIND_HOST` refused](#tandem_bind_host-is-not-supported-in-this-version)
- **Claude isn't reacting:** [A message or comment got no response](#i-sent-a-chat-message-or-left-a-comment-and-nothing-happened) · [No hello from Tandem's Claude](#tandems-claude-didnt-say-hello) · [Channel shim fails to start](#channel-shim-fails-to-start) · [Plugin install: "unsafe location"](#claude-plugin-install-fails-command-git-not-found-or-is-in-an-unsafe-location-current-directory) · [The plugin doesn't wake Claude](#the-plugin-doesnt-wake-claude) · [Plugin monitor exit 127](#plugin-monitor-reports-script-failed-exit-127) · [Plugin tools missing: Node.js not found](#plugin-tools-missing-nodejs-not-found) · [Claude Desktop: failed to spawn](#failed-to-spawn-process-no-such-file-or-directory-claude-desktop) · [Plugin install fails to clone](#claude-plugin-install-fails-to-clone-ssh-vs-https) · [Stale global `tandem-editor`](#stale-global-tandem-editor-runs-instead-of-the-current-one)
- **Local models:** [A local model doesn't answer](#a-local-model-doesnt-answer)
- **Editor and documents:** [Server unavailable / lost connection](#editor-shows-server-unavailable-or-weve-lost-the-connection-to-the-tandem-server) · [Empty editor](#empty-editor-with-no-document) · [A link won't open](#a-link-in-the-document-wont-open) · [Double-clicking a file does nothing](#double-clicking-a-file-does-nothing) · [Settings are read-only](#settings-say-they-are-read-only) · ["May not have finished updating"](#tandem-may-not-have-finished-updating) · [Needs a newer macOS](#tandem-needs-a-newer-macos) · [Doesn't start on a new Linux version](#tandem-doesnt-start-on-a-new-linux-version) · [A Linux update stops on `libatomic`](#a-linux-update-stops-on-libatomic) · [A document will not open](#a-document-will-not-open--a-tab-did-not-come-back) · [Recovering a previous version](#recovering-a-previous-version-of-a-document)
- **Resetting and reporting:** [Reset session state](#reset-session-state) · [Reading server logs](#reading-server-logs) · [Sharing diagnostics](#sharing-diagnostics)

## Quick diagnostic

`tandem doctor` (or `npm run doctor` from a source checkout) checks the most common setup issues at once:

- Node.js ≥ 22.12.0 installed, and whether it has the latest Node security fix (a warning only: below the newest security release on your line, as listed in `src/cli/node-security-floors.json`, a prerelease build, or a line past its end of life, as listed in `src/shared/node-eol.json`; this matters for the npm install, since the desktop app ships its own Node)
- macOS: whether Tandem is running from a translocated copy (an app opened straight from Downloads), which would make the configs it writes point at a temporary path
- A project `.mcp.json`, if you have one, is valid and has a `tandem` entry (a `tandem-channel` entry is optional, because the channel shim is opt-in)
- `~/.claude.json` MCP registration (when present), and whether its entry is a shape this version would write differently
- Claude Desktop's own config file, whether the entry Tandem wrote there has gone stale, and whether it is a shape an older Tandem wrote
- OpenCode's and Codex's own settings, if Tandem finds them: whether the Tandem entry is there and up to date
- The Node toolchain the MCP connection depends on
- **Claude Code is installed *and startable*** — on Windows these are different questions, and an `npm install -g` install passes the first while failing the second (see [below](#tandem-cant-start-claude-on-windows-but-claude-works-in-a-terminal))
- Whether the Tandem plugin is installed alongside a config entry (the tools would appear twice)
- `integrations.json` readable
- No stale global `tandem-editor` shadowing the version you meant to run
- Ports `3478` ([Hocuspocus](glossary.md#hocuspocus) WebSocket) and `3479` (MCP HTTP) listening
- The licence state, once the server answers (no row on a pre-1.0 build, where licensing shipped dark)
- `/health` endpoint responds
- `/api/events` SSE endpoint responds with `text/event-stream`
- Annotation store readable; schema version, corruption state, lock status

Four more are meaningful only in a source checkout: whether `node_modules/` is present, whether
`npm install` is stale against `package-lock.json`, whether an orphaned Vite process is holding a
port, and — if `package.json` can't be read — a warning that the other three were skipped rather
than passed. Outside a checkout the `node_modules/` check reports as skipped (it would otherwise
tell you to run `npm install` in whatever directory you happened to be standing in). The last two
checks (`/health`, SSE) are conditional: they run only once the port probe finds the server up,
so a report that stops early is reporting a down server, not a passing one.

In the editor — desktop app or browser — **Settings → Help & about → Copy diagnostics** runs the same checks in-app, minus the five source-checkout-only items (the four above plus the `.mcp.json` check) — see [Sharing diagnostics](#sharing-diagnostics). Or `curl http://127.0.0.1:3479/health` — a `{"status":"ok",...}` response means the server is up.

## Windows SmartScreen warning

The Tandem installer is signed via Azure Trusted Signing ([ADR-030](decisions.md)), but Windows SmartScreen also gates new signing certificates on a reputation system that takes time to accumulate. Until reputation builds, first launch may show a *"Windows protected your PC"* dialog with the verified publisher name displayed.

To proceed: click **More info**, then **Run anyway**. The warning stops appearing once SmartScreen reputation accrues for the signing certificate (typically several weeks of installs across Windows machines).

This is a SmartScreen-side delay, not a code-signing failure — the installer is signed and the publisher name will be shown in the dialog. If the publisher reads as *"Unknown publisher"* instead of the Tandem signing-cert identity, that's a real signature problem; please [file an issue](https://github.com/bloknayrb/tandem/issues).

## Claude Code's `tandem` entry and Node (since #2358)

Tandem's `tandem` entry in `~/.claude.json` runs a small bridge on a Node it recorded (`command`) and a script it recorded (`args`). `tandem doctor` (desktop: Settings → Help & about → Copy diagnostics) says which entry you have and, if it did not switch to the bridge, why.

- **A Node upgrade or removal fails while terminals are open.** Every open Claude Code terminal runs that bridge, so it holds the recorded Node open. Scoop skips updating an app with a running process (its source prints "Running process detected, skip updating."). A Windows Node installer or winget upgrade can fail on files in use (inferred, not measured). Close Claude Code terminals first, then upgrade; for an npm install, stop Tandem too, since it runs on that Node.
- **Terminals lose their Tandem tools after you removed a Node or a Tandem install.** Uninstalling the nvm version the entry names, or a `pnpm up -g` that prunes pnpm's versioned global folder, leaves the entry pointing at a path that is gone, so terminals opened afterwards get no Tandem tools (ones already open keep working on macOS and Linux until they exit). Tandem's next start repoints it; until then `tandem doctor` reports a Node or bridge script that no longer exists. Restart terminals afterwards.
- **A terminal's log shows "Not sending the auth token" on every start.** The bridge sends Tandem's token only to `http://127.0.0.1` or `http://[::1]` on Tandem's MCP port: the default, or the `TANDEM_MCP_PORT` in Claude Code's own environment. After moving Tandem's port without setting that variable where Claude Code can see it, every start prints this line. It still connects: Tandem on this computer does not need the token.
- **The desktop app's entry stays on the Node it ships with.** Tandem only takes a Node 22.12 or newer from its own `PATH`. On macOS an app opened from the Dock or Finder sees only `/usr/bin:/bin:/usr/sbin:/sbin`, so it never sees a Node you install, unless Tandem is started from a shell that has Node on its `PATH`. On Windows only a Node under Program Files or your user folder counts, and a `PATH` entry with a folder in 8.3 short form (`C:\PROGRA~1\nodejs`, `C:\Program Files\NODEJS~1`) is skipped. On the shipped Node, a Windows desktop update ends every terminal's bridge, so reconnect them with `/mcp` (or restart them) after updating.

## Claude Code says "MCP failed to connect"

The server must be running before Claude Code probes the MCP URL. Start it first:

- Desktop app: launch Tandem.
- npm global install: run `tandem`.
- From source: run `npm run dev:standalone`.

If you restart Tandem while Claude Code is open, there is normally nothing to do: Claude Code reconnects the next time it uses a Tandem tool. That first call can take up to half a minute, or fail once, so ask again before running `/mcp`. One exception: after a Windows desktop update, run `/mcp` or restart Claude Code in terminals that were open, because the update can end the program that connects them ([details](#claude-codes-tandem-entry-and-node-since-2358)). If Claude was watching for your comments and chat, ask it to watch again, because a restart ends the watch.

## MCP shows connected but Tandem tools fail

`/mcp` showing `tandem ✔ connected` proves the config entry resolved when Claude Code last connected — a tool call is the first *real* round-trip, so it's the call that surfaces a dead or stale server. In likelihood order:

1. **The server isn't running anymore.** Launch Tandem (or `tandem` in a terminal), then ask again: the next call normally reconnects. If it still fails, run `/mcp`. An older Claude Code with a direct HTTP entry can need that after a longer outage (seen on 2.1.310), and so can a terminal that was open during a Windows desktop update.
2. **Stale URL or port.** If you've set `TANDEM_MCP_PORT` (or an old install used a different port), `~/.claude.json`'s `tandem` entry points at the wrong place: `mcpServers.tandem.url` in a direct HTTP entry, or `mcpServers.tandem.env.TANDEM_URL` in the bridge entry Tandem has written since v0.31.0. Re-run the in-app integration wizard or `tandem setup --apply`.
3. **Stale [auth token](glossary.md#auth-token).** A rotated token with an old `Authorization` header in a non-Claude client config rejects every call (`tandem rotate-token` updates Claude's configs, and OpenCode's if you connected it; Codex's entry holds no token).
4. **Orphaned entry from an old install.** You uninstalled (or reinstalled differently) and the old `mcpServers.tandem` entry survived. Re-run the wizard, or remove the entry — see [data-locations.md](data-locations.md) for every place Tandem writes config and the `tandem --uninstall-scrub` command that cleans them (with only the desktop app installed, run it as `npx tandem-editor --uninstall-scrub`).
5. **The session was open across a Tandem update, and only `tandem_checkInbox` or `tandem_status` fails**, with an error that the result does not match the tool's output schema. This can happen in a client that checks results against the tool list it read when it connected, when the update added a field (the multi-session ownership release added `ownership` and `owner`). The Claude Code versions tested (2.1.250 to 2.1.358) accept such results. Restart the session, or reconnect: `/mcp` in Claude Code, or restart Claude Desktop. Nothing on Tandem's side needs fixing.

`tandem doctor` (or **Settings → Help & about → Copy diagnostics**) distinguishes 1 from 2–4: if the health checks pass but tool calls still fail, the problem is on the config side.

## Claude doesn't seem to know what Tandem is

Symptom: you ask Claude Code to open a document in Tandem and it says it can't, or that it has no
such tool — **or, worse, it edits the file directly and tells you it's done.** You never see a
connection error, because there wasn't one.

**Cause: Tandem was not running when the Claude Code session started.** Claude Code connects to
Tandem's MCP server once, at session start. If nothing answered then, the server never connected
and the entire `tandem_*` toolset is simply absent from the session. There is no failing tool call
to see, because there is no tool.

This is why neither entry above fires. You are not told the connection failed, and `/mcp` is not
somewhere you would think to look — the symptom reads as Claude not knowing what Tandem is.

**Fix, and both halves are required:**

1. Start Tandem — launch the desktop app, or run `tandem start`.
2. Run `/mcp` inside Claude Code.

**Launching Tandem does not repair a session that started without it.** The natural recovery — open
Tandem, ask again — usually still fails without step 2. (Some setups, such as a recent Claude Code
with a direct HTTP entry, do recover.) That second failure is the part most likely to read as
"Tandem is broken". A session that had its Tandem tools and lost Tandem partway is different: it
normally reconnects on its next Tandem call, as described above.

To stop hitting this, turn on **Start Tandem at login** (Settings → General, or the
checkbox on the setup wizard's final screen). The wizard turns it on for you the first time, but
only if you have never chosen either way — if you have switched it off before, re-running setup
leaves it off. It is desktop-only and won't cover a crash or a deliberate quit, so it reduces how
often this happens rather than preventing it.

**If Claude offers to edit the file directly, say no.** An edit made outside Tandem is invisible in
the editor and unreviewable. Current Tandem skill versions instruct Claude to refuse this and to
tell you the server isn't running instead; if you see it offer anyway, the installed skill is stale
— run `tandem setup --apply` to refresh it.

Claude Desktop does not have this failure mode: it runs Tandem through a stdio subprocess that
pre-flights the server and returns a real error, so Claude can relay it.

## Tandem can't start Claude on Windows, but `claude` works in a terminal

Symptom: the "Restart Claude" / "Set up Claude Code" prompt keeps coming back, or the AI
indicator never goes live — yet typing `claude` in a terminal starts it fine.

Cause: `npm i -g @anthropic-ai/claude-code` installs wrapper scripts (`claude.cmd`,
`claude.ps1`) rather than a real `claude.exe`. Terminals run those wrappers because `PATHEXT`
tells them to; Windows' process-creation API doesn't consult `PATHEXT` at all, so Tandem's
launcher — which starts Claude by name, without a shell — never finds anything to run. The CLI
is genuinely installed and genuinely usable; it just isn't startable by another program.

Fix: install Claude Code from [claude.com/claude-code](https://claude.com/claude-code). The
native installer drops a real `claude.exe`, which both terminals and Tandem can start. (The npm
install method is deprecated.) Alternatively, set `TANDEM_CLAUDE_CMD` to the full path of a
`.exe`.

**No Tandem restart is needed.** The launcher looks in the native installer's location
(`~/.local/bin`) as well as the PATH Tandem started with, so the next Start finds the new
`claude.exe` even though the old wrapper is still on PATH (#2199).

`tandem doctor` names this state explicitly — a warning that the CLI on PATH is a wrapper
Tandem's launcher can't start — and the integration wizard shows the same warning. Launching
Claude yourself in a terminal keeps working either way; only Tandem's auto-launch is affected.

## Tandem says "Set up Claude Code" but Claude Code is already installed

Tandem gives up restarting Claude after repeated crashes in a short window, and asks the
[supervisor](glossary.md#supervisor) which kind of failure it was: the CLI being missing or unstartable, or the CLI being
fine and crashing for some other reason (a stale saved conversation, an expired login, a plugin
that fails on load). Only the first routes you to the setup wizard.

That check looks for a `claude` on the PATH Tandem itself started with and in the native
installer's `~/.local/bin`, so it can be wrong when Claude Code is installed under a different
name or somewhere else: then use **Restart Claude anyway** on the empty-state screen, or run
**Relaunch Claude in this folder** from the command palette (`Ctrl+Shift+P`), or set
`TANDEM_CLAUDE_CMD` to its full path. A native install made *after* opening Tandem is found by
the next Start; a PATH change of any other kind still needs a Tandem restart, because a running
process cannot see it.

If Claude keeps stopping with a healthy install, the CTA says "Restart Claude Code" instead —
except for one cause Tandem now recognises and names:

- **You have never signed in to Claude Code.** A Claude Code that has not signed in does *not*
  exit: it stays running and answers every turn with "Not logged in · Please run /login". Tandem
  recognises that answer, stops retrying, and asks you to sign in — **Check again** on the
  empty-state screen, and the same re-check behind the status bar's Claude indicator and the
  "no AI connected" notice (#1780). Open a terminal, run `claude`, finish signing in, then click
  it. Clicking it before you have signed in just
  shows the prompt again. For a moment after launch Claude can read as ready before the prompt
  appears, while the refused session's connection closes. An *expired* login has not been
  checked against this; if it answers differently it still looks like an ordinary stop, and the
  same fix applies.

The other common cause looks like any other crash, so it still gets the generic prompt:

- **A saved conversation Claude can no longer resume.** **Start a fresh conversation** (the
  secondary action beside Restart, or the palette command **Start fresh Claude conversation**) drops it and starts clean —
  irreversible, so it is never the default.

## Port already in use

Tandem never ends another program to get its ports. If one is in the way, Tandem says which program
and which port, leaves it running, and does not start. Close that program and start Tandem again.

What it does end is a Tandem that was left behind, for example after a crash or a force-quit. (Through version 1.2.1, a start ended whatever held the ports.)

- **The npm `tandem`** does not close a running Tandem. It says that one is running, with the version
  and process number, and exits. The one exception is a Tandem that got stuck while closing: it is
  ended after a few seconds. An earlier `tandem` that hangs is named like any other program.
- **The desktop app** ends its own leftover server. A `tandem` you started in a terminal may have your
  documents open, so it is named as "another Tandem" and left running, like any other program.

If something else owns those ports and you would rather move Tandem, set alternate ports —
all three:

```bash
export TANDEM_PORT=4478
export TANDEM_MCP_PORT=4479
export TANDEM_URL=http://127.0.0.1:4479
tandem
```

All three need to match — `TANDEM_URL` is what the channel shim and MCP clients connect to. (If you are developing Tandem itself, avoid the port pairs reserved by the repo's test harnesses — listed in `scripts/test-ports.ts` — because a test run needs them free.)

The message starts `Tandem could not start:` and names the program and its process number (PID), when the system says which one it is. If it does not, find it with `lsof -i :3479` (macOS/Linux) or `netstat -ano | findstr :3479` (Windows). (Through version 1.2.1, a held `:3479` could instead look like a normal start, and the browser showed the other program.) If the message says Windows *did not let it use* the port, no program may be holding it: Windows sometimes reserves ranges of ports, and restarting the computer or choosing other ports gets past that.

**In the desktop app** you should not have to run that by hand. When the server fails to start, the "Server Error" dialog offers **Retry Server Start**, and first tells you what is going on when a port is the reason:

- *"Port 3479 is in use by another program"* — close that program, then retry. The system did not say which program it is.
- *"Port 3479 appears to be held by …"* — another program owns the port. Tandem leaves it running, because it may hold unsaved work. Close it, then retry. The window comes back with the same choice for as long as a program is in the way.
- *"Port 3479 is still tied up by a connection from a previous run"* (Windows) — nothing to kill; Windows has not finished releasing the port. Retrying usually succeeds once it does.

If you close that dialog, Settings → Server → **Restart server** does the same thing. The button is desktop-app only: with the npm install, stop the running `tandem` process in its terminal (`Ctrl+C`) and run `tandem` again.

## OpenCode says a usage limit is reached, but the model works in OpenCode

OpenCode's own free models can refuse to answer when Tandem runs OpenCode. The refusal says "Free usage limit reached" even when you have not used them up. OpenCode says that its free models only work inside OpenCode, and it decides which requests count. Tandem can't change that. Choose a model from a provider you have set up in OpenCode, or a local model, then press Start in Settings.

## OpenCode's npm install did not finish

npm 12 does not run a package's install script unless you allow it, and OpenCode's npm packages need theirs to put the program in place. Until it has run, `opencode` fails in a terminal too: Windows says it is not a valid application, and macOS and Linux print that the postinstall script was not run. Tandem says so in Settings → AI Assistant, in the setup wizard and in `tandem doctor`. Run the command for the package you installed, then try again:

```bash
npm install -g @opencode/cli@latest --ignore-scripts=false --allow-scripts=@opencode/cli   # OpenCode 2
npm install -g opencode-ai@latest --ignore-scripts=false --allow-scripts=opencode-ai       # OpenCode 1
```

## I sent a chat message (or left a comment) and nothing happened

First, read the status bar's AI label — it says who is attached:

- **Chat: your local model** (or **Your local model can't answer**) — chat is set to a local model, so your chat messages go to it and never to Claude, then or later. Switch back in **Settings → Models & chat → Who answers your chat**, then send the message again. If the local model is the one not answering, see [A local model doesn't answer](#a-local-model-doesnt-answer).
- **Tandem's Claude** — the Claude session Tandem started for you is running, and Tandem wakes it when you send a message. It works in the background, so a reply can take a while; "Tandem's Claude is working…" means it is mid-turn; if you sent something during that turn, Tandem wakes it again when the turn ends. If the hover text says Tandem **hasn't seen it connect**, nothing has connected to Tandem's tools yet. A working session can briefly look like this, but if it stays that way, check that your Claude Code config still has Tandem's MCP entry. The dot is **green** only when Tandem has matched a live connection to its own Claude; otherwise it is a **hollow ring**, and the hover text says Tandem can't confirm which connection is its Claude. With the Tandem plugin installed, Tandem can make that match when the connection reports which Claude session it belongs to (not yet confirmed on every setup). With the plain config entry that `tandem setup` writes it can't, because that connection doesn't say which Claude session it belongs to, so the ring is the normal look there and doesn't mean anything is broken.
- **· 2 sessions** after the label is how many MCP connections Tandem can see are still there: ones holding their connection open, or that used Tandem in the last minute. A session that just closed can still count for about a minute, a frozen client stays counted until its connection drops, and one Claude connected both through the plugin and through the `tandem setup` entry counts twice. Clients on the newest MCP protocol revision aren't counted at all. The hover text repeats the number. With Tandem's Claude running and a hollow ring, the count tells you whether anything live has connected: if no count is shown, nothing has.
- **AI attached** — *something else* is connected: a Claude Code session you started, Claude Desktop, or another MCP client. Tandem didn't start it, so it hears about your comments only through a route of its own: for Claude Code, the ones below; for Codex, see [Codex doesn't react to my comments](#codex-doesnt-react-to-my-comments); for OpenCode, the plugin that setup adds to it. Claude Desktop acts only when you ask it there. The rest of this section is about a Claude Code session you started. With a **hollow ring** instead of a green dot, Tandem can't see that it's still there: usually a session that closed without disconnecting, which Tandem forgets about 30–35 minutes after it was last used. When the pill is also offering to set up or restart Claude, it says **AI not connected** instead. An MCP client that never holds its connection open can also look like this between calls.
- A separate **Tandem's Claude isn't running** button means Tandem's own session stopped (crashed, signed out, or the Claude CLI won't start) while something else is still attached. Its label says which: **isn't running** (click to restart it), **sign in** (run `claude` in a terminal to sign in, then click to check again) or **can't start** (click to open setup). It only ever acts on Tandem's own session; any Claude you started yourself is unaffected.

**AI attached** with no reaction is the most common new-user snag, and the label is not lying — it's answering a different question than the one you're asking.

Tandem has **two independent connections** to Claude:

| | What it is | What it does |
|---|---|---|
| **Pull** | The MCP server | Lets Claude read and edit your document when it decides to look |
| **Push** | A real-time event stream | Tells Claude the moment you comment or send a message |

"AI attached" reports the **pull** path only. Chat and comments need the **push** path, and the two can be in completely different states. A session with a working pull path and a dead push path looks perfectly healthy and does nothing when you type.

**Diagnose it.** In the desktop app: **Settings → Help & about → Copy diagnostics** (the desktop app does not install the `tandem` command). From a terminal, if you installed via npm:

```bash
tandem doctor
```

Either way, look for the push line. `No real-time push consumer attached` means nothing is listening — that's the whole problem.

**First, check which kind of session this is.** Sessions Tandem starts for you — including restarts from the status bar or the command palette's **Relaunch Claude in this folder** — are woken directly by Tandem and use none of the three below. If that is the session that isn't reacting, nothing here is the fix; the problem is elsewhere. Everything that follows is about a session you started yourself by typing `claude`.

**Fix it** — three setup routes; choose one setup route where possible.

*The quickest, where it is available:* **ask Claude to watch for updates.** It needs nothing installed, but it does need a Claude Code that offers a `Monitor` tool — enabled per account, and on Bedrock, Vertex or Foundry, or with telemetry or nonessential traffic turned off, it also needs Claude Code 2.1.310 or later; on Windows it also wants Git Bash. Your own permission rules count too: a Claude Code permission rule that denies every Bash command (`Bash` or `Bash(*)`) removes the tool, and one that asks about every Bash command makes Claude Code prompt you each time the watch starts, which can be every 30 minutes (until you answer, Claude isn't woken); `/permissions` in Claude Code lists them. The Tandem plugin and the [channel shim](glossary.md#channel-shim), both further down, need neither the Monitor tool nor Git Bash, and those rules don't affect them. Tandem's bundled skill tells Claude how to open a watch on Tandem's [wake stream](glossary.md#wake-watch), which wakes it whenever you comment or send a message. No install, no flag, and it lasts only for that session. If Claude says it cannot, check that the session actually has Tandem's MCP tools (`/mcp` lists them), that your Claude Code offers a `Monitor` tool, and that Tandem reports a `wakeUrl` — `tandem_status`, `tandem_open` and `tandem_scratchpad` all return one, the watch has nothing to attach to without it, and stdio-mode Tandem reports none. The current bundled skill tells a hand-started session to try once on the first response carrying one, and to re-arm that same watch when Claude Code ends it at its 30-minute deadline. Asking directly is recovery if that attempt was skipped or the watch ended, for example after Tandem restarted. It is not a subscriber-count override.

*Or* install the Tandem plugin, whose [wake](glossary.md#plugin-wake) needs no flag — every `claude` you start afterwards picks it up (`claude plugin list` to check whether you already have it). It starts listening after Claude's first successful use of a Tandem tool in a session, so ask for Tandem by name; if you have been chatting about something else, it is not listening yet. It needs Claude Code 2.1.333 or newer. If it is installed and nothing happens, see [The plugin doesn't wake Claude](#the-plugin-doesnt-wake-claude).

*Or* register the channel shim and start Claude Code with the channel flag:

```bash
tandem setup --apply --with-channel-shim
claude --dangerously-load-development-channels server:tandem-channel
```

Both halves are needed. The shim is **not registered by default** — so on a fresh setup the flag alone names a server that is not in your config. (If you configured it before that changed, your existing entry is untouched and the flag alone is still enough.) The flag has to be on every session: it is not remembered, and it only works in an interactive session, so it does nothing in `claude -p`. There is also no way to make it unnecessary — Claude Code's channel allowlist covers plugins only, and `tandem-channel` is a plain MCP server, so no listing exists that Tandem could apply for. The desktop app does not install the `tandem` command, so if you have only the desktop app, install the npm package first (`npm install -g tandem-editor`, which needs Node.js 22.12.0 or newer) rather than running the setup once through `npx`: the shim entry records the path the setup ran from, and npm can clear its `npx` cache.

**Avoid configuring more than one route.** Each can deliver independently. Note that `No real-time push consumer attached` cannot tell you which one is missing — they all attach to the same stream — so pick the one you meant to be using. Plugin sessions are the exception you cannot always prevent: first use can start both the plugin's wake and a built-in watch automatically.

One combination can arise without you enabling anything twice, and may make Claude wake twice for one comment. Nothing is lost and no reply is duplicated: the inbox de-duplicates, so the cost is a wasted turn.

- **The plugin plus a self-armed watch.** A plugin-only or double-installed session whose Claude Code offers the built-in Monitor can start both automatically on first use: the plugin starts listening after the first Tandem tool call, and the skill tells Claude to arm its built-in watch. The plugin's message says who sent it ("Automatic message from the Tandem plugin"), and the skill tells Claude to stop its own watch with `TaskStop` when it sees one, so the overlap ends after the first wake. If wakes keep arriving twice, ask Claude to stop its watch. A plugin from before Tandem 1.3 declares two monitors, which can also overlap each other; update it.

**Meanwhile, nothing is lost.** Your message is saved and Claude sees it the next time it calls `tandem_checkInbox`. If Claude is mid-task, asking it to "check your inbox" surfaces everything immediately.

**None of the three applies to Claude Desktop**, and it is the one case where there is nothing to configure. All of them are Claude Code mechanisms: the channel shim is a node subprocess Claude Code spawns, the plugin's wake runs inside Claude Code, and the self-armed watch uses a Claude Code tool. For a Claude Desktop target the setup wizard writes an MCP entry and nothing else — deliberately — and its Done screen now says so on that target's row rather than leaving you to find out by being ignored. Push there does not fail; it does not exist. Nothing is lost either way: as above, your comments and messages are saved and Claude Desktop sees them the next time it calls `tandem_checkInbox`, so asking it to "check your inbox" is the workflow rather than a workaround (#1299).

**One caveat `tandem doctor` cannot resolve for you.** If a consumer *is* attached, that proves events reach the shim — not that Claude sees them. A session started without the flag still runs a channel shim that receives every event and discards it, because whether the channel is honored is decided inside Claude Code and never reported back. If push looks attached and Claude still isn't reacting, start the session with the flag explicitly rather than assuming the config alone is enough.

Related: [Channel shim fails to start](#channel-shim-fails-to-start), [`claude plugin install` fails with "unsafe location"](#claude-plugin-install-fails-command-git-not-found-or-is-in-an-unsafe-location-current-directory), [`claude plugin install` fails to clone](#claude-plugin-install-fails-to-clone-ssh-vs-https), [Plugin monitor exit 127](#plugin-monitor-reports-script-failed-exit-127), [Stale global `tandem-editor`](#stale-global-tandem-editor-runs-instead-of-the-current-one).

## Tandem's Claude didn't say hello

On a first run (and once on the first run of v1.0) [Tandem's own Claude](glossary.md#tandems-claude) greets you in the chat panel after setup. If nothing arrives within about a minute, the chat panel says **Tandem's Claude hasn't said hello**. The usual causes:

- **Claude Code isn't signed in.** Tandem's Claude is Claude Code running in the background, and it can't answer until you sign in. Open a terminal, run `claude` and sign in, then click the note's button (**Check Claude sign-in** or **Restart Tandem's Claude**).
- **It isn't allowed to use Tandem's tools.** It runs without a window, so it cannot ask you to approve a tool the way an interactive session does. Tandem pre-approves its reading, commenting and chat tools and starts it in Claude Code's auto mode, so this should be rare; a tool it still isn't allowed to use is refused. If it can chat but not edit, see [Claude can comment but not edit](#claude-can-comment-but-not-edit). Otherwise, open a terminal in the same folder, run `claude`, ask it to use one of Tandem's tools (for example "check the Tandem inbox"), and choose to always allow Tandem's tools. Then click **Restart Tandem's Claude**.
- **Chat is set to a local model.** While it is, Tandem does not start its own Claude, so there is no hello. Set **Who answers your chat** back to **Connected assistant** in Settings → Models & chat.
- **Your Claude Code is older than auto mode.** Tandem starts its Claude with `--permission-mode auto`, which a Claude Code release from before auto mode existed refuses, so Tandem's Claude never starts. Update Claude Code (`claude update`), then click **Restart Tandem's Claude**. A Claude you start yourself in a terminal is unaffected.

If Claude wasn't signed in, the hello is tried again on the start after you sign in. Otherwise it is sent once and not repeated: after a tool-permission fix Claude works normally but does not say hello again, which is expected. In Solo mode it waits: Tandem's Claude only speaks when spoken to there, so the hello comes on the first start after you switch to Tandem mode.

## Claude can comment but not edit

Tandem's Claude reads, comments and chats, but asked to open, edit or save something it says it couldn't. **Settings → AI Assistant → Tandem's Claude** then says that Claude Code's safety check isn't available.

Nobody is there to approve what Tandem's Claude does, so Claude Code checks those actions itself. When it has no check to run, it refuses them. The usual causes:

- **Telemetry or feature flags are turned off**, for example with `DISABLE_TELEMETRY` or `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` in your environment or Claude Code's settings.
- **Claude Code goes through a gateway** that doesn't pass the check on.

What you can do, safest first:

1. **Remove the cause**, then restart Tandem's Claude.
2. **Leave it.** Claude can still suggest replacement text in a comment, and you accept it.
3. **Turn on Let it edit and save without the check**, in the same place in Settings. Claude then changes and saves documents that are open in Tandem without asking, and hidden instructions in a document could make it do that too. It still can't open files, so open them yourself. The option appears once the check has been missing.
4. **Set `CLAUDE_CODE_AUTO_MODE_SERVER=0`** for Claude Code, which brings back its older check. Claude Code's documentation says that versions 2.1.345 and later stop reading it on 2027-02-16. Tandem doesn't set it for you.

If Settings says instead that the check **gave no answer**, that was one moment and not a setting. Ask Claude again.

A Claude you start yourself in a terminal asks you instead, so none of this applies to it.

## Tandem's Claude stopped because of a different account

Claude Code notices when the account or API key it uses is not the one a conversation began with, and sends nothing. Tandem's Claude then stays stopped until you choose, under **Settings → AI Assistant → Tandem's Claude** or, with no document open, on the start screen:

- **Carry on with this conversation** sends the earlier conversation to the account Claude Code uses now.
- **Start a fresh conversation** leaves the earlier one behind. Your documents, comments and chat stay.

Tandem asks at each switch. To avoid the question, switch Claude Code back to the first account, then carry on.

## Claude Code wouldn't start

Tandem says this when Claude Code itself refused, several times in a row. Your conversation is kept. Settings, and the start screen when no document is open, say what they can about the cause: an old version, a sign-in, a setting that isn't valid, your organization's rules, or another Claude Code holding the conversation.

Open a terminal, run `claude`, and follow what it says. Then click **Try again**. In the desktop app, `tandem.log` has the reason Claude Code gave, on a line starting `[Launcher] Claude Code refused to start`.

## A local model doesn't answer

Local models are set up in **Settings → Models & chat**; the [user guide](user-guide.md#local-models) covers the setup. When one can't answer, Tandem says why, in a notice, in the chat or in the add-model window. Find the message you saw:

| Message (start) | What it means | What to do |
|---|---|---|
| "Your saved local models did not answer, because none of them was marked Default." | More than one local model is On and none is marked Default, so Tandem won't guess. | Mark one as **Default** in Settings → Models & chat. |
| "Your local model did not answer, because its Endpoint was not accepted." | The Endpoint is not a plain `http://` address on this computer (`127.0.0.1`, `localhost` or `[::1]`) or a numeric private LAN IP (`10.x.x.x`, `172.16–31.x.x`, `192.168.x.x`, or `[fc00::]`/`[fd00::]`), with no user name or password. Hostnames and `.local` names are not accepted. | Edit the model's Endpoint, for example `http://127.0.0.1:11434` (same computer) or `http://192.168.1.50:11434` (LAN server). |
| "The Endpoint must start with http:// and name this computer…" or "The Endpoint is not a complete address." | The add-model window won't save that address, for the same reason. | Fix the address, including the port number (use a numeric private IP for LAN servers). |
| "Your local model did not answer, because it had no Endpoint saved." | The model has no Endpoint. | Edit the model and add one. |
| "No local model could answer this message." | Chat is set to a local model, but none is On and marked Default. | Add or turn on a local model and mark it Default, or set **Who answers your chat** back to **Connected assistant** and send the message again. |
| "The local model could not answer this message, because no document was open for it." | A local model works on the open document. | Open the document, then send the message again. |
| "Tandem's request to your local model's server did not complete." | Nothing answered at the Endpoint: usually the model server isn't running, a LAN server is only bound to `127.0.0.1` / blocked by a firewall, or (on macOS 15+) Local Network permission was denied. | Start the server (Ollama, LM Studio, llama.cpp…), then check the Endpoint. For a LAN Ollama server, make sure it is started with `OLLAMA_HOST=0.0.0.0` and the port is allowed through the host's firewall. On macOS 15+, also check **System Settings → Privacy & Security → Local Network** and make sure **Tandem** is allowed. With the npm install there is no Tandem entry: started from Apple's Terminal it needs no permission, and started from another terminal app, look for that app instead. |
| "Your local model's server could not find the model or address Tandem asked for." | The Model ID or the Endpoint's path is wrong, or the model isn't downloaded. | Check the model is downloaded, then check its Model ID and Endpoint. |
| "Your local model's server refused Tandem's request." | Usually a model that can't call tools. Tandem needs tool calling. | Use a model that supports tool calling, or set chat back to **Connected assistant**. |
| "Your local model's server refused access to Tandem." | The server wants an API key, and none is saved for this model or the saved one is wrong. | Open the model in **Settings → Models & chat** and enter the server's API key, or turn the key requirement off in the server's own settings. |
| "Your local model's server reported an error" or "…sent a reply Tandem could not read." | The server failed, or what answered isn't the model server. | Read the server's own log; check the Endpoint is the server's address. |
| "Your local model's reply grew too large, so Tandem stopped it." | The reply passed Tandem's size limit. | Send the message again, or try another model. |
| "The local model stopped before finishing (it reached its step limit)" or "(it ran out of time)". | The model kept calling tools, or took too long. | Ask again, more narrowly, or try another model. |
| "The local model stopped without replying: it tried to comment on or change the document…" | Local models don't comment or edit in Solo mode, or when **Let local models comment and suggest changes** is off. | Ask for an answer in chat, or switch to Tandem mode and turn that setting on. |
| "Your local model produced no reply." | The model finished without writing anything. | Ask again, or try another model. |
| "Local-model settings can only be changed in Tandem's own window." | Settings → Models & chat was opened from a page Tandem doesn't count as its own window (for example `localhost` instead of `127.0.0.1`). | Open Tandem at the `http://127.0.0.1` address it printed, or use the desktop app. |

Where a run failed partway, any comments the local model already added stay. A chat message sent while chat was set to a local model is never handed to Claude afterwards, so after switching back to **Connected assistant**, send it again.

## Codex doesn't react to my comments

Tandem can wake an OpenAI Codex session you opened in a terminal, once that session is connected to Tandem. Check these in order:

1. **The switch.** Settings → AI Assistant → Codex → **Wake Codex when I comment, reply or chat**. Each wake starts a Codex turn, which uses your OpenAI plan.
2. **Codex has used Tandem since Tandem started.** Tandem learns which session to wake from its first tool call. Ask Codex to check Tandem once. When it can be woken, the Codex section says "One Codex session can be woken now."
3. **The comment is Codex's to answer.** In Solo only chat wakes it. A document another session holds, Tandem's own Claude included, goes to that session.
4. **Codex asks before it replies.** Add this to `~/.codex/config.toml`, after the Tandem entry, so a wake is not left waiting for your approval. Codex still asks before it changes your text:

   ```toml
   [mcp_servers.tandem.tools.tandem_comment]
   approval_mode = "approve"

   [mcp_servers.tandem.tools.tandem_annotationReply]
   approval_mode = "approve"

   [mcp_servers.tandem.tools.tandem_reply]
   approval_mode = "approve"

   [mcp_servers.tandem.tools.tandem_resolveAnnotation]
   approval_mode = "approve"

   [mcp_servers.tandem.tools.tandem_editAnnotation]
   approval_mode = "approve"
   ```

5. **Tandem can find Codex.** It looks on `PATH`, in `~/.local/bin`, and on macOS and Linux in Homebrew's folder and `/usr/local/bin`. If Codex is anywhere else (installed through nvm, for example), the desktop app may not see it: link it into `~/.local/bin`. Codex inside WSL can't be woken by Tandem on Windows. After three failed tries Tandem stops, and tries once more each time Codex uses a Tandem tool.

After `/new`, or after you close a Codex terminal, Codex keeps the old session running for about a minute. A comment in that minute can wake the old one.

## Channel shim fails to start

The `tandem-channel` entry spawns a subprocess. Most failures fall into two buckets:

- **`MODULE_NOT_FOUND`** with a production config (`node dist/channel/index.js`): the bundled channel shim is missing. For global installs, re-run `tandem setup --apply` after upgrading; absolute paths get rewritten to the current install. For source checkouts using a production-style config, run `npm run build`. The default dev config uses `npx tsx` and skips the build step entirely.
- **Timeouts** in the shim output:
  - `/api/events timed out after 10000ms` — initial SSE handshake never completed.
  - `SSE inactivity timeout` — connection accepted, then the server stopped sending events.
  - `/api/channel-reply timed out after 5000ms` — reply path stalled.

  All three mean the server accepted the connection but stopped responding on that path. Restart Tandem; the shim reports the timeout instead of hanging silently.

## `claude plugin install` fails: "Command 'git' not found or is in an unsafe location (current directory)"

Tandem's [install commands](../README.md#plugin-install) need no git since 1.3. If you see this
message, you probably typed the older `claude plugin marketplace add bloknayrb/tandem`, or a
marketplace added that way is being updated.

This message is misleading in the common case — you probably *do* have git.

Claude Code resolves bare-name tools through your PATH (confirmed for `git` and `npm`) and then
refuses any candidate whose resolved path sits **underneath your current working
directory**. It's an anti-PATH-hijack check: it exists so a `git.exe` dropped into a
project folder can't be picked up. But a per-user install puts git somewhere under your
home directory — `%LOCALAPPDATA%\Programs\Git\cmd` on Windows, `~/.local` or a version
manager's directory elsewhere — so launching `claude` from your home folder makes your own
legitimate git look unsafe.

**Fix — no admin rights needed.** Start Claude from any directory that isn't an ancestor of
the tool's install path. A project folder is the normal choice, and Claude Code already
recommends it for unrelated reasons:

```bash
cd ~/Documents/my-project
claude
```

Then retry the install. The same guard applies to `npm` and `npx`, so if a plugin's
commands fail with "not found" while you can run them yourself in the same shell, check
where you launched Claude from before anything else.

## The plugin doesn't wake Claude

The Tandem plugin is installed and its tools work, but Claude doesn't react when you comment or
write in Tandem. In the order worth checking:

1. **Claude has not used Tandem in this session yet**, or you ran `/clear` since. The plugin listens
   only after a Tandem tool has worked, so ask Claude to check the Tandem inbox once.
2. **Claude Code is older than 2.1.333.** Check with `claude --version`, and update with
   `claude update`. Versions from before Claude Code's mods were released may say at the start that
   the plugin's "hooks module did not load". The plugin's tools still work there.
3. **You pressed Esc.** Claude Code then lets no plugin start a turn until you write something.
4. **A proxy.** Claude Code sends the plugin's requests through `HTTP_PROXY` when it is set, even
   to this computer. Start it with `NO_PROXY=127.0.0.1` as well.
5. **Tandem is not at `http://127.0.0.1:3479`.** The plugin uses only that address.
6. **You haven't written in that session for 12 hours**, or Claude was woken 60 times within the last
   hour. Write something, or wait.
7. **Your organization turned plugins' hooks off** (`disableAllHooks` or `allowManagedHooksOnly` in
   Claude Code's settings).

Solo mode pushes only chat messages, and a document or chat message that belongs to another Claude
wakes that one. Your comments are never lost: Claude sees them at its next `tandem_checkInbox`.

## Plugin monitor reports "script failed (exit 127)"

**This is about a plugin from before Tandem 1.3.** Newer ones have no monitor. Update it with
`claude plugin marketplace update tandem-editor`, then `claude plugin update tandem@tandem-editor`
(this needs Claude Code 2.1.250 or newer), and restart Claude Code.

Exit 127 is command-not-found. That plugin's monitor runs
`npx -y tandem-editor@<version> monitor`, so this fires when `npx` isn't resolvable from
the plugin host.

**Why it happens, and why it isn't about your shell.** Claude Code spawns a monitor through
a shell with an environment it builds itself (`shell: true`, read out of `claude` v2.1.223).
On macOS and Linux that is `/bin/sh -c` — **non-login and non-interactive**, so it never
sources `~/.zshrc`, `~/.zprofile` or `~/.bashrc`. PATH comes entirely from the environment
Claude Code itself was started with. Launch Claude from a terminal and it inherits your
shell's PATH; launch it from Spotlight, the Dock, or another GUI surface and it inherits the
OS default (on macOS, roughly `/usr/bin:/bin:/usr/sbin:/sbin`), which contains no Node.

A useful tell: if `claude` itself lives somewhere like `~/.local/bin` and isn't on your PATH
either, you are looking at the same cause.

**Nothing is lost.** This only disables *push*. Your edits, comments and chat still reach
Claude on its next `tandem_checkInbox`.

**If you can't update the plugin**, in order of preference:

1. **Start Claude Code from a terminal** rather than a GUI launcher. It then inherits the
   PATH your shell already has, and `npx` resolves.
2. **Put Node on the PATH Claude Code inherits.** On macOS that means the environment the
   GUI launcher provides, not your shell profile — `launchctl setenv PATH …` or a Node
   installed under `/usr/local/bin`.
3. **Remove the plugin** (`claude plugin uninstall tandem@tandem-editor`). Claude Code
   exposes no per-monitor disable, so this is the only way to stop the message — and it
   also removes the Tandem skill the plugin ships.

That plugin's MCP entries use `npx` too, so on a machine where the monitor cannot start they
are not working either: see [Plugin tools missing: Node.js not found](#plugin-tools-missing-nodejs-not-found),
which also covers a machine with no Node.js at all.

The entries Tandem's *own* setup writes are a different story — those no longer
go through `npx` at all; see [the Claude Desktop section](#failed-to-spawn-process-no-such-file-or-directory-claude-desktop).

## Plugin tools missing: Node.js not found

You installed the Tandem plugin (`claude plugin install tandem@tandem-editor`), Tandem is
running (its editor opens and `http://127.0.0.1:3479/health` answers), but Claude Code has no
`tandem_*` tools. Claude may wrongly tell you Tandem isn't running.

**Cause:** the plugin's two servers (`tandem` and `tandem-channel`) run with `node`, so it needs
Node.js 22.12.0 or newer on the PATH Claude Code was started with. A plugin from before Tandem 1.3
starts them through `npx -y tandem-editor@<version> …` instead, which also needs npm and its
registry. Two ways to lack Node:

- **No Node.js at all.** The desktop app ships its own Node, but it is not on a PATH Claude
  Code can reach, and the desktop app does not install a `tandem` command either. With only
  the desktop app installed, the plugin cannot start.
- **Node.js installed, but not on that PATH.** A Claude Code launched from a desktop icon,
  the Dock or Spotlight never reads your shell profile, so a Node installed through nvm or a
  profile-only PATH entry is invisible to it. See [the exit-127 section](#plugin-monitor-reports-script-failed-exit-127).

**What you see:**

- In Claude Code's `/mcp` list, the plugin's `tandem` server (listed under "Plugin MCPs" since
  Claude Code 2.1.330) failed. Claude Code 2.1.326 and later show why on the server's page, for
  example `Failed to spawn process: No such file or directory`. Older versions may show the real
  error only on the first failure, and after that only that the connection was skipped because
  of a recent cached failure.
- With a plugin from before Tandem 1.3, once Claude uses the Tandem skill, its monitor reports `script failed (exit 127)` with
  `npx: command not found` on macOS and Linux, or `'npx' is not recognized as an internal or
  external command` on Windows.

**Fixes:**

1. **Install Node.js 22.12.0 or newer**, then start Claude Code again from a new terminal
   window, so it picks up the new PATH. If Node is already there and a plugin from before Tandem
   1.3 still fails, `npx` may be unable to download `tandem-editor` (offline, or a proxy or
   firewall blocking the npm registry): update the plugin.
2. **Desktop app only, and you'd rather not install Node:** remove the plugin
   (`claude plugin uninstall tandem@tandem-editor`), then connect Claude Code through Tandem's
   **Settings → AI Assistant**. Restart Claude Code. Real-time updates then come from the
   [built-in Monitor watch](../README.md#real-time-updates) where your Claude Code offers one.

## `Failed to spawn process: No such file or directory` (Claude Desktop)

Claude Desktop's MCP log (`~/Library/Logs/Claude/mcp-server-tandem.log` on macOS,
`%APPDATA%\Claude\logs\` on Windows) shows something like:

```
[tandem] [info] Using MCP server command: npx with path: { metadata: { paths: [ … ] } }
Failed to spawn process: No such file or directory
[tandem] [error] Server disconnected.
```

**Same cause as the exit-127 section above**, different symptom. An MCP `command` with no
path separator is resolved through the *client's* PATH at spawn time. A GUI-launched client
never reads your shell profile, so on macOS it gets roughly `/usr/bin:/bin:/usr/sbin:/sbin`
— no Homebrew, no nvm, no `~/.local/bin`, and therefore no Node. `npx` is not found, the
transport dies before it can even handshake, and nothing appears in Tandem's own logs
because Tandem's server was never contacted.

The `paths` array in that log line is the whole diagnosis: if it contains no directory with
a `node` in it, this is what you are looking at.

**Entries Tandem manages are fixed.** `tandem setup --apply` (and the desktop app's
integration wizard) now write an absolute Node binary and an absolute script path, so no
PATH lookup happens at all. In the desktop app that Node is Tandem's own bundled copy,
which means the entry works on a machine with no Node installed whatsoever.

**A Claude Desktop entry now repairs itself on the next start.** If your `tandem` entry
still runs the bare `npx`, Tandem converges it onto the absolute pair the next time it
starts — no wizard run, no CLI, nothing to type. Three things have to hold, and Tandem
stays silent and changes nothing if any of them does not: it must be the **Claude Desktop**
entry (the one in `~/.claude.json` is left alone, because Tandem never wrote it and there a
bare `npx` usually works), its `env` must contain only the two keys Tandem writes, and the
bundled bridge must live somewhere durable. **You still have to restart Claude Desktop
afterwards** — and because nothing you did triggered the repair, that step is easy to miss.
`tandem doctor` says whether it happened.

**Everything else is not rewritten until something rewrites it**, so an install that was
already broken stays broken across an upgrade. Pick up the change whichever way suits how
you installed Tandem:

- **Desktop app** — open **Settings → AI Assistant** and run the integration wizard. This is
  the only route if you installed the `.dmg`/`.msi`/`.AppImage` and never ran
  `npm i -g tandem-editor`: the desktop bundle ships no `tandem` command, so the CLI below
  does not exist on your machine.
- **npm install** — `tandem setup --apply` from a terminal.

Then **restart Claude Desktop** — it does not reload MCP config while running, so until you
do, a repaired entry changes nothing you can observe. Your previous config is backed up
first. `tandem doctor` reports the state of this entry, including whether it has gone stale,
and phrases its own remedy for whichever of the two installs you have. It also says when the
entry is one an older Tandem wrote in a shape this version would write differently, and names
what differs: the `transport` (an `npx` entry where this version writes its own Node and
bridge, or a direct-HTTP entry), or the `npx-version` (an `npx` entry pinned to an older
release, or not pinned at all). It only reports this. Run the wizard or `tandem setup --apply`
to replace the entry; for an `npx` entry where this version can write its own Node and bridge,
the next Tandem start may also switch it on its own. An entry you edited by hand is not reported
this way.

The editor says so too, once per Tandem version: a **Review setup** notice names Claude Desktop
or Claude Code when one of them holds such an entry, and its button opens the setup wizard, where
**Apply** replaces it. The notice waits until Tandem has finished its own start-up repair of these
entries, and does not appear in a window where you have already opened the wizard (the next start
of Tandem checks again). Once shown, it is not shown again for that version. It names only apps whose entry is one Tandem
wrote: an app whose entry you edited by hand, an `npx` entry for Tandem in `~/.claude.json` (which
Tandem never writes), and an app you turned off in the wizard are not named, and `tandem doctor`
still reports them. **Apply** rewrites every app left ticked in the wizard, so untick one whose
entry you want kept as it is.

**If Tandem is running from `~/Downloads` on macOS, fix that first.** A quarantined `.app`
launched from outside `/Applications` runs under App Translocation — a randomized read-only
mount that is gone on the next launch — so Tandem refuses to record a path from it and falls
back to `npx` every time, no matter how often you re-run the wizard. Move `Tandem.app` to
your Applications folder and reopen it. `tandem doctor` names this explicitly.

**Entries Tandem does not manage still use `npx`**, and cannot be fixed this way — a static
manifest cannot carry a path that only makes sense on one machine:

- the **Tandem plugin** from before Tandem 1.3 (see the previous section),
- the **Cowork** guest registry, where a host path would be meaningless anyway. (Only v0.28.0 and earlier wrote entries there; that [setup is removed](glossary.md#cowork-setup).)

For those, the remedies are the same as the exit-127 section: start the client from a
terminal, or put Node on the PATH the GUI launcher provides.

### Why "just use the full path to npx" does not work

It is the obvious hand-fix and it fails for the same reason the bare name does. `npx` is not
a binary — it is a symlink to `npm/bin/npx-cli.js`, whose first line is
`#!/usr/bin/env node`. Naming it by absolute path still makes the kernel run `env`, which
searches **the client's PATH** for `node`:

```console
$ env -i PATH=/usr/bin:/bin /opt/homebrew/bin/npx --version
/usr/bin/env: 'node': No such file or directory
```

If you are hand-editing a plugin or Cowork entry, point it at an absolute **node** plus an
absolute script instead — that is exactly what `tandem setup --apply` now writes for the
entries it owns:

```json
"command": "/opt/homebrew/bin/node",
"args": ["/usr/local/lib/node_modules/tandem-editor/dist/stdio-bridge/index.js"]
```

(`npm root -g` prints the directory to use, and `which node` the interpreter.)

## `claude plugin install` fails to clone (SSH vs HTTPS)

This is about plugins from before Tandem 1.3, and about a marketplace added as `bloknayrb/tandem`. The current [install commands](../README.md#plugin-install) use no git, so with neither set up yet, use those instead.

Claude Code clones GitHub-hosted plugins over SSH (`git@github.com:…`) by default. If you haven't added an SSH key to your GitHub account, the clone fails with a permission/authentication error even though the repo is public and reachable over HTTPS in a browser.

Two workarounds:

- **Add an SSH key** to your GitHub account ([GitHub's guide](https://docs.github.com/en/authentication/connecting-to-github-with-ssh)), then retry the install.
- **Rewrite SSH clones to HTTPS** globally, so no key is needed:

  ```bash
  git config --global url."https://github.com/".insteadOf git@github.com:
  ```

  This makes git transparently use `https://github.com/…` for any `git@github.com:…` URL. Retry the plugin install afterward.

## Stale global `tandem-editor` runs instead of the current one

Symptoms: after upgrading, Claude Code or Claude Desktop reports "Server disconnected" / "Could not attach," or Tandem behaves like an older build.

Cause: a config entry that starts Tandem with a bare `npx -y tandem-editor …`, with no version. For a bare name `npm exec` reuses any `tandem-editor` you installed globally (`npm install -g tandem-editor`), however old (#1177, [ADR context](decisions.md)). An entry that names an exact version (`tandem-editor@<version>`), as those Tandem has written since 0.15 do, runs that version whatever is installed globally.

Fix — remove the stale global so `npx` fetches a current one:

```bash
npm uninstall -g tandem-editor
```

(If you deliberately run a global CLI, upgrade it to match instead: `npm install -g tandem-editor@latest`.) Confirm with `tandem doctor`, which warns when a shadowing global is present.

## Editor shows "Server unavailable" or "We've lost the connection to the Tandem server"

The editor connects to the Hocuspocus WebSocket on `:3478`. When it can't, you see one of two messages:

- **With no document open**, the empty editor shows **Server unavailable** ("Tandem can't reach its sync server…") with **Retry** and **Open settings** buttons. It appears after 3 seconds without a connection.
- **Whether or not a document is open**, a banner says **We've lost the connection to the Tandem server** with a **Retry now** button. It waits longer before appearing, 30 seconds by default, so a brief hiccup doesn't interrupt you. You can change the wait (5 to 120 seconds) under **Settings → Server → Advanced settings → Show a connection warning after**.

Either way, the server isn't running or isn't reachable:

- Desktop app: relaunch (the sidecar may have crashed; check the system tray or activity monitor).
- npm install: run `tandem` in a terminal and watch for startup errors on stderr.
- Source checkout: `npm run dev:standalone` (or `npm run dev:server` if you want backend only).

By the time either message shows, the connection has been down for a while, so it's a real failure, not a transient retry.

## Empty editor with no document

On first run, `sample/welcome.md` auto-opens. On upgrades, `CHANGELOG.md` opens ([read-only](glossary.md#read-only-document)). If you've cleared session state, deleted the sample file, or set `TANDEM_NO_SAMPLE=1`, the editor starts empty.

Press `Ctrl+O`, click the arrow beside the **+** in the tab bar, drop a file onto the editor, or ask your AI to open one (`"open notes.md in tandem"`).

## A link in the document won't open

Clicking a link used to do nothing at all when Tandem refused it. It now says why, as a notification — and three of the refusals are raised as errors rather than warnings, because they indicate a hostile link rather than a mistyped one.

Plain relative paths render and open normally: `[spec](docs/spec.md)` works, as does `./docs/spec.md`, a path with a query string, and a path mixing `/` and `\`. What stays refused is anything that would resolve outside the document's own folder, or a network (UNC) path — resolving one of those on Windows opens a connection and performs an authentication handshake, so it is refused before any filesystem call happens.

Both of the gaps this section used to list are now addressed. A **middle-click** goes through the same check a left-click does, and a pasted or imported **image source** is screened for the same hostile characters a pasted link is. The middle-click route has been checked on Windows, where it turned out never to have been reachable; macOS and Linux are still untested, which is why `docs/security.md` lists #1420 as fixed but not verified there.

A link Tandem will not treat as safe also no longer *looks* clickable: it stays in the text, struck through and greyed, and does nothing when you click it. That covers network (UNC) paths, `tel:`/`sms:`/`xmpp:`-style links, and anything handing the address to an operating-system handler. **These refusals are silent** — the notification described above only fires for a link that is still live and then refused on click, so if a link is struck through, the strike-through is the whole explanation.

## Double-clicking a file does nothing

If Tandem is your registered handler and you open a file it can't accept — an unsupported type, a path that no longer exists, or a folder — it now tells you so. Older builds sat on the welcome document with no message and recorded the reason only in the log.

Tandem opens `.md`, `.markdown`, `.txt`, `.html`, `.htm` and Portable Markdown (`.pmd`). The desktop installer registers Tandem for `.md`, `.markdown`, `.txt` and `.html` only, so double-clicking an `.htm` or `.pmd` file opens it in your default program instead; use **Open with** and choose Tandem, or open it from inside Tandem. (`.pmd` is not registered because other programs use the same extension.) Word (`.docx`) files aren't supported and are refused with a message saying so; save a copy from Word as Plain Text (`.txt`) to edit it, or as Web Page (`.html`) to review it read-only, instead. Both routes a file can arrive by — the command line on Windows and Linux, an Apple Event on macOS — now run the same checks, so a file accepted one way is no longer silently dropped the other. If the refusal happens before the window exists, the message is held and shown once the window is ready.

## Settings say they are read-only

If the Settings window shows **"Some preferences were saved by a newer Tandem. Those controls are read-only here."**, a newer Tandem saved your settings and you are now running an older one, for example after going back to a previous version. Tandem leaves those settings exactly as they are, so the newer version still finds them intact, and greys out the controls rather than overwriting them. Update to the current version and the settings become editable again.

## "Tandem may not have finished updating"

This banner appears in the desktop app when an update was being installed but Tandem came back on the previous version. Click **Check for updates** in the banner to try again. Without that click, Tandem does not offer the same update again for several hours. If it keeps failing, see [Reading server logs](#reading-server-logs) and [Sharing diagnostics](#sharing-diagnostics) to report it.

## Tandem needs a newer macOS

From version 1.3, the desktop app needs **macOS 13.5 (Ventura) or later**, because the Node.js it ships with does. On an older Mac, use [Tandem 1.2.1](https://github.com/bloknayrb/tandem/releases/tag/v1.2.1), the last version that runs there. If your Mac can take a newer macOS, updating macOS also fixes it.

- **You have Tandem 1.1 or 1.2.** Nothing breaks. Tandem keeps the version you have, and **Check for Updates** says "Update Needs a Newer macOS".
- **You have Tandem 1.0 or older, and it offers you 1.3 or later.** Don't install it: those versions can't tell that your Mac is too old, and macOS then refuses to open the updated app. Install 1.2.1 by hand first.
- **You already installed it and Tandem won't open.** Download the 1.2.1 `.dmg` from the link above and drag Tandem to Applications, replacing the copy there. Your documents, settings and licence are stored outside the app and are not touched.

## Tandem doesn't start on a new Linux version

Version 1.6.1 and older installed on Ubuntu 26.10, Fedora 45, and Arch, and then didn't open. Started from a terminal, they said `libssl.so.3` or `libxdo.so.3: cannot open shared object file`. Those systems replaced the libraries that Tandem used. Newer versions don't need them.

Download the newest `.deb`, `.rpm`, or AppImage from the [releases page](https://github.com/bloknayrb/tandem/releases/latest) and install it over the old one. An update from inside Tandem isn't possible when it doesn't open. Your documents and settings are not affected.

On openSUSE, the `.rpm` of 1.6.1 and older couldn't be installed ("nothing provides `libatomic`"). Newer ones can.

## A Linux update stops on `libatomic`

From version 1.3, the `.deb` and `.rpm` packages need one more system library, `libatomic`. Most desktops already have it. If yours doesn't, an update from inside Tandem can fail, because that route can't download missing packages. Your documents are not affected.

- **Ubuntu or Debian:** run `sudo apt --fix-broken install`. It installs the library and finishes the update.
- **Fedora:** run `sudo dnf install libatomic`, then update Tandem again.

The AppImage includes the library and needs nothing.

## Reset session state

Sessions live in `{APP_DATA_DIR}/sessions/`, with one file per opened document plus a `__tandem_ctrl__.json` for cross-document state (chat history, Solo/Tandem mode). The desktop app and the npm install keep separate folders, so reset the one you use. To find the directory per OS:

| OS | npm install | Desktop app |
|---|---|---|
| Windows | `%LOCALAPPDATA%\tandem\Data\sessions\` | `%APPDATA%\com.tandem.editor\sessions\` |
| macOS | `~/Library/Application Support/tandem/sessions/` | `~/Library/Application Support/com.tandem.editor/sessions/` |
| Linux | `$XDG_DATA_HOME/tandem/sessions/` (defaults to `~/.local/share/tandem/sessions/`) | `$XDG_DATA_HOME/com.tandem.editor/sessions/` (defaults to `~/.local/share/com.tandem.editor/sessions/`) |

[data-locations.md](data-locations.md#app-data-directory) lists everything else Tandem keeps in these folders.

To reset all session state cleanly:

1. Quit Tandem (close the desktop app or stop the `tandem` process).
2. Delete the `sessions/` directory.
3. Restart Tandem.

To reset only chat history without losing per-document state, delete just `__tandem_ctrl__.json`.

Durable annotations live in a separate `annotations/` directory alongside `sessions/`. Corrupted annotation files are quarantined automatically (renamed to `<name>.json.corrupt.<timestamp>`) instead of being deleted, so you can recover them by hand if needed. Nothing reads them back or deletes them. `tandem doctor`, run in your own terminal, lists each set-aside file by its full path next to the live file it belongs to; [Recovering annotations Tandem set aside](#recovering-annotations-tandem-set-aside) explains how to recover one by hand.

### "Tandem couldn't load the saved comments of ..."

Another program, such as a virus scanner, a backup, or a sync client, was holding the document's annotation file when you opened the document, or Tandem isn't allowed to read it, or it couldn't set a damaged one aside. Tandem doesn't write to that file while this lasts, so whatever was in it still is. Comments you add meanwhile are not saved, and the document can't be renamed.

Close the document and open it again. If the message comes back, close the program that holds the file, or check that your account can read and write the `annotations/` folder and that the disk isn't full. A damaged file, or one from a newer Tandem, is set aside once that works, as the next section describes.

## Recovering annotations Tandem set aside

When Tandem cannot safely load a document's annotation file, it moves the file aside instead of deleting it. These files sit in the `annotations/` folder next to `sessions/` (per-OS paths in [Reset session state](#reset-session-state)), beside the live `<hash>.json` they belong to:

| Name | What it is |
|---|---|
| `<hash>.json.corrupt.<ts>` | Quarantined: the file could not be parsed, failed the schema, or had no row this build could read. It may not be valid JSON. |
| `<hash>.json.future` | Parked: written by a newer Tandem than the one that opened it. |
| `<hash>.json.future.<ts>-<hex>` | An earlier park, archived when the same document was parked again. |
| `<hash>.json.partial.<hex>` | A copy of the file, without the document's own text, kept when some of its rows could not be read. The readable rows loaded; the rest exist only here. |

None of these files in `annotations/` is ever deleted, by Tandem or by its cleanup at startup. That is different from the `.corrupt.*` **session** files in `sessions/`, which are removed after 30 days ([A document will not open](#a-document-will-not-open--a-tab-did-not-come-back)). Nothing in Tandem reads them back, so the route is by hand, below.

**These files may hold your private notes.** Open them yourself, and do not ask an AI assistant to read them or to do these steps for you.

### Find the files

Run `tandem doctor` in your own terminal. Each warning about set-aside annotation files lists the files by full path, each beside the live `<hash>.json` it belongs to and whether that live file is `present` or `not present`. The list is capped at 50 files of each kind (the counts stay exact; open the folder for the rest), and a file whose name is not of the shape Tandem writes, or holds control or invisible characters, is counted but never printed. Doctor reads only the folder listing; it never opens these files. `tandem_diagnostics` and Copy diagnostics give only the counts.

If you use the desktop app and also have the npm install, point doctor at the desktop app's folder: `TANDEM_APP_DATA_DIR=<desktop app folder> tandem doctor` (in PowerShell, set `$env:TANDEM_APP_DATA_DIR` first). Without the npm install, open the `annotations/` folder in your file manager: a set-aside file belongs to the live file whose name is its own name cut just after the first `.json`, so `abc….json.future` belongs to `abc….json`.

The `<hash>` is not the document's name. To see which document a file belongs to, open it in a text editor and read `meta.filePath`. Open that document in Tandem first: if it has moved or been renamed since, its annotations now live under a different `<hash>.json`, and copying a file to the old name does nothing. Recover into the live file of the document's current path instead.

### Before you change anything

1. **Quit Tandem entirely**: the desktop app (use Quit from the tray or menu, not just closing the window), any `tandem` process, and any Tandem server Claude Code started. If you turned on start at login, do not log out and back in until you are done. While Tandem runs it writes each open document's annotations from memory, and that silently undoes a hand edit.
2. With the npm install, run `tandem doctor` again and check it reports **Annotation store lock: not held**. A lock that *points to dead PID* is fine too: a crash left it behind, and nothing is running. Only **held by live PID** means something is still running. Without the npm install, check in Activity Monitor (macOS), Task Manager (Windows) or your process list (Linux) that no Tandem process is left.
3. **Back up** the live `<hash>.json` (if there is one) and the set-aside file by copying both to a folder **outside** `annotations/`.

### Restore or merge

**Never rename or copy a set-aside file over a live `<hash>.json` that exists.** After a park or quarantine, Tandem may have written a new `<hash>.json` holding annotations made since, and overwriting it loses them.

**If doctor says the live file is `not present`:**

- `.future` or `.partial`: first update Tandem to a version at least as new as the one that wrote the file. Then copy (do not move) the set-aside file to `<hash>.json` in the same folder.
- `.corrupt`: copy it to `<hash>.json` only once it is valid JSON (see the check below). If it was quarantined because this build could not read it, it needs a newer Tandem too.

Then give the restored file the current time as its modified time. At startup Tandem deletes any `<hash>.json` not modified in the last 30 days, and most ways of copying (Finder, Explorer, `mv`, `cp -p`) keep the old time, so a restored file can vanish on the next start. On macOS or Linux run `touch <file>`; in PowerShell run `(Get-Item <file>).LastWriteTime = Get-Date`; or open the file in a text editor and save it.

**If the live file is `present`,** copy the rows you want into it by hand:

- **`.future`: do not merge into a live file written by an older Tandem.** That file is labelled with the older format, so when a newer Tandem opens it, it upgrades every row from the older format, rejects the rows that are already in the newer one, and quarantines the whole file. (An older Tandem would instead drop those rows on load.) Update Tandem first, open the document and make one edit so the live file is rewritten in the new format, quit again, and only then merge.
- **`.partial`**: it is a full copy, so most of its rows are already in the live file, possibly in a newer state. Take only the rows the live file does not have, and only on a Tandem new enough to read them.
- **`.corrupt`**: take only rows you recognise as missing.
- If the set-aside file's `meta` has no `keyIdentity` field, do not merge from it by hand: it predates the format where each row's `id` is its key. Restore it only into a `not present` slot.

When you merge:

- Copy each object into the live file's `annotations` array exactly as it is. Never invent or change a field, and never change `type`, `audience` or `author`: those decide what is private, and a note changed into a comment becomes visible to Claude. Never edit `rev` or anything under `meta`.
- Skip any `id` already in the live file's `annotations`.
- Skip any `id` in the live file's `tombstones`: you deleted that annotation after the set-aside file was written, and whether Tandem brings it back depends on revision numbers. Tombstones are dropped after 30 days, so an `id` missing from `tombstones` does not prove you never deleted it. **Merge only rows you recognise as missing**, or you may bring back annotations and notes you deleted.
- Copy a reply into `replies` only if its parent annotation is in the live file (after your merge) and its `id` is not already there. Remove any `answers`, `replyTo` and `settles` fields from each reply you copy.

### Check and restart

Check the edited file is still valid JSON before starting Tandem. With Node installed:

```
node -e "JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8'))" <file>
```

It prints nothing when the file is valid. If it prints an error, fix the file or put your backup back. Then start Tandem and open the document. An annotation whose text has changed since it was set aside may come back `degraded`, anchored to the wrong place or to a single point.

**On an older Tandem the same thing happens again.** A restored `.future` file is parked again the next time the document opens: the `.future` file already there is archived as `<hash>.json.future.<ts>-<hex>` and your restored `<hash>.json` becomes the new `<hash>.json.future`, so nothing is lost, but it does not load; merged `.partial` rows are dropped again; and a `.corrupt` file that failed because this build could not read it is quarantined again. Recover on a Tandem at least as new as the one that wrote the file.

## A document will not open / a tab did not come back

If a saved session file is corrupt, Tandem quarantines it instead of failing the open: the file is renamed to `<name>.json.corrupt.<timestamp>` in the sessions directory (per-OS paths above) and the document opens from disk (or from the surviving pre-upgrade session record when one exists). A warning toast appears only when the app was already running — tabs restored during startup have nothing connected yet to receive it, so a tab that comes back with disk content and no toast was most likely a quarantined session. The `.corrupt.<timestamp>` files are reclaimed automatically after 30 days; delete one sooner only if you are sure you do not need to inspect it.

**"… is too large to open: it would take … MB to keep in sync"** means the file is under the 16 MB file limit but its content would be too large for the editor to keep in sync (#1982). Files made of a very large number of short lines, list items or table cells take far more room than their size on disk. Split the file into smaller ones. **"The new version of … is too large to load"** means the file changed on disk (or you restored a backup, or reloaded) to something too large; the document keeps showing the previous version, and your next save is refused while the file on disk is newer. If the message says most of it is the document's editing history, close the tab and open the file again. A small file whose **unsaved session** has grown too large with editing history opens as saved on disk, and its unsaved edits are kept as a backup you can restore from Version history (#2621). **"… was not opened: Tandem's saved session for it holds unsaved edits …"** means that backup could not be written (usually a full or unwritable backup folder); the session is left in place, so free space and open the file again, or remove its session file (see [data locations](data-locations.md#app-data-directory), `sessions/`) to open the file as saved.

**"… so its last session was not reopened. Its unsaved edits were kept in a copy …"** means Tandem still held edits you never saved to a file that has since grown over 16 MB, been moved or deleted, or can't be read (#2619). The message gives the full path of the copy, an ordinary text file you can open in any editor. You are told once, and the copy is kept for 30 days. If the file can be opened again within that time, Tandem brings the edits back by itself.

**"This document came close to the largest size Tandem can keep in sync"** is a warning while you edit (#2618). That size counts editing history as well as text. Split the document into smaller files; if the file itself is under 16 MB, saving it, closing its tab and opening it again also helps, because that drops the history. Past the limit, a large paste, Replace all or AI edit is refused, and nothing is changed; typing still works, but changes may stop being saved. **"… was saved, but it is now over the 16 MB Tandem can open"** means the file is safe on disk, but split it before you close its tab, because Tandem won't open it again.

## Recovering a previous version of a document

Before Tandem's **first** write to a `.md`, `.txt` or `.pmd` file in a server run, it copies the file's current on-disk bytes to a backup folder. It also keeps your **unsaved edits** there when Claude reloads a document from disk, restores a backup over it, or closes it while it holds edits that hadn't been saved yet. The "file changed on disk" banner adds both sides: **Keep my edits** keeps the version on disk before your next save overwrites it, and **Reload from file** keeps your unsaved edits before it discards them. The editor tells you when that happens. If a save ever mangles your file, you want yesterday's version back, or you want those unsaved edits back, there are three ways to restore:

- **In the app:** open the command palette (Ctrl+Shift+P) and run "Version history: restore a backup…". It lists every backup of the document, newest first, labelled "Your unsaved edits" or "File on disk", and restores the one you pick; **Compare** on a row shows what is different between that backup and your document first. The document reloads in place; annotations are preserved. Any unsaved edits the document has are kept as a backup first, and the version on disk is copied before it is overwritten, so a restore made here can itself be undone from the same list. If the edits can't be kept (the backup folder is full or not writable), nothing is restored and the row offers **Restore anyway**, which discards them. When Claude has kept your edits, a banner above the document says so until you dismiss it; its **Version history** button opens the same list.
- **Ask Claude:** the `tandem_restoreBackup` MCP tool lists a document's snapshots (call it without `backup`) and restores any of them by name. Each one is labelled `disk` (the file as it was on disk) or `unsaved` (edits Claude's action discarded). When Claude's action keeps your edits, it tells Claude the backup's name, so you can simply ask for them back.
- **By hand:** with any file manager, no Tandem needed — see below.

Backups live in `{APP_DATA_DIR}/doc-backups/` (sibling of `sessions/` — same per-OS table as above). Each document gets a subfolder named by a hash of its path, containing:

- up to 3 timestamped copies of the file on disk, e.g. `thesis-20260609-141500-ab12cd34.md` (newest wins), plus one more while Tandem runs: the copy taken before its first write that run (and, during a restore, the copy being restored is never removed either),
- up to 3 copies of unsaved edits, named the same way with `-unsaved` before the extension, e.g. `thesis-20260609-142200-9f8e7d6c-unsaved.md`, and
- a `source.txt` recording the original file's full path, and
- once Claude has kept your edits, a `kept-unseen.json` listing the kept edits you have not been shown yet (what the "your edits were kept" banner reads). Deleting it only hides the banner; the edits stay in Version history.

To restore by hand: find the right subfolder (check `source.txt`, or sort by date and look at the filenames), then copy the snapshot over your document. Quit Tandem first — or close the document's tab — so the restored bytes aren't overwritten by an autosave of the old in-memory content. (The in-product paths above handle this for you: they reload the open document from the restored bytes, so no quit is needed.)

Notes:

- Backups of the file on disk are taken once per document per server run (and before every restore Claude makes), and skipped when nothing changed since the newest backup — so the folder stays small.
- If Tandem can't keep a backup of unsaved edits — the backup folder is full or can't be written — Claude's reload, restore or close is refused and nothing changes. Save the document first, then try again.
- Snapshots older than 30 days are cleaned up automatically at startup, and the whole folder is capped at 500 MB (backups pause with a notification if it fills).

## Reading server logs

Tandem writes all log output to **stderr**, never stdout. This is intentional: when the server runs in stdio MCP mode, stdout carries the MCP wire protocol — any extra writes corrupt the connection.

When troubleshooting:

- Desktop app: logs are written to a rotating `tandem.log` file — **Settings → Help & about → Open log folder** opens it directly. On disk it lives under the bundle identifier: `%LOCALAPPDATA%\com.tandem.editor\logs\` (Windows), `~/Library/Logs/com.tandem.editor/` (macOS), `~/.local/share/com.tandem.editor/logs/` (Linux).
- npm install: stderr prints to the terminal where you ran `tandem`. Redirect to a file with `tandem 2> tandem.log`. (No log file exists in this mode, so the Open log folder button doesn't appear.)
- Source checkout: `npm run dev:server` prints to the terminal.

If you ever see what looks like a normal log line on stdout, that's a bug — file it.

## Sharing diagnostics

When [filing an issue](https://github.com/bloknayrb/tandem/issues), attach a diagnostics report:

- **In the app:** **Settings → Help & about → Copy diagnostics** puts a plain-text report on the clipboard — version, the result of every health check (ports, `/health`, SSE, annotation store), and the machine facts a bug report otherwise costs a round trip to collect: platform, architecture, OS release and version, CPU model and core count, total memory, Node version, and in the browser distribution a short browser descriptor. The endpoint behind it only answers loopback callers.
- **Report a bug**, also in Settings, opens a GitHub issue with that block already filled into the body. It gathers the report only once your pointer or keyboard focus rests on the link briefly — collecting it is not an inert read — and the link still works, unfilled, if gathering fails.
- **From a terminal:** `tandem doctor` prints the same checks (plus the five source-checkout-only ones the button omits); `tandem doctor --json` emits a machine-readable report. Its output is **not** redacted: it keeps full paths, and it lists any [set-aside annotation files](#recovering-annotations-tandem-set-aside) by name. For an issue, attach Copy diagnostics instead, or read the doctor output and remove what you do not want public first.

> **Privacy note:** the report deliberately omits your machine name, username, home directory path, network interfaces, locale and timezone. Paths that do survive are collapsed — your home directory becomes `~` and Tandem's data directory `<app-data>` — including paths embedded in raw filesystem error messages. Process IDs and port numbers remain. It never contains auth tokens or document content. The `tandem_diagnostics` MCP tool is the exception and is *not* path-collapsed: it serves an agent that may need to act on the real path, and it does not feed an issue form.

## "TANDEM_BIND_HOST=… is not supported in this version"

The server refuses to start when `TANDEM_BIND_HOST` names anything but `127.0.0.1`, `localhost` or `::1`:

```
[tandem] TANDEM_BIND_HOST="0.0.0.0" is not supported in this version: Tandem listens on this computer only (ADR-056). Unset it, or set it to 127.0.0.1, localhost or ::1, and start again.
```

Listening on a LAN address is not in this version ([ADR-056](decisions.md#adr-056-the-non-loopback-bind-ships-dark)). The match is exact, so `LOCALHOST`, ` 127.0.0.1` with a stray space, or `127.0.0.2` are refused too. Unset the variable, and check your shell profile and any `.env` file for a leftover `export`. In stdio mode the same value is ignored with a one-line note instead, because that mode does not listen on it.

Don't port-forward around the refusal. A forwarded connection arrives from `127.0.0.1`, so it can look to Tandem like a program on your own computer: no token needed, and write access.

> **Note:** Since #2358, Tandem writes Claude Code's `tandem` entry as its stdio bridge, with the Bearer token in the entry's `env` (`TANDEM_AUTH_TOKEN`) rather than in a header. Claude Code CLI **≥ 2.1.141** redacts credential *headers* and URL secrets in `claude mcp get`/`list`, but whether it redacts an `env` value has not been checked, so treat that output as containing the token: redact it before pasting it anywhere. An older direct-HTTP entry still carries the token in its headers, which those versions redact and older CLIs print in plain text.

## Related

- [Troubleshooting and your data map](maps/troubleshooting-and-data.md): where Tandem keeps its files, how to remove them, and what it sends anywhere.
- [Connecting an AI map](maps/connecting-ai.md#when-it-doesnt-connect): the AI-connection problems gathered in one place, with the setup routes.
- [Data locations](data-locations.md): every folder, keychain entry and config entry Tandem writes, and a clean uninstall.
- [Configuration](configuration.md): the environment variables behind ports, tokens and the app-data folder.
- [CLI reference](cli.md#tandem-doctor): what `tandem doctor` checks and its exit codes.
- [User guide → Troubleshooting](user-guide.md#troubleshooting): the shorter, editor-side list.
- [Glossary](glossary.md#push-and-pull): push, pull and the routes that wake Claude, in plain language.
