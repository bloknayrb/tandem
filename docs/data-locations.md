# Where Tandem Keeps Its Data (and How to Remove All of It)

[Home](README.md) › [Troubleshooting and your data](maps/troubleshooting-and-data.md)

Tandem stores state in three kinds of places: its own [app-data directory](glossary.md#app-data-directory),
the OS keychain, and — because it registers itself as an [MCP server](glossary.md#mcp-server) — a few
entries inside *other programs'* config files. This page enumerates all of
them, what the uninstall scrub removes, and how to clean up manually.

Your documents are never moved: Tandem edits files where they live on disk.

## App data directory

**The desktop app and the npm install use SEPARATE directories** (#1787). They ship
on independent schedules, so sharing one root meant every downgrade hazard was
reachable with no downgrade.

npm install (`env-paths`):

| OS | Path |
| --- | --- |
| Windows | `%LOCALAPPDATA%\tandem\Data\` |
| macOS | `~/Library/Application Support/tandem/` |
| Linux | `$XDG_DATA_HOME/tandem/` (default `~/.local/share/tandem/`) |

Desktop app (Tauri `app_data_dir()`, under the `com.tandem.editor` identifier):

| OS | Path |
| --- | --- |
| Windows | `%APPDATA%\com.tandem.editor\` |
| macOS | `~/Library/Application Support/com.tandem.editor/` |
| Linux | `$XDG_DATA_HOME/com.tandem.editor/` (default `~/.local/share/com.tandem.editor/`) |

Each root carries an `owner.json` stamping which install claimed it; a directory one
flavor owns is **refused** by the other rather than shared. The first desktop launch
after this version **copies** the npm directory across, once, leaving the original
intact. "Once" is recorded in its own file, `npm-migration-complete` — not in
`owner.json` — so deleting the stamp hands the directory over without re-importing
anything. The copy excludes five things: `owner.json` itself (so an interrupted copy
retries instead of leaving a foreign stamp), `npm-migration-complete` (so a
half-finished copy can never read as finished), `annotations/store.lock` (a copied live
lock would make the new directory read-only for annotations forever), in-flight
`.tandem-tmp-*` atomic-write temporaries, and `auth-token` with the desktop app's own
`auth-token.stand-in` and `auth-token.in-keychain` and any `.auth-token-tmp-*` leftover
(their only readers derive the npm path directly — see the note under its row). If those
are all the npm directory holds, the copy is not recorded as done.

Two consequences worth knowing. The annotation-store lock is **per-flavor** now, so
running both flavors against the same document on different ports lets each write its
own durable envelope and neither sees the other's. And unsaved **[scratchpad](glossary.md#scratchpad) recovery
drafts** live in browser localStorage keyed by an install id derived from the app-data
root, so they do not survive the move. An open scratchpad's own session file does, so the
one-time loss is bounded to text that Tandem's server never received.

Inside either directory:

| Entry | What it holds |
| --- | --- |
| `sessions/` | Open-document session state (one JSON per document + the control room), used to restore your tabs on launch. A session not used for 30 days is deleted, unless it holds unsaved edits you haven't been told about; an empty `.told` file beside a session records when you were. With local models on (from v0.32.0), the control room's file also records which chat messages were sent while a local model answered chat, which were waiting for Claude when that began, and whether it is still going — message ids only, never text. The control room's file (open tabs and chat) is written within a few seconds of a change, and at shutdown. Its `closed/` folder holds one small file per file you closed that still has text in the AI's color or edits you have not finished reviewing: which lines had the color, as hashes and never as text, and, for up to 30 days, the text before and after each waiting edit. The colors go after a year. Old text and colors are removed when Tandem starts. To remove them yourself, use **Clear all…** under Saved sessions in the Open file dialog, or delete the folder while Tandem is closed. |
| `annotations/` | The durable annotation store (one JSON per document hash) and its `store.lock`. A file here also holds the document's text (up to 2,000,000 characters, not for an uploaded file), so its comments can be put back on their words when the document is opened again. That text goes when the document has no comments left, accepted and dismissed ones included. Deleting the document itself does not remove it, and nor does **Clear all…** under Saved sessions, which leaves your comments alone: to remove it at once, quit Tandem and delete this folder, which deletes your comments too. A file nobody has written for 30 days is deleted at start-up, unless it records that you deleted a tutorial annotation or an imported Word comment: then it is cut down to that record and kept (#2009), without the document's text. |
| `doc-backups/` | Pre-overwrite snapshots of your documents — verbatim byte copies taken before Tandem's first write to a file each run (and before every restore Claude or the Version history makes, and before the next save after the conflict banner's Keep) — plus copies of unsaved edits a Claude reload, restore or close, a Version history restore or the conflict banner's Reload, discarded, or that belong to a document Tandem could not reopen (`-unsaved` in the name), and a `kept-unseen.json` listing the kept edits Claude's actions left that you have not been shown yet; restorable with any file manager (see [troubleshooting → Recovering a previous version](troubleshooting.md#recovering-a-previous-version-of-a-document)) |
| `integrations.json` | Integration config; secrets are keychain references, not plaintext |
| `local-model-settings.json` | Whether local models may comment on and suggest changes to your document (Settings → Models & chat). Written from v0.32.0. Missing or unreadable means off, and so does a file whose `version` is not exactly the one this build writes: a file written by a later build reads as off, can still be switched off from this build (its `version` and unknown keys are kept), and is never written as on by it (switching it on from this build lasts until Tandem restarts and is reported as not saved). |
| `local-model-announced.json` | What Tandem has on record about your local-model settings: whether you switched commenting on in Tandem's own window (or were told it is on), which model you chose to answer chat (or were last told answers it), and, until Tandem has shown you its one-time note about it, which model it found already saved the first time local models were switched on; whether your chat is set to be answered by a local model, and whether you chose that yourself in Tandem's own window (or were only told); and whether a notice that chat is no longer set to your local model is still owed to you. Tandem compares this with the saved settings at start-up and tells you if they differ. Written from v0.32.0. Deleting it only makes Tandem tell you again, as long as `local-model-baseline.json` is still there (see the next row). |
| `chat-answerer.json` | Who answers your chat: Claude (shown as **Connected assistant** in Settings, and the value for whichever assistant you connect or Tandem runs) or a local model. Written from v0.32.0. Missing, unreadable or not understood means Claude; a file from a newer version of Tandem reads as Claude too. When you choose Claude in Tandem's own window it is written as `answerer: "claude"` with a `setBy: "own-window"` mark, so the next start knows the choice was yours and says nothing. Deleting it switches your chat back to Claude; if you had chosen a local model, Tandem tells you so at the next start. If a switch to Claude could not write the file, Tandem renames it to `.chat-answerer.json.removed-by-tandem` beside it instead (or, if that rename fails, empties the file in place, which reads as Claude), so the next start does not say the file was removed; Tandem deletes that marker when it writes the file again; a write by another program clears it only at the next start. It is safe to delete. |
| `codex-wake.json` | Whether Tandem may wake a Codex session you opened yourself (Settings → AI Assistant → Codex), and whether it has told you once that it did. Missing means on. A file that cannot be read, or whose `version` is not exactly the one this build writes, means off. |
| `local-model-baseline.json` | A marker written once, the first time Tandem starts with local models switched on: it means "the model found then was taken as your starting point", so nobody is warned about a model saved before local models existed. Written from v0.32.0. Deleting it changes nothing unless `local-model-announced.json` is missing too, in which case the next start takes what it finds as the starting point again. |
| `model-keys.json` | The API keys you saved for local models (Settings → Models & chat), in plain text, readable only by your user account. Each is stored with the server address it was typed for and is sent only there. Deleting the file removes every saved key; the models stay. If the file can't be read, Tandem changes nothing in it: delete it and enter the keys again. A key is removed when you remove it or its model. |
| `pmd-comments.json` | For each `.pmd` file you answered for: whether the comments you make in Tandem go into the file, the name you gave them, and the ids Tandem wrote them under (that is how one you delete here later comes out of the file, and none of yours is taken for someone else's; deleting this file loses that). It holds a hash of the file's path, not the path, and no comment text. Missing or unreadable means Tandem asks again and puts nothing in meanwhile. |
| `managed-agent.json` | Which assistant Tandem runs itself: Claude Code, OpenCode or Codex (Settings → AI Assistant → Assistant Tandem runs). Missing or unreadable means Claude. |
| `acp-settings.json` | How the OpenCode that Tandem runs starts: automatically, when you click Start, or off, and after how long idle it stops. Missing or unreadable means automatically. |
| `acp-settings-codex.json` | The same for Codex. |
| `acp-workdir/` | The empty folder that agent runs in. Tandem puts nothing there. OpenCode keeps its own history in its own data folder, including the text it read from your documents. |
| `launcher-settings.json` | How Tandem's own Claude starts and how long it runs (Settings → AI Assistant → Tandem's Claude, #2195). Deleting it restores the defaults: start automatically, keep running. |
| `v1-walkthrough.json` | Whether you have been through the setup wizard on v1.0 (#2198). No version before 1.0 writes it, unless `TANDEM_FORCE_V1_WALKTHROUGH=1` is set for release-candidate testing. Written once, when you click **Keep this setup** or an Apply succeeds. Until it exists, every launch of a v1.0 or later release opens the wizard and holds Tandem's Claude until you confirm. Deleting it brings the walkthrough back on the next launch; an unreadable one is treated as done. |
| `first-run-greeting.json` | Whether Tandem's own Claude still owes you its one-time hello in the chat panel (#2197): written `owed` on a first install and on the first run of v1.0, `done` once the hello arrives. Deleting it does not bring the hello back on its own; it is armed again only on a first install or the first run of v1.0. |
| `launcher/` | Written since multi-session ownership was switched on (#2358 PR 3a; ADR-054's flip). Two short-lived files per start of Tandem's own Claude: `tandem-run-mcp-<32 hex>.json` (the Tandem entry that Claude starts with, holding a per-start secret, the owner handle) and `tandem-run-settings-<32 hex>.json` (which Tandem plugin entries that Claude starts with switched off). The first is deleted once Claude connects with it, both when that Claude stops, and any left over from a crash (older than an hour) when Tandem next starts. The folder must be yours, not a link: if it is not, Claude starts without them, as before. Deleting the folder is safe while Tandem is stopped. On Windows, a `launcher/` created by Tandem run as administrator stays owned by Administrators, so a later normal run never uses it: delete the folder. |
| `launcher-session.json` | The conversation Tandem's own Claude resumes, and the folder it was started in. Deleting it makes the next start a fresh conversation. |
| `owner.json` | Which install claimed this directory (`{"version", "flavor"}`). Delete it only to hand the directory to the other flavor deliberately; doing so does not re-run the one-time npm import. |
| `npm-migration-complete` | **Desktop location only.** The record that the one-time copy from the npm directory already happened. Deleting it makes the next desktop launch re-import that directory, so leave it alone. |
| `auth-token` | **npm location only.** Its path is derived from the `env-paths` root directly and deliberately ignores `TANDEM_APP_DATA_DIR`, so it never appears in the desktop directory. The desktop keeps its token in the OS keychain and passes it to the sidecar, but it also uses this npm-location file as its fallback: it reads the file when the keychain has no entry (adopting a token an npm install already minted, which it then keeps file-only rather than copying into the keychain, so the two installs share one token), and writes it when the keychain can't store the token (for example Linux without Secret Service). If a keychain that should work can't be read, it writes nothing here and uses the token in this file, or with none here the one in `auth-token.stand-in`, until it can. So the file can exist on a machine with no npm install at all. The auto-generated Bearer token (mode `0o600` on POSIX) that non-loopback callers must present. Deleting it makes Tandem mint a new one on next launch, which invalidates any config still carrying the old value — run `tandem rotate-token` instead of deleting it by hand. |
| `license.json` | **Your activated license.** Contains the signed blob, which carries your email address — the only identity information Tandem writes to disk. To remove it, use Settings → License → **Remove license** or `tandem deactivate` (#1943) rather than deleting it by hand: both also clear `license-grace.json`, and nothing is sent anywhere. Either way, getting it back means re-activating from the key you were emailed. |
| `license-grace.json` | The licence grace period's record (#2231): when each installed license file first failed its check, keyed by a SHA-256 of the file's contents (`0o600` on POSIX). Written only on a build where licensing is enforced, never by a dark build; cleared when a license verifies and by Remove license. Deleting it restarts a grace period, exactly as deleting `trial.json` restarts the trial — it is no stronger than the trial clock. |
| `trial.json` | The trial clock's start timestamp. Deleting it restarts the trial (the clock is deliberately soft — see [ADR-040](decisions.md#adr-040-audience-and-monetization-individuals-same-canvas-moat-free-beta-to-one-time-license)). This file and `license.json` both live under `TANDEM_APP_DATA_DIR`, so pointing that variable at a new directory presents a fresh trial and an apparently-unlicensed device. |
| `.backups/` | Backups of `~/.claude.json` and the Claude Desktop config, taken before Tandem rewrote an entry you had customized, named `claude-json-<YYYYMMDD-HHMMSS>-<id>.json`, of OpenCode's `opencode.json` and Codex's `config.toml` before Tandem changes them (`opencode-json-…` and `codex-toml-…`), and of `~/.claude.json` before the startup sweep rewrites it (since #2358 PR 2b: the switch to the bridge and its repairs), named `sweep-claude-json-<YYYYMMDD-HHMMSS>-<id>.json` (written first as `….json.part` and renamed once filled; a leftover `.part` from a killed run is removed by a later start once it is an hour old). The three most recent of each kind are kept, so three later sweep repairs push out the copy taken before the first switch. They hold the config's tokens, so they are user-only |
| `.broken-backups/` | Quarantined copies of Tandem's own malformed config files (user-only permissions): `integrations.json` (named `integrations-…`) and the bring-your-own-model store (named `models-…`). Claude's config files are never copied here — a malformed Claude config is refused and left untouched |
| `last-seen-version` | Drives the "what's new" changelog on upgrade |
| `autostart-seen` | Linux only, and only with start-at-login enabled — marks that a login launch has happened |
| `update-pending.json` | **Desktop location only.** Marks an in-app update that was in flight, so the next launch can tell whether it landed. Removed once that is settled |
| `sample/` | **Desktop location only.** The sample documents, including the welcome tutorial, copied in on first run |
| `bin/<version>/` | **Linux AppImage desktop only** (#2358): a copy of Tandem's stdio bridge (`dist/stdio-bridge/index.js`, plus a `package.json` marking it an ES module) that Claude Code's `tandem` entry runs, because the AppImage's own files disappear when it quits. Re-checked against the bundled file on every start; older versions' copies are removed once no Claude config names them. Deleting it while Tandem is closed makes Claude Code's Tandem tools fail to start until Tandem's next launch recreates it |
| `client-config-home/` | **Development and tests only**: when Tandem runs without a build (tsx, vitest), it treats this folder as your home for Claude client configs and the skill, so a development run never touches your real `~/.claude.json`. A release build never creates it. `TANDEM_CLIENT_CONFIG_HOME` points this at another folder instead. `npm run doctor` from a checkout still reads the real one, so it can disagree with what a development setup just wrote |
| `models.json` | Your local models (Settings → Models & chat), from v0.32.0. An older version may have written it from settings saved in the browser |

You may also see `.tandem-tmp-*` files inside `sessions/`, `sessions/closed/` and `annotations/`. These are
half-finished atomic writes orphaned when the process was killed between writing and renaming
(a force-quit, a dev restart). Tandem sweeps ones older than an hour at boot, and they are safe to
delete.

Saving a document writes the same kind of temporary file **next to the document**, in its own
folder, then renames it into place. A failed save removes it, but a force-quit at exactly the
wrong moment can leave one behind. Tandem never sweeps your document folders, so it will not
remove that file for you; it is safe to delete.

### Who can read these folders

`sessions/`, `annotations/` and `doc-backups/` hold copies of your documents' content (a session
is the whole open document; its `closed/` folder can hold passages the AI changed; an annotation file holds the document's text too, once it has a comment; a
backup is a byte copy). They are private to your account (on Windows, within the limits below):

- **macOS and Linux:** the three folders are `0700` (only you can list or open anything inside),
  and Tandem writes the files in them at `0600`. Tandem tightens a folder an older version created
  more openly when it starts (`doc-backups/` the first time it takes a backup), wherever your
  app-data folder lives. It never changes a file's permissions directly, so a file
  written by an older version keeps its old mode until Tandem next rewrites it; until then the
  `0700` folder is what keeps it private. Quarantined files (`*.corrupt.*`, `*.partial.*`,
  `*.future`) are never rewritten, so the folder is all that protects them; to recover one by
  hand, see [Recovering annotations Tandem set aside](troubleshooting.md#recovering-annotations-tandem-set-aside).
- **Windows:** the same folders get an access list for you that their files and subfolders
  inherit. On the one Windows 11 PC we measured it grants only you; on GitHub's Windows Server 2025
  test machines, entries the parent folder already had stayed, and other PCs have not been measured. It is best effort: if setting it fails, Tandem logs that and keeps
  working, and it does not remove an entry that someone with control of the folder added for
  another account ([#2441 in the security register](security.md#accepted-bounded--decided-not-fixed)).
- **The desktop app's one-time import from the npm folder** leaves the npm copy in place. Tandem
  makes that copy's `sessions/`, `annotations/` and `doc-backups/` folders private too when it imports them
  (`0700` on macOS and Linux; on Windows the old copy keeps the access list it already had).

Files Tandem creates **next to a document** follow the document instead. The annotation export
(`<file>.annotations.md` / `.json`) and the Markdown output of a conversion are never readable by
more people than the document itself is. **Save As** creates your new document with your system's
default permissions, as other editors do. The reasoning and the limits, including what Windows
does not preserve on save, are in [the security register](security.md#open-findings).

## Logs

| Distribution | Path |
| --- | --- |
| Desktop app (Windows) | `%LOCALAPPDATA%\com.tandem.editor\logs\tandem.log` |
| Desktop app (macOS) | `~/Library/Logs/com.tandem.editor/tandem.log` |
| Desktop app (Linux) | `~/.local/share/com.tandem.editor/logs/tandem.log` |
| `tandem --uninstall-scrub` (Windows) | `%LOCALAPPDATA%\tandem\Logs\uninstall.log` |
| npm install | stderr only (no log file) |

Tandem's own log lines name files and documents but do not include their text. The desktop
`tandem.log` is written with your system's default permissions, not restricted like the folders
above, and it also records whatever Claude Code itself prints to its error output (lines starting
`[Claude]`), which Tandem does not control.

The uninstall log belongs to the npm CLI's scrub, the command under
[Uninstalling cleanly](#uninstalling-cleanly). The Windows desktop uninstaller's
automatic scrub is a different program: it runs inside the desktop binary
(`src-tauri/src/uninstall_scrub.rs`) and writes **no log file**, only a stderr
that the installer does not keep. The installer's details pane shows its exit
code and nothing else.

The desktop app's **Settings → Help & about → Open log folder** button opens the
right directory for you.

## OS keychain

Three service names in the platform keychain (Windows Credential Manager,
macOS Keychain, Linux Secret Service):

- `tandem` — the desktop app's Bearer auth token, under the entry `auth-token`.
  Desktop app only; the npm install keeps its token in the `auth-token` file
  listed above instead. When the keychain can't store it, the desktop app falls
  back to that same file at the npm location (and reads it first if the keychain
  holds no token), so it can create or adopt that file too. When the keychain or
  the file can't be read, it writes neither. It uses the one it can read, or a
  stand-in token kept in `auth-token.stand-in` beside that file, until the real
  one can be read. On Linux a keychain that can't be read counts as one that isn't there,
  unless the empty file `auth-token.in-keychain`, also there, says that it has
  held the token before. If you reset the keychain, delete that marker, or the
  app keeps using the stand-in. An adopted token is
  never copied into the keychain, so on a machine where the npm install came
  first this entry does not exist, by design. A desktop whose keychain write
  failed on an earlier launch has no entry either, so the entry's absence
  alone does not say which.
- `tandem-integrations` — Tandem's own integration auth tokens.
- `tandem-models` — API keys for cloud model providers. No version from v0.32.0 offers one, so a
  key is here only if an earlier version saved it. A local model's API key is not here: it is in
  `model-keys.json`, above.

Whether these entries actually reach your OS keychain on the desktop app is
tracked in **#1761**, and the bound is now narrower than that issue's title
suggested. The issue was filed against `keyring` 3.x, which shipped no default
backend, so every "stored" secret went to an in-memory stand-in. The dependency
is now `keyring = "4"` (4.2.0), whose default `v1` feature pulls in the Apple,
Windows and Secret-Service stores and whose `Entry::new` selects the platform
store on first use — and which has **no mock to fall through to**: on a platform
it cannot serve, `Entry::new` returns an error rather than silently succeeding.
So the in-memory stand-in is gone by construction.

A machine whose credential store fails to initialise is no longer silent about it:
the token store logs the store's own init error before it takes the file fallback,
and a keychain error names why the store is unavailable (both via
`Entry::store_status()`). CI also checks a round-trip across two separate `Entry`
instances on Windows and macOS (it skips on Linux runners without Secret Service, and
on macOS when platform storage is not accessible).

What is still unconfirmed is narrower: nobody has run the full round-trip on real
user machines (write a secret, restart the app, read it back). Treat "these entries
exist" as expected rather than observed. Nothing here is lost if they do not: the
consequence is that a secret has to be re-entered, not that it leaks.

## If you buy a license: what the seller keeps

Nothing on this page so far leaves your computer. Buying a license puts your
details in four places outside it:

| Where | What | Who holds it |
| --- | --- | --- |
| Paddle | Your customer record, payment, receipts and invoices | Paddle, the merchant of record, under its own privacy policy |
| The seller's issuance ledger (`LEDGER_KV`, on Cloudflare) | Your email address, copied from Paddle when the license is made, with the Paddle transaction id, the license id, its type, dates, and whether the email was sent or the order refunded | The seller (Bryan Kolb) |
| The seller's ledger backup (a private Cloudflare R2 bucket) | A daily copy of everything in the ledger row above. Each copy is deleted automatically within 31 days of being made, by the backup job and by a storage rule that works even when the job fails | The seller (Bryan Kolb) |
| Resend, the email service | The license email it delivered to you, with your license inside, for as long as Resend's log retention keeps it | Resend, under its own privacy policy |

The ledger, and the seller's private backups of it, are the only places the
seller itself keeps a buyer's email address. A beta tester's address is also
held on the issuance Worker's `GRANDFATHER_EMAILS` list and in the seller's
private cohort file (licensing-operations.md §1b). Your name, which Paddle asks for at
checkout, stays with Paddle; the seller never copies it. The update
service your app talks to sees only the opaque license id (up to 1.6.1, so does
GitHub, where updates are downloaded from), and the seller's
operator alerts carry no ids at all. Your license itself, with your email
inside, is on your own machine as `license.json` (above).

**To have the seller's copy erased**, email the support address in your license
email. The seller removes your email from the ledger record, keeping only the
record's ids, so your license and its updates keep working. The backups that
still hold it are deleted automatically within 31 days. After that, a lost
license can be reissued only if you send your email address again. Paddle's own
records are kept under Paddle's terms.

## Entries Tandem writes into other programs' config

These are what go stale if you delete Tandem without cleaning up:

- `~/.claude.json` — `mcpServers.tandem` (and `mcpServers["tandem-channel"]`
  on legacy shim setups). An orphaned entry makes Claude Code retry a dead
  server on every session (see [troubleshooting → MCP shows connected but
  Tandem tools fail](troubleshooting.md#mcp-shows-connected-but-tandem-tools-fail)).
- Claude Desktop config — same two keys in `claude_desktop_config.json`
  (`%APPDATA%\Claude\` on Windows, `~/Library/Application Support/Claude/`
  on macOS, `~/.config/claude/` on Linux, plus the MSIX package location for
  Microsoft Store installs).
- `~/.claude/skills/tandem/SKILL.md` — the bundled skill Claude Code
  auto-discovers.
- OpenCode's settings folder (`~/.config/opencode/`, or under `XDG_CONFIG_HOME`), if you
  connected OpenCode: the `tandem` entry under `mcp` in `opencode.json`, and the plugin
  `plugins/tandem-wake.js` (or `plugins/tandem-wake.off`, if you switched it off). A plugin left behind does nothing until OpenCode uses a Tandem tool.
- Codex's `config.toml` (in `$CODEX_HOME`, default `~/.codex`), if you connected Codex: the
  `tandem` entry under `mcp_servers`. It holds no token.
- Windows only, and only if you enabled Cowork in v0.28.0 or earlier:
  `Tandem Cowork*` firewall rules and Cowork plugin registration entries (see
  [below](#if-you-enabled-cowork-in-an-earlier-version)).
- The start-at-login registration, **if you turned that setting on**
  (Settings → General). It lives outside the app-data directory, so deleting
  app data does not remove it, and an orphan makes your OS try to launch a
  binary that isn't there on every login:

  | OS | Location |
  |---|---|
  | Windows | `HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\Run`, value `Tandem` (plus a matching `Explorer\StartupApproved\Run` value) |
  | macOS | `~/Library/LaunchAgents/Tandem.plist` |
  | Linux | `~/.config/autostart/Tandem.desktop` (always home-relative; `XDG_CONFIG_HOME` is not consulted) |

## If you enabled Cowork in an earlier version

Tandem's [Cowork setup](glossary.md#cowork-setup) has been removed
([ADR-062](decisions.md#adr-062-tandems-cowork-setup-is-removed)). If you turned it on in v0.28.0
or earlier, updating leaves what it wrote in place, and Tandem no longer maintains it:

- A Tandem entry in three files in each Cowork workspace: `installed_plugins.json`,
  `known_marketplaces.json` and `cowork_settings.json`. The first of those carries
  Tandem's [auth token](glossary.md#auth-token).
- `%LOCALAPPDATA%\tandem\Data\cowork-meta.json`, recording that it was enabled. The
  desktop app wrote it, at the npm location in the tables above. (A copy may also sit
  under `%APPDATA%\com.tandem.editor\` from the one-time import; nothing reads that one.)
- A Windows firewall rule named `Tandem Cowork`, only if Tandem was ever run as
  administrator when you enabled it. It admits the Cowork VM's subnet to TCP port 3479
  on every network profile, for whatever program is listening there.

The desktop app's server listens on this computer only, so none of that exposes anything
while you run the desktop app. There is no in-app switch to turn it off any more. To remove it:

- **Uninstall the desktop app.** Its uninstaller removes the workspace entries and
  `%LOCALAPPDATA%\tandem\Data\cowork-meta.json`, wherever Claude Desktop keeps its Cowork
  workspaces. If you are keeping Tandem, install it again afterwards.
- **`tandem --uninstall-scrub` removes the workspace entries too**, from both places
  Claude Desktop keeps them:
  `%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude\local-agent-mode-sessions`
  (or an `AnthropicPBC.Claude*` package) and `%APPDATA%\Claude\local-agent-mode-sessions`,
  along with the temporary copy an interrupted Cowork settings write can leave there, which
  may hold the auth token. Its log names each folder it checked and what it removed.
  It looks where the `%APPDATA%` variable points: if that is outside
  your user folder it skips it with a warning, and if you changed it from the Windows
  default it may miss entries the desktop app wrote at the default location. Uninstalling
  the desktop app removes those, unless your profile is redirected to a network share,
  where neither removes them. It also removes Tandem's
  MCP entries and the bundled skill (the skill folder is left if it holds anything Tandem
  did not install), so re-run the integration wizard afterwards (Settings → AI Assistant),
  and it leaves `cowork-meta.json`.
- **The firewall rule can survive the uninstall**, because Tandem never runs elevated and
  deleting a rule needs an administrator. Open `wf.msc` as administrator and delete every
  inbound rule whose name starts with `Tandem Cowork`. From an administrator prompt,
  `netsh advfirewall firewall delete rule name="Tandem Cowork"` removes the rule that
  admits traffic.

The token in the workspace entries is the desktop app's own. It is normally kept in the OS
keychain, where `tandem rotate-token` does not reach it, so removing the entries is the way
to retire it.

## Uninstalling cleanly

**Windows desktop app**: the uninstaller runs a scrub automatically, but a
**narrower one than the command below**. What it removes is the Cowork plugin
entries, `cowork-meta.json` and the start-at-login registration, and it attempts
the `Tandem Cowork*` firewall rules (deleting those needs an administrator, which
the uninstaller is not). The MCP entries in `~/.claude.json` and the Claude Desktop config,
the bundled skill at `~/.claude/skills/tandem/` and what Tandem added to OpenCode and Codex are **not** touched — that
half lives in the npm CLI, whose bundle the desktop app does not ship. So run
the command below yourself as well if you want no traces. The automatic scrub is
also skipped during an *upgrade* (the installer runs the old uninstaller to
replace files, and wiping your configuration on every release would not be a
favor), so your settings survive updates.

**Everywhere, including after a Windows uninstall**: run the full scrub
*before* removing the app, while the `tandem` binary still exists:

```bash
tandem --uninstall-scrub        # or: npx tandem-editor --uninstall-scrub
```

The desktop app does not install the `tandem` command, so a desktop-only user runs the `npx`
form: it fetches the npm package and runs the same CLI without installing it, and needs
Node.js 22.12.0 or newer.

Then delete the app / `npm uninstall -g tandem-editor`.

The scrub removes the cross-program entries listed above (MCP config keys,
the bundled skill, the Cowork registration it can find (see the
[section above](#if-you-enabled-cowork-in-an-earlier-version)), on macOS and Linux the
start-at-login registration (on Windows the desktop uninstaller removes that), and,
when run as administrator, the firewall rules). It **deliberately
leaves your data**: the app-data directory (your sessions, annotations, and
document backups) and the keychain entries stay until you delete them
yourself — uninstalling must never be the thing that destroys a backup you
need next week. That includes `.backups/`: its files are
copies of `~/.claude.json`, the Claude Desktop config and the OpenCode and Codex settings, so they can
hold tokens and other MCP servers' credentials. Delete that folder too if you want those copies gone. The one exception is `%LOCALAPPDATA%\tandem\Data\cowork-meta.json`,
which the Windows desktop uninstaller's own scrub deletes; this command leaves it.

### Full manual cleanup

If the binary is already gone, or you want zero traces:

> **Before step 1: save your license.** The app-data directory contains
> `license.json`. Deleting it destroys the activated copy of a license you paid
> for. The signed key you were emailed is the real credential and can always be
> re-activated — so keep that email (or copy `license.json` somewhere first) if
> you intend to reinstall.

On a Linux AppImage, Claude Code's `tandem` entry runs the bridge copy in `bin/<version>/` inside the app-data directory, so do step 3 (or `tandem --uninstall-scrub`) as well as step 1. Otherwise Claude Code keeps an entry whose script is gone.

1. Delete the app-data directories for your OS — **both tables above** if you ran the
   desktop app and the npm install.
2. Delete the log directory (table above).
3. Open `~/.claude.json` in an editor and delete the `"tandem"` (and
   `"tandem-channel"`, if present) keys under `"mcpServers"`. Do the same in
   `claude_desktop_config.json` if you use Claude Desktop.
4. Delete `~/.claude/skills/tandem/`. If you connected OpenCode, delete
   `plugins/tandem-wake.js` and the `tandem` entry in its settings folder too. If you connected
   Codex, delete the `tandem` entry from its `config.toml`.
5. Remove the three keychain services (`tandem`, `tandem-integrations`,
   `tandem-models`) with your OS's credential manager. Any of them may simply
   not be there — see the note above.

## Related

- [Troubleshooting and your data map](maps/troubleshooting-and-data.md): fixing problems, removing Tandem's files, and privacy.
- [Configuration → App-data directories](configuration.md#app-data-directories): moving the app-data root with `TANDEM_APP_DATA_DIR`.
- [Troubleshooting → Reset session state](troubleshooting.md#reset-session-state): clearing sessions without removing everything.
- [CLI → `tandem --uninstall-scrub`](cli.md#tandem---uninstall-scrub): the command behind a clean uninstall.
- [Security → Privacy](security.md#privacy): what Tandem sends anywhere, and what it never does.
- [ADR-062](decisions.md#adr-062-tandems-cowork-setup-is-removed): why the Cowork setup was removed, and what still cleans up after it.
- [Glossary](glossary.md#app-data-directory): the app-data directory and auth token in plain language.
