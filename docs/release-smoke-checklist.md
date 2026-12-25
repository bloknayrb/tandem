---
tags: [audience/maintainer, topic/release, topic/testing]
aliases: [Release smoke checklist, Smoke checklist, Per-release smoke]
---

# Per-Release Manual Smoke Checklist

[Home](README.md) › [Releases and operations](maps/releases-and-ops.md)

Run this after every tagged release, once `tauri-release.yml` has published
artifacts. It covers the things CI structurally cannot: real installers on
real machines, Gatekeeper/SmartScreen behavior, the updater against the
*previous* shipped version, and OS file associations. Budget ~20 minutes per
platform.

This is the lightweight per-release pass. The deep one-time gates (install
matrix across OS versions, observer soak, accessibility) live in
[roadmap-v1.md → v1.0.0 Exit Criteria](roadmap-v1.md#v100-exit-criteria).

## 0. CI signal (before touching hardware)

- [ ] `tauri-release.yml` — every matrix build green, `release-check` summary green, artifacts + `latest.json` on the GitHub Release.
- [ ] `stamp-release-manifest` green, then `verify-release-manifest` green **before** publishing the draft. The workflow creates the draft once and verifies the manifest against it; publishing ahead of this check is what the gate exists to prevent. See [`.claude/skills/release/SKILL.md`](../.claude/skills/release/SKILL.md). Since #2687 it also checks that `latest.json` carries `minimum_macos` equal to `tauri.conf.json`'s `bundle.macOS.minimumSystemVersion`: an update without it installs on a Mac too old to open it. A stamp re-run after publishing (a re-run's build legs rewrite the live manifest without the field) is expected to warn and restamp.
- No CI job covers packaged-desktop key interception. The WebDriver workflow that did was retired on 2026-11-02 ([#1345](https://github.com/bloknayrb/tandem/issues/1345)) after failing every run since 2026-07-17 for a cause nobody could reproduce ([#1197](https://github.com/bloknayrb/tandem/issues/1197)). The Playwright suite drives a real browser, not the Tauri WebView, so the "Reload keys" row in section 1 is the only check.
- [ ] macOS arm64 **launch smoke** (the "Smoke-test bundled sidecar" step inside `tauri-release.yml`) green — confirms the bundled `node-sidecar` actually boots and serves `/health` on Apple Silicon. A red here means the app is dead-on-arrival even though signing/notarization passed (e.g. the #983 V8-init SIGTRAP), so it no longer falls to the manual macOS pass below.
- [ ] macOS signing and notarization steps green. **A red here is the gate working** — since #1746 these fail closed rather than reporting success with the secrets absent, so check whether a certificate has rotated before assuming the workflow is broken. (The one-off "first run after #1746" box that used to sit here is gone: v0.25.0 was that run, both legs executed the gates with a real certificate and an `Accepted` notarization, and the outcome is recorded on [#1829](https://github.com/bloknayrb/tandem/issues/1829), now closed.)
- [ ] `publish.yml` green (it runs when the release is published, so this row comes after the draft is published), and `npm view tandem-editor@<new version> version --prefer-online` prints that version — section 4 below installs it with `npm install -g`, so a failed or still-propagating publish makes those rows test the previous release.
- [ ] CHANGELOG section for the version is final (the in-app View Changelog button serves this file).

## 1. Windows (10 22H2 or 11)

- [ ] Download the NSIS installer from the release page (not a local build).
- [ ] SmartScreen: if the warning appears, **More info** shows the verified publisher name — *"Unknown publisher" is a signing failure, stop the release* (see [troubleshooting.md → SmartScreen](troubleshooting.md#windows-smartscreen-warning)).
- [ ] Install → launch. App window appears with titlebar chrome intact.
- [ ] **No native title bar at the top edge.** Windows 11, window not maximized, dark theme: no light line runs along the very top, and hovering the top-right corner's first row of pixels shows no "Close" tooltip. Close and reopen the app twice: the window keeps its size. Move it, maximize it, close and reopen it, then un-maximize: it returns to where you moved it.
- [ ] **Reload keys are intercepted.** In the installed app, with a document open and the cursor mid-paragraph, press **Ctrl+R** and then **F5**. The page must not reload: no flash, the cursor and document stay as they were. Then type a few ordinary characters, which must appear as normal. This is the only check of the webview's key interception (`tauri-plugin-prevent-default`) since the WebDriver workflow was retired (#1345); `src-tauri/tests/prevent_default.rs` pins only the plugin's flag value.
- [ ] Sidecar healthy: **Settings → Help & about → Copy diagnostics** — paste shows the new version, `desktop` in the header, and all checks `[ok]` (warnings acceptable, failures are not).
- [ ] **The license ships.** Settings → License → **Read license terms** opens the license read-only, and Settings → Help & about's **License file** row ends in `LICENSE.txt`. The resource name and the button were tested only against temp trees and the dev tree, never a built installer.
- [ ] File association, cold start: with Tandem closed, double-click a `.md` file — Tandem opens **with that file** (not `welcome.md`).
- [ ] File association, warm start: with Tandem running, double-click another `.md` — it opens as a new tab in the existing window (single-instance).
- [ ] **Line breaks and spaces in the built app (1.2.1).** In a `.pmd` with a `::: table` block, click a cell: its source shows one row per line. In a `.md`, type two spaces between two words and save: the file holds two ordinary spaces (search for them in another editor). A hand-wrapped paragraph flows to the window. Only the built app shows a fault here: its content policy blocks styles added at run time.
- [ ] **Portable Markdown in the built app (v1.1, #2749).** Open a `.pmd` with **Open file** (double-clicking one does not start Tandem, by design: Adobe PageMaker uses the extension, so there is no file association). Type an edit and wait past 60 s: the tab stays unsaved and the file's modified time does not move (a `.pmd` never autosaves). Ctrl+S saves, and the dot clears. Then edit it again, open a second document, right-click that document's tab and choose **Close Others**. Tandem asks before closing the `.pmd` ("has edits you haven't saved into the file"); **Cancel** stops the close and the `.pmd` stays open with its edit. Run it once more and confirm: the tab closes, and the edit is listed in Version history when the file is reopened. **Close Others is the one `.pmd` path no test has reached**: the tab menu is the desktop app's native menu, which the browser build doesn't have, so the 2026-12-17 Remote Control test of #2749 could not drive it. Close to the Left and Close to the Right use the same menu; try one of them with a dirty `.pmd` too.
- [ ] **What a `.pmd` looks like in the built app (v1.2, #2766, #2776, #2779).** Work on copies of `report.pmd` (note, page break, pictures) and `invoice.pmd` (`::: table`) from `tests/fixtures/pmd/`. Each construct draws as what it means, not as source. In `report.pmd` the figure is an SVG, so its description shows by design, and its one PNG is only 8×8 pixels; use a `.pmd` with a larger PNG or JPEG if you have one. Click a table cell: the source shows with the caret in it, and moving the caret away draws the table again. Click a captioned table so its source shows, drag from the middle of the caption's line to the middle of the next paragraph and press Delete, then move the caret away: the two blocks stay separate and the table still draws. Save, close and reopen: the file reads the same.
- [ ] **No module-type warning on a machine with a stray `package.json` (v1.2, #2763).** If the home folder has no `package.json`, put one holding `{}` there (never overwrite an existing one). Launch the installed app and search the lines this launch added to `tandem.log` for `MODULE_TYPELESS_PACKAGE_JSON`; older lines may be v1.1.0's. Finding nothing is the pass. Remove the file you added.
- [ ] **A local model on another machine (v1.2, #2778).** On a second computer, run Ollama with `OLLAMA_HOST=0.0.0.0` and its port open in the firewall. Settings → **Models & chat** → add it by private address (for example `http://192.168.1.50:11434`). The window says the traffic is unencrypted while the address is typed. Save, make it the **Default**, set chat to be answered by the local model, and send a message: it answers. A host name in place of the address is refused.
- [ ] **The hidden colour scheme and its sounds in the installed app (v1.2, #2784, #2790, #2792).** Click the Tandem mark seven times within four seconds to unlock Console, then choose it. In a large window (at least 1101 px wide and about 750 px tall) the toolbar is a column of keys down the right edge; in a smaller one it is a row. Buttons beep, a reply from Claude chirps (with the reply sound under Notifications not set to None or volume 0), and **Settings → Notifications** turns the sounds off and sets their volume. Then, in any scheme, select some text and click the toolbar's **Link** button and highlight colour swatch: each pop-up stays open.
- [ ] **A `.pmd` with unsaved edits across the update (v1.2, #2787).** On v1.1.0, leave one `.pmd` open with an unsaved edit and one with none, then update. The edited one comes back with its edit, still unsaved, under the "restored from your last session" banner; the other opens normally. Neither file on disk has changed.
- [ ] **OpenCode that Tandem runs (v1.2, #2764). A turn with a signed-in model account has never been run.** On a computer with OpenCode installed and signed in to a model provider, choose OpenCode under **Settings → AI Assistant**. Send a chat message and leave a comment: each is answered and labelled OpenCode. Ask it in chat to change a sentence: a card asks first, the text stays as it was if you refuse, and changes if you allow it. Press **Stop** under the same setting while it is answering: the answer ends. Start it again, quit Tandem, and check that no `opencode` process it started is left. Then switch back to Claude Code and send a message: Claude answers.
- [ ] **OpenCode you opened yourself (v1.2, #2764).** Run `tandem setup --apply --target=opencode`, restart OpenCode, and ask it to use Tandem once. With OpenCode idle, a comment wakes it, and so does a chat message. In Solo mode a comment does not, and a chat message does. `tandem doctor` lists the Tandem plugin. After `tandem rotate-token` and an OpenCode restart it can still use Tandem. Then run `tandem setup --apply --target=opencode --without-opencode-wake`: `plugins/tandem-wake.js` is gone from OpenCode's settings folder, and your other settings in `opencode.json` are unchanged.
- [ ] **Codex that Tandem runs (ADR-060).** The same steps as OpenCode's, on a computer with a tested Codex (the `TESTED_CODEX` list in `src/server/acp/adapters/codex-policy.ts`) signed in with `codex login`, choosing Codex. Then check that no `codex` process it started is left after quitting.
- [ ] Updater: on a machine/VM with the **previous** version installed, launch and wait for the titlebar update dot → install → app restarts → About shows the new version → open a document and type (sidecar survived the restart). **And no "Tandem may not have finished updating" banner appears** — that banner firing after a *successful* update is #1118's false-positive mode, and it would reach every user at once.

  **Watch the window — there is no success line to grep.** `evaluate_pending_update_marker`'s two verdicts sit at different levels: `MayHaveFailed` is a `warn!` and reaches `tandem.log`, but `Completed` is an `info!`, below the release `LevelFilter::Warn` floor. The marker is then cleared unconditionally on **both** paths, so `update-pending.json` being gone proves nothing. The rule is one-sided: `Pending-update marker survived an update` present = the banner fired; absent = you still need a human to confirm the window was clean. Same trap as the quit-flush row's `info!` banners below.

  **While you are here, check #1762 in the same restart.** Have a document open, and grep the post-update log for `reporting still-locked (packaging bug)`. That line means the Windows exe-unlock wait could not find `node-sidecar.exe` beside the app binary — a packaging regression, and the wait now reports still-locked rather than passing the miss off as "unlocked", so it also lands in the failure dialog's pre-install warnings. Finding **nothing** is the pass. Before #1762 the wait rebuilt the triple-suffixed name, never matched a real file, and returned `true` with a `skipping unlock wait (packaging bug?)` warning — observed on the v0.24.1 → v0.25.0 run — leaving the NSIS `PREINSTALL` kill hook as the only thing stopping a running sidecar from being overwritten.

  **Before that update, turn start-at-login on, so the update can be seen not to scrub it. A machine that enabled [Cowork](glossary.md#cowork-setup) on v0.28.0 or earlier is the second witness; a dark build (ADR-055) cannot enable it fresh.** Tauri's NSIS template runs the old uninstaller with `/UPDATE` from `PageLeaveReinstall`, and the `$UpdateMode <> 1` guard in `src-tauri/windows/installer-hook.nsi` is the only thing keeping the uninstall scrub off a routine upgrade. Whether the updater's own install passes through that page has never been confirmed. If it does not, every auto-update scrubs silently. After the restart, what the scrub removes must still be there: the `Tandem` value under `HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\Run` (`reg query HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\Run /v Tandem`); and on a past-enabler machine, the `Tandem Cowork*` rule in `wf.msc` if one existed, the Tandem entry in each Cowork workspace's `installed_plugins.json`, and `cowork-meta.json`. **Any one missing is a High finding: stop the release.** That same machine must show no Cowork control in Settings → AI Assistant and no Cowork row in the wizard.

  **Same restart: have a `.md` open with an edit typed just before you click *Restart to install*.** (This row used a `.docx`, the one explicit-save format, until `.docx` [shipped dark](glossary.md#ships-dark) under ADR-053.) On relaunch the document is restored with that edit. `tandem.log` must contain `Pre-install: graceful sidecar shutdown complete`. It must contain none of `the graceful sidecar stop ended`, `Sidecar still responding after` or `Sidecar exe lock not confirmed released`. **Grep that literal, not the phrase.** **One expected exception on Windows (#2358 PR 2b):** when anything is running Tandem's bridge on the Node the desktop app ships with (`node-sidecar.exe`, which an entry names where no system Node qualified), that bridge holds the sidecar executable open. That is a Claude Code terminal, or another client whose entry runs there (Claude Desktop's, not measured separately). **Tandem's own launched Claude does not cause it**, although it reads the same `~/.claude.json` entry: PR 2b's 2026-11-10 smoke (row P7's third case, one update) found its bridge already gone when the server went down, with no pause and no line. The install then waits the full 15 s for the lock (`SIDECAR_UNLOCK_DEADLINE_SECS`), logs `Sidecar exe lock not confirmed released` into the pre-install warnings, and the NSIS hook ends every `node-sidecar.exe` process, so those sessions lose their Tandem tools until reconnected with `/mcp` or restarted. That line with that delay is expected, not a packaging fault, **when the entry is on `node-sidecar.exe` and a Claude Code terminal (or another client on that Node) is open**. To judge the packaging, run this row with the entry on a system Node, or with no terminal and no other client open on `node-sidecar.exe` (Tandem's own Claude may keep running); the line in that state is still a failure. Every other line on this path is `info!` under the `Warn` floor. On Windows there is also no `Exit: sidecar shutdown complete` verdict line to fall back on, because the install ends in `std::process::exit(0)` and `RunEvent::Exit` never fires. `respawn_guard_lines_are_warns_and_match_the_smoke_checklist` in `src-tauri/src/sidecar.rs` pins this literal to this row and to its `warn!` in `lib.rs`.
- [ ] **Installer over an open Tandem (Windows).** With the previous release open and a `.md` edited, type a last line and run the new version's downloaded installer straight away. Next on the Welcome page asks to save and close Tandem; press OK, and keep the default choice on the page after it. The new version opens the document **with the last line**. Do it once more with `/S` from a terminal. Keep the version numbers different: with equal ones Tauri doesn't run the old uninstaller, and the row proves less.
- [ ] **Quit flushes unsaved edits (#1756).** Edit an open `.md` and Quit from the tray **within 10 s, without saving** — autosave has not fired yet, so this is the graceful stop or nothing. Relaunch: **the edit is present**. Then **one grep** of `tandem.log` for `Exit: sidecar shutdown complete`, and the line it finds must read `verdict=Flushed`, `timed_out=false`, `owned_child=true`. Task Manager shows **no orphaned `node-sidecar` process**.

  **Grep that one line, not the `info!` banners.** In release the log floor is `LevelFilter::Warn`, so `Exit: stopping sidecar gracefully` and `Sidecar exited gracefully after /api/shutdown` are `info!` and never reach `tandem.log` on an installed build — a checklist that greps for them finds nothing and reads as a failure. The verdict line is a `warn!` for exactly this reason, and `verdict_line_carries_the_substrings_the_smoke_checklist_greps` in `src-tauri/src/sidecar.rs` is what keeps **this row's** four strings and the code's format agreeing — it covers the verdict line and nothing else. The row below has its own guard, `respawn_guard_lines_are_warns_and_match_the_smoke_checklist`, which pins both of that row's literals *and* their level, plus the updater row's `Pre-install:` literal above and the Linux no-tray row's two literals (#2359; the startup one at `error!`); until it existed one of those two sat at `info!` under this same floor. A neutered attempt cannot forge them: it shows `verdict=none` with `timed_out=true` and `elapsed` in single-digit ms.

  **Run this against a built install, not `cargo tauri dev`.** A dev build takes the "Server already healthy — skipping sidecar spawn" fast path against `dev:standalone`, so it owns no child and produces `verdict=Skipped, owned_child=false` by construction — the row passes nothing.
- [ ] **Quit during a restart (#1756 respawn guard).** Settings → Server → **Restart server**, then Quit from the tray while the restart is in flight. No orphaned `node-sidecar` afterwards, and `tandem.log` shows either `start_sidecar: shutdown in progress — not spawning` or `start_sidecar: shutdown began while spawning — killing the fresh child`. **Both are `warn!`, so both clear the release log floor.** The first was `info!` until #1756's review — invisible on exactly the built install this row mandates, and it is the *likely* branch: a Quit mid-restart usually finds `spawn_allowed()` already false at the top of the spawn loop, leaving the store-site line to a sub-second race window. If neither string appears, look at when the server stopped: a Quit about 0.4 to 1.2 s after the click lands after the old server has exited and before the app reaches either line, and then the log has neither (seen on Windows, 2026-12-24, three of four runs). That passes if no `node-sidecar` is left. The `unsaved edits are NOT flushed` line in such a run is about the Quit finding no server; the restart had already stopped it normally.
- [ ] **Start at login is per-user and survives an elevated launch (#2160, first run owed: the registration moved from `tauri-plugin-autostart` to Tandem's own `autostart_win.rs`).** Settings → General → turn **Start Tandem at login** on. `reg query HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\Run /v Tandem` shows the install path **in quotes** followed by `--tandem-autostart`. Sign out and back in: Tandem starts hidden in the tray. Then quit, start Tandem once with **Run as administrator**, quit again, and run `reg query HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Run /v Tandem` — it must report that the value does not exist; **any `Tandem` value under `HKLM` is a High finding: stop the release.** Turn the setting off: the `HKCU` value is gone and the toggle stays off. On a machine whose Start at login was turned on by 0.32.0 or earlier, the toggle reads on after the update, and the value has gained its quotes after the first launch.
- [ ] **No Cowork surface (ADR-055).** Settings → AI Assistant shows no Cowork block, the integration wizard's "More integrations" has no Cowork row, and the first-run tutorial on `welcome.md` runs through to "You're ready!" with no Cowork step.
- [ ] **Uninstall on a past-enabler machine (ADR-055).** On a machine that enabled Cowork on v0.28.0 or earlier, uninstall the desktop app. The Tandem entries are gone from every Cowork workspace, and `%LOCALAPPDATA%\tandem\Data\cowork-meta.json` is gone. The firewall rule may remain, because the scrub runs unelevated; record whether it did.
- [ ] **The Default radio group in the built desktop app (ADR-039 item 15; passed on Windows in 1.2.0, not yet run on macOS or Linux).** Settings → **Models & chat** with two local models saved: move **Default** from one to the other by mouse, then back by the arrow keys. The selected radio, its focus ring and the saved Default must follow each move.
- [ ] Uninstall → reinstall current version still launches (uninstaller didn't strand state that breaks a fresh install).
- [ ] **SUSPENDED while Cowork setup ships dark ([ADR-055](decisions.md#adr-055-cowork-setup-ships-dark)): this row and the two Cowork rows after it.** A release build has no Enable control, so none of the three can be run. They return with the re-enable checklist (#2134), and the third, decision E, is that checklist's first item. **Cowork Retry actually retries when the meta file is unwritable (#1560).** Windows, non-elevated launch, at least one Cowork workspace. **There is no UAC prompt anywhere on this path** — `firewall.rs`'s `run_netsh` spawns a plain `netsh` with no elevation of its own, so `AdminDeclined` is *inferred* from netsh's exit code and stderr; nothing to accept or decline. (1) Enable Cowork. The firewall add is refused for want of elevation, so the **Admin permission required** modal appears. (2) Quit Tandem and set the **read-only attribute on the file** `%LOCALAPPDATA%\tandem\Data\cowork-meta.json` (`attrib +r`). Use the attribute, not a deny-Write ACL on the file: denying Write leaves DELETE intact and the save's `MoveFileEx`/`MOVEFILE_REPLACE_EXISTING` still replaces the target. A deny-Write ACL on the *parent folder* works too (it blocks the `create_new` temp file); the folder's read-only *attribute* does not, because that attribute is not honored on directories. (3) Relaunch Tandem and press **Retry with admin**. Expect the enable to actually run: the inline error names the firewall refusal, not a `cowork-meta.json` write failure. Before #1560 the unwritable file short-circuited the command and the enable was never attempted, so the banner named the write instead. To see the success half you need a launch where the netsh add succeeds (elevated, with the modal's flag already on disk from step 1) — then the `Tandem Cowork*` rule appears in `wf.msc` and plugin entries land in the workspaces. The modal will not close on its own while the meta file stays read-only (`cowork_get_status` keeps reading `enabled: false`); dismiss it with Escape. Whether that persist failure should be fatal is #1559's question, not this one.
- [ ] **SUSPENDED (ADR-055), see the row above.** Cowork enable-persist failure (#1437). **Preconditions first — without all three this step passes while verifying nothing:**
  - **Launch Tandem elevated** (right-click → Run as administrator). `firewall.rs`'s `run_netsh` spawns a plain `netsh` with no elevation of its own, so on a normal launch the enable dies at the firewall `add` with the admin-declined error hundreds of lines *before* the persist step this item exists to exercise.
  - **At least one Cowork workspace** on the machine, so the enable actually walks workspaces.
  - **A Cowork session running**, so a Hyper-V vEthernet adapter exists with an IPv4 in a /20-or-narrower prefix — otherwise `detect_vethernet_subnet` fails first and you never reach the firewall step either.

  Then, in order — the clean run first, so the two outcomes are distinguishable:
  1. **Settings → Cowork → Enable** with everything writable. Expect success: box stays checked, the panel reads "Integration enabled: yes". *This is the control. Skip it and an admin-declined or no-adapter failure in step 3 is indistinguishable from the failure you are trying to observe.*
  2. Turn Cowork back off, then set the **read-only attribute** on `%LOCALAPPDATA%\tandem\Data\cowork-meta.json` (`attrib +r`, or tick **Read-only** on the *file's* Properties). Use the attribute, **not** a deny-Write ACL on the file: denying Write leaves DELETE intact and the save's `MoveFileEx`/`MOVEFILE_REPLACE_EXISTING` still replaces the target, so the step would pass while verifying nothing — measured in #1560, whose bullet above says the same. A deny-Write ACL on the *parent folder* works too (it blocks the `create_new` temp file); the folder's read-only *attribute* does not, because Windows does not honor that attribute on directories.
  3. Click **Enable** again. Expect a **red error toast** naming the firewall rule/plugin entries and telling you to try enabling again — not a green "enabled" state, and not a silent revert with the box unchecking itself.
  4. Restore write access and click Enable once more; confirm it succeeds normally.

  This is the one path in this feature the `windows-latest` CI leg only *compiles*, never *exercises* — it needs a human on real Windows.
- [ ] **SUSPENDED (ADR-055); this is item 1 of the re-enable checklist (#2134).** **The Cowork VM reaches :3479 with only Tandem's own firewall rule (Decision E).** Do not set `TANDEM_BIND_HOST` by hand (and since ADR-056 a non-loopback value is refused at start, so a re-enable that needs it also needs that flag). With Cowork enabled (elevated, as above), open a Cowork session and ask Claude to list your documents. Pass: Tandem's tools answer, meaning the VM reached :3479 through `host.docker.internal`. If they do not, the Cowork setup instructions (out of the README while dark) are incomplete, because nothing sets `TANDEM_BIND_HOST` automatically. Record the result either way: [decision E](reviews/2026-09-02-v1-review/decisions.md) is still marked Unknown pending this run.
- [ ] **Credentials survive a restart (#1761).** Store a token through the integration wizard's Advanced step, then quit and relaunch. **Credential Manager → Windows Credentials** must still list the `tandem-integrations` entry, and the `tandem` entry that holds the auth token **unless an npm install minted the token first**. Check the store itself: a working Cowork connection proves nothing here, because the auth token also falls back to a file. A missing `tandem` entry passes only when the npm install was set up before the desktop app's first launch, `%LOCALAPPDATA%\tandem\Data\auth-token` exists, **and** this launch's lines in `tandem.log` contain no `[tandem] keyring` line: the desktop then adopted the npm install's token and deliberately keeps it file-only, so both installs share one token (measured 2026-11-25 on a PC whose npm install predated the desktop app). On such a PC only the `tandem-integrations` entry proves the keychain round-trip; it goes through the same backend, so it must be present. A `[tandem] keyring` line means the keyring failed and the file is a fallback: fail. The log line only covers the launch that failed, so with no npm install a missing entry fails too: the file is a fallback some earlier launch wrote. #1761 added the round-trip test, and this row is its hardware half.
- [ ] **Chat-reply notifications (#2168).** Installed app, not a dev build (which posts as PowerShell). With Tandem in the background, ask Claude something in chat: a toast appears, the taskbar button flashes until you switch back, and the selected reply sound plays. Also preview two or three sounds in **Settings → Notifications** (the recordings are WAV files decoded by the webview; on Linux that goes through GStreamer's `wavparse`, so check the AppImage on a stock 22.04 too). Click the toast while it is on screen: Tandem comes forward with chat open on the reply's document. With **Settings → Notifications → I keep Tandem visible beside other apps** on, close Tandem to the tray from the taskbar's right-click **Close window** without clicking into it first, then ask Claude something: a toast still appears within about 2 s of the reply. WebView2 is never told the window was hidden, so this is the native-visibility poll working.
- [ ] **Multi-session ownership, the release that switches it on (#2358, ADR-054's flip amendment).** Run once, on the first release built with `OWNERSHIP_ENABLED = true`. (a) Re-run the ownership design's probes 1 and 5–12 (`docs/spikes/multi-session-ownership/README.md` §13) on the release build and record any that differ on #2358. (b) With a terminal Claude Code open on the previous release, install this one and leave the terminal open: its `tandem_checkInbox` is expected to keep working (#2782 measured this on Linux; on Windows the update can end the bridge, and then `/mcp` reconnects it); record any output-schema error. (c) The plan's manual check (`docs/plans/2358-ownership.md`, "Manual check (after both flips, before release)") runs on this build.
- [ ] **Never-signed-in Claude Code (#1780).** On an account where `claude` has never signed in, launch Tandem. Within about 10 s the empty state shows the sign-in message and **Check again**. Click it without signing in: the message returns within about 10 s. Quit Tandem without signing in and launch it again: the message returns, because the owed re-check is saved with the session rather than held in memory. Sign in with `claude`, click Check again: the chip clears and stays clear, and a new comment gets an answer. The unit layer drives the supervisor's half against a recorded envelope; this row is the only check that the MCP stream actually closes after the kill, which was read from `server.ts` and never measured.

## 2. macOS (real hardware, Apple Silicon)

This is the platform CI verifies most — `tauri-release.yml` checks codesign +
the notarization ticket + the sidecar JIT entitlement, and now also **boots the
bundled arm64 `node-sidecar` headlessly and waits for `/health`** (so "notarized
but dead-on-arrival", e.g. the #983 V8-init SIGTRAP, fails the build). What only
hardware can still prove is the Gatekeeper UX, the GUI window itself, the updater
against the *previous* version, and the OS-keychain round-trip (#428 closed with
exactly this residual).

- [ ] Download the `.dmg` from the release page **in a browser** (the quarantine attribute is the point — `curl` skips it).
- [ ] Open the dmg → drag to Applications → launch from Applications. **No Gatekeeper dialog at all** — "damaged", "unidentified developer", or needing right-click → Open all mean notarization regressed: stop and check [428-macos-notarization-runbook.md](428-macos-notarization-runbook.md).
- [ ] Sidecar healthy: **Settings → Help & about → Copy diagnostics** as on Windows.
- [ ] File association, warm start: double-click a `.md` in Finder with Tandem running — opens as a tab.
- [ ] File association, cold start: with Tandem quit, double-click a `.md` — Tandem launches and switches to the file. (Known limitation: `welcome.md` may flash first — that's documented behavior, not a failure.)
- [ ] Updater: previous version → update dot → install → restart → new version, document editable, **and no "Tandem may not have finished updating" banner** (#1118's false-positive mode).
- [ ] **The macOS floor guard (#2687). Never run on a Mac.** The refusal itself can only be seen on a Mac below the floor, and no release has one above macOS 11 yet. When one does: on a Mac below it, **Check for Updates** shows "Update Needs a Newer macOS" naming the floor, the app stays on its version, and `tandem.log` has `Update vX refused`. Until then, record only that a normal update on a supported Mac is not refused.
- [ ] **A local model on another machine asks for Local Network permission (v1.2, #2778). Never run on a Mac.** On macOS 15 or later, with the signed build from the release page, add a model at a private network address and send it a message. Pass: macOS asks to let Tandem find devices on the local network, and once allowed the model answers. If you can, also record what Tandem says when the permission is off (System Settings → Privacy & Security → Local Network). A failure affects only models on another machine.
- [ ] **⌘Q flushes unsaved edits (#1756).** Edit an open `.md`, then ⌘Q **within 10 s without saving**. Relaunch: the edit is present. One grep of `~/Library/Logs/…/tandem.log` for `Exit: sidecar shutdown complete`, and that line reads `verdict=Flushed`, `timed_out=false`, `owned_child=true` (see the Windows row for why it is one grep and why a dev build cannot satisfy it). This is the gesture that never raises `ExitRequested` — it reaches `applicationWillTerminate:` → `RunEvent::Exit` — so it is the one that proves the handler is on the right event. Activity Monitor shows no orphaned `node-sidecar`. (Row 5 of `docs/reviews/2026-09-02-v1-review/smoke-lines.md`.)
- [ ] Dock → right-click → Quit: the same verdict line.
- [ ] **External edits are still detected after a Tandem save (#1749).** Open a `.md` and save it once in Tandem. Then change it and save it in another editor. Pass: the external-edit banner appears. Tandem's own save is a tmp-and-rename, which left Linux's `fs.watch` on a dead inode until #1749 added the re-arm. macOS got the same re-arm without an APFS run.
- [ ] **Credentials survive a restart (#1761).** As on Windows, but check **Keychain Access** for the `tandem-integrations` and `tandem` items; the npm install's file is `~/Library/Application Support/tandem/auth-token`, and the same `[tandem] keyring` rule decides a missing `tandem` item. This is the OS-keychain round-trip the intro above names.
- [ ] **A force-quit app's sidecar (#1988).** With a document open, `kill -9` the Tandem app process, not `node-sidecar`. After 30 s, record whether `node-sidecar` is still alive (`pgrep -fl node-sidecar`; `lsof -iTCP:3479 -sTCP:LISTEN`). **Survival is the ACCEPTED result on macOS** (#1988, decided 2026-10-28): macOS has no parent-death signal, so the gap is accepted with relaunch recovery as its bound, and a survivor is recorded, not treated as a release stop. (A survivor that logs anything after the app died now exits, because its broken log pipe triggers a normal shutdown — `src/server/sidecar-pipe-guard.ts` — but an idle one stays.) Then relaunch Tandem. **Pass:** it starts, Copy diagnostics is healthy, and the old sidecar is gone. The new sidecar's startup `reclaimPorts` ends the old one, and that is the bound.
- [ ] **Another program on a port is left running.** Quit Tandem, run `python -m http.server 3479 --bind 127.0.0.1`, start Tandem. **Pass:** within about 15 s the "Server Error" window names the program and its PID, the program keeps running, and **Retry Server Start** works once you have closed it. Through 1.2.1 Tandem ended the program.
- [ ] **A launcher kill ends Claude (#1994).** With auto-launch on and Claude running, note the reaper's pid (`pgrep -fl tandem-reaper`) and the Claude under it (`pgrep -lP <reaper pid>`). Click **Restart** in the Claude panel. After 10 s, `ps -p <old claude pid>` shows nothing, exactly one `claude` runs under the new reaper, and `tandem.log` records the old reaper's exit as code 143 (or 137), never a null code. Then `kill -TERM <new reaper pid>`: within 6 s that Claude is gone and the ladder starts exactly one new Claude (`pgrep -fl claude`), never two. **Pass:** no `claude` is left reparented to launchd (`ps -o ppid= -p <pid>` never reads `1`). A `kill -9` of the reaper still orphans Claude on macOS (no parent-death signal): record it, it is the known residual, not a release stop. Until this row first passes, the only evidence for the macOS relay is CI's macos-latest run of `reaper/tests/term_relay.rs`, never the desktop app.
- [ ] **The marketplace plugin arms on a fresh profile.** On a Claude Code profile with no Tandem skill installed, install the `tandem@tandem-editor` marketplace plugin. Start a session with Tandem running and type `/tandem`. Pass: the first annotation you add wakes the session. Arming has been measured on Windows only. A typed `/tandem` emits no `PreToolUse Skill` event, so judge by the wake, not by hook logs.
- [ ] **Chat-reply notifications (#2168). Never run on a Mac.** CI compiles and unit-tests the macOS branch of `src-tauri/src/notifications.rs`; what macOS does at runtime has not been seen by anyone. Use the installed app, not `cargo tauri dev`, which posts as Terminal. Run it once with **System Settings → Notifications → Tandem** set to *Banners* and once with *Alerts*. With Tandem in the background, ask Claude something in chat:
  - a notification appears, the dock icon bounces, and the reply sound plays (WKWebView decoding the recorded WAV clips);
  - clicking the notification body brings Tandem forward and opens chat on the document the reply was about. This is the first notification of the absence, the one that carries the "Open chat" action;
  - the **Open chat** button, if macOS shows one, does the same;
  - step away again and let two replies arrive more than 30 s apart. Both notify; clicking the second may only bring Tandem forward, which is expected;
  - coming back to Tandem clears its notifications from Notification Centre.

  **Pass condition if clicks do nothing:** notifications, bounce and the reply sound still work, and clicking the dock icon still works. That is a degraded pass, not a release stop. Record it, because the action-button design rests on reading the notify-rust 4.18 and mac-notification-sys 0.6 sources, not on a run. Also send **Settings → Notifications → Send a test notification** while Tandem is frontmost and record where it lands; it may go straight to Notification Centre.
- [ ] **"I keep Tandem visible beside other apps" counts a minimised window as away (#2168).** Turn the setting on, minimise Tandem (⌘M) and ask Claude something: a notification appears. On macOS this still rests on WKWebView's own `visibilityState`, because minimising fires no resize event for the native read to catch, and no one has observed what WKWebView reports.

## 3. Linux (best effort, any box or VM)

- [ ] AppImage: `chmod +x`, launch, sidecar healthy via Copy diagnostics.
- [ ] **Sound in the AppImage (#2575).** Settings → **Notifications** → **Preview** plays the reply sound. The release's package smoke plays a WAV through the AppImage's GStreamer plugins but never starts the app, so this is the only check that WebKit finds them. A computer with neither PulseAudio nor PipeWire stays silent, by design.
- [ ] **Window close with no tray flushes unsaved edits (#1756, #2359).** Use the AppImage, never the `.deb`: removing the `.deb`'s `libappindicator3-1` dependency removes Tandem, and the code path is the same. Run `--appimage-extract`, move `squashfs-root/usr/lib/libappindicator3.so.1` aside (`AppRun` puts that directory on `LD_LIBRARY_PATH` and the binary's RUNPATH names it too, so `ldconfig` never lists it). Then find every system copy with `find / -xdev \( -name 'libayatana-appindicator3.so*' -o -name 'libappindicator3.so*' \) -not -path '*/squashfs-root/*' 2>/dev/null` (`/usr/lib/x86_64-linux-gnu` on Ubuntu, `/usr/lib64` on Fedora), note the paths, move each into a directory nothing searches (e.g. `~/appind-aside/`), and `sudo ldconfig`. Move the old `tandem.log` aside so every line in it is from this run, then launch `squashfs-root/AppRun`. **The gate is this run's own log, not `ldconfig -p`**: `tandem.log` must contain `System tray unavailable: no appindicator library could be loaded` line naming all four sonames. Without it a tray was built, closing hides rather than quits, and the row would pass falsely. Edit an open `.md` and close the window **within 10 s without saving**. The log then gains `No tray icon — exiting on window close` followed by `Exit: sidecar shutdown complete` reading `verdict=Flushed`, `timed_out=false`, `owned_child=true` (see the Windows row), in that order after the startup line. Relaunch: the edit is present. No orphaned `node-sidecar` in `ps`. Move the libraries back to the noted paths and `sudo ldconfig` afterwards. Before #2359 the app panicked at startup in this state, so the v0.30.0 smoke ran tray **Quit** instead. The AppImage bundles the library and the `.deb`/`.rpm` require it, so this row tests a contributor or broken-install state, not a normal one.
- [x] `.deb` and `.rpm` — **automated.** `tauri-release.yml`'s "Verify Linux packages install and load" step runs `scripts/smoke/linux-package-smoke.sh` against the freshly built artifacts, on every tag: the `.deb` in `ubuntu:22.04`, `ubuntu:24.04`, `debian:12` and `debian:13` containers, the `.rpm` in `fedora:44`. Besides install, linkage and uninstall it checks that an appindicator library the tray can `dlopen` resolves (`ldd` cannot see it), and prints which package supplied it: the real `libappindicator3-1` on Ubuntu, `libayatana-appindicator3-1` (through its `Provides`) on Debian. Nothing to do by hand; read the step's output. A `::warning::` about an ENVIRONMENT fault means a mirror or the container image was unreachable and that leg's package was **not** evaluated — re-run before trusting the build. On a Debian leg that matters most: those legs are the only check that the `.deb` still installs there at all.

  To run it yourself earlier (e.g. against a local `cargo tauri build`), see [spikes/linux-container-install-smoke.md](spikes/linux-container-install-smoke.md). Docker, no VM.

  Installing cleanly is not the bar. #1227 installed with exit 0 on both distros and then failed to launch on a missing `libxdo.so.3` — for nine releases, behind a fully green matrix. An undeclared runtime library is invisible to `dpkg`/`rpm` and only shows up when the dynamic loader runs, so the check that matters is `ldd` after a real install, not the installer's exit code.
- [ ] **A force-quit app's sidecar (#1988).** As on macOS, using `pgrep -fa node-sidecar` and `ss -ltnp 'sport = :3479'`, but the pass is stricter: **`node-sidecar` exits within 30 s of the `kill -9`.** On Linux the shell starts it through `tandem-reaper --exec-with-pdeathsig`, so it gets SIGTERM when the shell dies and runs its normal shutdown. Check `tandem.log` from the run before the kill: it must NOT contain "tandem-reaper does not support --exec-with-pdeathsig" (that line means the sidecar started without the trampoline and will survive). A survivor here is a failure of #1988, not an accepted gap. Then relaunch and check it starts healthy, as on macOS. Evidence before this row's first pass is in-repo only: `reaper/tests/exec_pdeathsig.rs` and a stand-in parent holding the sidecar's three pipes (exit 0 in 0.1 s), never the Tauri shell itself.
- [ ] **The marketplace plugin arms on a fresh profile.** As on macOS.
- [ ] **The README's Linux floor holds** on a real Ubuntu 22.04 desktop (a VM is fine). Launch the AppImage. Pass: the app starts and Copy diagnostics is healthy. `README.md` states glibc 2.34 with WebKitGTK 4.1 (Ubuntu 22.04+). The package smoke above checks the `.deb` in an `ubuntu:22.04` container, which has no desktop; this row is the AppImage on one. Until #2356 the README claimed glibc 2.31 (Ubuntu 20.04+). The v0.30.0 run on 20.04 refuted it: the AppImage exits on `GLIBC_2.33`/`GLIBC_2.34` not found, and the `.deb` can't install because 20.04 has no `libwebkit2gtk-4.1-0`. A failure on 22.04 means the floor has moved again; check the highest `GLIBC_` symbol across `tandem-desktop`, `tandem-reaper` and `node-sidecar`, since any one of them sets the floor.

## 4. npm path (any platform)

- [ ] **An npm `tandem` does not displace a running desktop app (#1758).** Run this first, **with the desktop app still running**, then quit the app before the rows below. Run `npm install -g tandem-editor@<new version>`, then `tandem`. Pass: it exits 1 with `Tandem is already running at http://127.0.0.1:3479`, the desktop app's open document is still editable, and `node-sidecar` keeps the PID it had before (`Get-Process node-sidecar`, or `pgrep node-sidecar`). Before #1758 the npm server's start killed the desktop's sidecar.
- [ ] `npm install -g tandem-editor@<new version>` → `tandem` starts the server (it prints the editor URL first, then a note that the desktop app is the primary form factor — that note is a *recommendation*, not a deprecation notice, and the comment above that string in `src/cli/start.ts` records why it is deliberately not phrased as one; the browser UI is **kept** — decided 2026-08-18 in #1467, with the reasoning recorded in `docs/roadmap-history.md` under #477); the editor loads at `http://127.0.0.1:3479`.
- [ ] `tandem doctor` — run in a **second terminal while the server from the previous step is still running** (otherwise the ports check fails). Exits **0** with **no** `[FAIL]` lines. The two that used to be expected here — `node_modules/` and `.mcp.json` — both check the current working directory, which is never the source repo for a global install, and both now report as skipped instead. A `[FAIL]` on either is a regression, not the baseline. Everything else `[PASS]` or `[WARN]` (warnings acceptable, as in section 1).
- [ ] **Ctrl+C keeps the open documents (1.2.1), on Windows above all.** With `tandem` running in a terminal, open two files, type in one without waiting for a save, and press Ctrl+C. Start `tandem` again: both tabs are back in the same order, with the typed text. Automated on Linux only (`tests/server/shutdown-signals.test.ts`).

## 5. Release-candidate extras (RC tags toward v1.0 only)

The per-release sections above test updating **to** this release from the
previous one. The RC pass also has to prove this release can update **forward**
— the seam users actually hit after launch — and exercise the [license gate](glossary.md#licensing-gate)
before it meets a paying user.

- [ ] **Forward-update** (#2280; Windows + macOS). Goal: verify an installed
      build updates itself to the RC through the RC's own signed manifest. On a
      test machine or VM, from a checkout of the RC tag, build the staging
      channel against the RC's per-tag manifest:
      `npm run build:tauri:staging -- --manifest-url https://github.com/bloknayrb/tandem/releases/download/<RC tag>/latest.json`.
      The staging build's shell version is `0.0.1` and it is otherwise the RC's
      code, so the RC reads as newer with nothing re-signed. Install it, then
      confirm: update dot appears → install → restart → the **installed app's**
      version (Settings → Apps, or Get Info on `Tandem.app`) reads the RC's, not
      `0.0.1`, and **no** "may not have finished updating" banner appears. About
      proves nothing here: it shows the version compiled into the checkout, which
      is the RC's before the update too. (Watch the window;
      a successful update logs nothing at the release log level, see
      [what the v0.25.0 run settled](#what-the-v0250-run-settled)). There is
      still no runtime updater-endpoint override: *decided 2026-10-22 (Bryan)*,
      a runtime override in shipped builds would add attack surface to the
      updater, so the redirect is a build-time `--config` overlay the release
      workflow never applies. What the staging build is and is not:
      [bad-release-runbook.md](bad-release-runbook.md#the-staging-update-channel).
      It exercises the **public** route only. Once `LICENSE_UPDATE_ENDPOINT` is
      set (#1116 L3), run it on a trialing device, which still takes that route;
      putting the entitlement check in the loop needs a staging Worker, which
      does not exist yet. (Added 2026-06-11; made runnable by #2280.)
- [ ] **v1.0 setup walkthrough** (#2198; Windows + macOS): `isV1Release`
      rejects an rc, so launch the RC with `TANDEM_FORCE_V1_WALKTHROUGH=1`
      on a profile that has a working 0.x setup. Expect: the wizard opens
      pre-filled; Tandem's Claude is held (Start shown, no hello yet); closing
      it and relaunching brings it back; **Keep this setup** closes it and —
      with "Start automatically" — starts Tandem's Claude; relaunching shows
      no wizard. (No hello on the rc: the greeting's v1.0 re-arm ignores
      release candidates, and the force switch is the walkthrough's alone.) Check `integrations.json`
      still holds the working directory and token ref it had before.
      Re-check on the 1.0.0 build itself without the variable — there the
      hello follows the release, once.
- [ ] **License gate ON** (#1116, #1521; Windows + macOS minimum). This is
      the most user-hostile path the product ships; it must not run for the
      first time on launch day. On a gate-enabled build, run each step below.
      The full checklist, with setup notes, is
      [#2204](https://github.com/bloknayrb/tandem/issues/2204).
      - [ ] **Trial end.** The trial banner appears → end the trial (rewrite
            `trial.json`'s `firstRunAt` more than 14 days back) → the **editor
            stays editable** and only the AI is off: the AI pill reads "AI off",
            the rail notice (open the right rail) says "AI features are off",
            the chat composer is
            disabled, and accept/dismiss on existing annotations still work. A
            Claude Code session gets the licence message, not "server not
            running".
      - [ ] **Trial end while Tandem's Claude runs.** The running child is left
            alone, and its next tool call returns the licence message. After a
            stop, a restart is refused and the pill never offers Restart, even
            inside the client's licence-poll lag.
      - [ ] **Activation, Settings path.** Paste a **real signed license**
            (`scripts/sign-license.ts`) into Settings → License: the AI-off
            notice clears, chat re-enables, and Tandem restarts its Claude by
            itself within about 5 s.
      - [ ] **Activation, CLI path.** With Tandem running, `tandem activate
            <key>` prints "picked the license up straight away", and Tandem
            restarts its Claude by itself within about 5 s (#2205).
      - [ ] **Activation, CLI path with Tandem quit.** Quit Tandem, then run
            `tandem activate <key>`: it writes the key directly (no "picked
            the license up" line), and the next launch is licensed.
      - [ ] **Unverifiable holder.** A damaged `license.json` shows the "License
            not verified" copy (or "couldn't read it"), never "unlicensed"
            and never a buy link. The
            Settings form heading "Activate a license" is expected.
      - [ ] **Updates.** With the key active, the app runs and the updater's
            entitlement check succeeds.

## Recording the result

Note the outcome (platforms covered, anything skipped, anything found) in a
comment on the release's tracking issue or the release PR. A skipped platform
is fine when stated; an unstated skip reads as "verified" and isn't.

## What the v0.25.0 run settled

v0.25.0 (2026-09-06), run 2026-09-09. **§1's updater row was EXECUTED — the first
time since it was written.** Nothing else in §1 was run, and §2/§3/§4 were not run.

**Updater row: v0.24.1 → v0.25.0, PASS. No "Tandem may not have finished updating"
banner appeared.** That closes [#1596](https://github.com/bloknayrb/tandem/issues/1596)
and is the first hardware exercise of #1118's false-positive mode.

Recorded precisely, because the criterion asked for it:

- **From** v0.24.1 (installed NSIS build, `tandem-desktop.exe` ProductVersion `0.24.1`)
  **to** v0.25.0, taken through the in-app banner's *Restart to install*, against the
  public `releases/latest/download/latest.json` manifest.
- Pre-state verified clean: no `update-pending.json` in `%APPDATA%\com.tandem.editor`.
- Post-state: `tandem-desktop.exe` reports `0.25.0`, marker absent, and `tandem.log`
  carries **no** `Pending-update marker survived an update` line.
- The banner was observed absent **on screen**, by a human, which is the half no log
  can supply — see the next paragraph.

**A future operator cannot confirm this row from the log alone, and must watch the
window.** `evaluate_pending_update_marker` logs its two verdicts at different levels:
`MayHaveFailed` is a `warn!`, but `Completed` is an `info!` — below the release
`LevelFilter::Warn` floor. So a *successful* update writes **nothing**, and the marker
is cleared unconditionally on both paths, so its absence proves nothing either. The
usable rule is one-sided: the `warn!` line present means the banner fired; absent plus
a human confirming a clean window means it did not. Grepping for a success line finds
nothing and reads like a failure — the same trap the §1 quit-flush row documents for
`Exit: stopping sidecar gracefully`.

**The run also caught [#1762](https://github.com/bloknayrb/tandem/issues/1762) live**,
which had been a code-reading claim. On the real upgrade `tandem.log` recorded:

```
[2026-09-10][01:22:37][app_lib][WARN] Sidecar exe not on disk at
C:\Users\blokn\AppData\Local\Tandem\node-sidecar-x86_64-pc-windows-msvc.exe
  — skipping unlock wait (packaging bug?)
```

`sidecar_exe_path` built `node-sidecar-{TARGET_TRIPLE}.exe` while the bundler installs
plain `node-sidecar.exe`, so `wait_for_sidecar_unlock` returned `true` without waiting.
Documents were open at the time, which is exactly the condition #1762's fix
asks a checklist line to create. **The update still succeeded and the sidecar binary
WAS replaced** (its mtime moved), so the NSIS `PREINSTALL` kill hook held on this run —
which bounded #1762's impact rather than dismissing it: the unlock wait was dead code, and
the kill hook was the only protection. **Fixed in #1762** — both the spawn site and
`sidecar_exe_path` now take the installed name from one `SIDECAR_BIN_NAME` const, and a
missing exe reports still-locked in a release build. The row above is the re-check.

**Not exercised, and worth naming:** the half-install residual `classify_pending_update`
documents — NSIS replacing `Tandem.exe` but not `node-sidecar.exe`, which classifies as
`Completed`. Both binaries were replaced here, so that path remains untested.

## What the v0.24.1 run settled

v0.24.1 (2026-08-23). **§0 executed and passed in full. §4 was executed in part.
§1 Windows, §2 macOS and §3 Linux-by-hand were NOT RUN — no operator at the
hardware.** The full record is on PR #1595.

**§1 is the consequential gap, and it is the same gap as v0.24.0's.** The updater
row is the only check that can catch #1118's false-positive mode — the "Tandem may
not have finished updating" banner firing after a *successful* update — and that
banner is now two releases old without ever having been exercised against a real
upgrade. v0.24.0's record already named this as the gap; carrying it a second time
turns "not yet verified" into a standing condition, so it now has a dated tracked
home in [#1596](https://github.com/bloknayrb/tandem/issues/1596) rather than a
caveat repeated each release. If it misfires it reaches every
user at once.

§4 is partial, not passed: the global install was upgraded and `tandem doctor`
returned no `[FAIL]` with `Global tandem-editor@0.24.1 matches this build`, but the
"`tandem` starts the server and the editor loads" row was **not** run — a v0.24.0
instance held 3478/3479 and killing a live port holder was not worth the row.

Three things this run established:

- **§0's green summary is not the same as §0's evidence, and two of its rows only
  look checked.** The macOS arm64 launch-smoke row was confirmed from the step's own
  output (`ok: our sidecar booted + /health returned status=ok`) rather than from the
  job's overall conclusion, and the Linux container row from `RESULT: PASS` on both
  images **with no emitted `ENVIRONMENT` warning** — the fault mode where the mirror
  is unreachable, the package is never evaluated, and the step still reports success.
  Reading the conclusion instead of the output would have passed both rows either way.
- **`tauri-webdriver.yml` (since retired, #1345) is confirmed still disabled by the absence of a run**, not
  by reading the workflow: no run exists for `v0.24.1`, the last being v0.20.1. That
  is the only check the box's wording actually permits, and the distinction matters
  because a re-enabled workflow that then fails would look identical from the file.
- **A red macOS `rust-test` leg preceded this cut and was a test defect, not a
  product one.** `single_flight::tests::a_panicking_leader_does_not_wedge_followers`
  co-ordinated four threads with a fixed sleep; a macOS runner descheduled a follower
  past the leader's `Drop`, so it correctly started its own flight and returned a
  value the test forbids. Neutering the fix survives 15 of 15 runs on Windows — the
  control cannot discriminate there, which is why only macOS ever saw it. Injecting
  the delay the runner imposed reproduced it 5 of 5 and the fix passed 8 of 8 (#1594).

## What the v0.24.0 run settled

v0.24.0 (2026-08-21). §0 and §4 executed and passed on Windows 11 Pro (26200);
**§1 Windows desktop was not run, and §2 macOS / §3 Linux were skipped for want of
hardware.** The full record is on PR #1586. §1 is the consequential gap this time
rather than §2: the updater row is the only check that can catch #1118's
false-positive mode, where the "Tandem may not have finished updating" banner fires
after a *successful* update. That banner is new in this release, and if it misfires
it reaches every user at once.

Three things this run established:

- **The Windows signing leg is a real flake vector, and its failure carries no
  diagnosis.** `sign.exe` (Azure Trusted Signing) failed on `tandem-reaper`
  immediately after signing `node-sidecar` in the same job. tauri swallows the tool's
  output, so the log says only ``failed to run …\sign.exe`` — nothing about auth,
  quota or throttling. What made "transient" the right call rather than a guess was
  the *diff*: nothing in `v0.23.0..HEAD` touched `tauri-release.yml`,
  `tauri.conf.json` or the signing config, and the same leg was green at v0.23.0. A
  single `gh run rerun --failed` passed. **A second occurrence makes "transient" the
  wrong diagnosis** — at that point capture `sign.exe`'s own output before re-running.
- **A failed leg leaves a partial draft that looks ordinary.** The draft sat at 13
  assets with `release-check` red and `verify-release-manifest` *skipped* — and a
  skipped verifier is not a failing one, so nothing in the run summary shouts. The
  asset count is the tell, which is why the manual 1-release / 17-assets / 11-keys
  confirmation is worth keeping even now that `create-release` made the split-draft
  race structural.
- **§4's boot log is worth reading, not just its exit code.** `doctor` exited 0 with
  no FAIL while the server had already logged
  `integrations.json schemaVersion 4 is newer than this Tandem build supports (3)`
  and disabled the launcher [supervisor](glossary.md#supervisor). That one traced to a **paused, unmerged
  branch** (`db14a9b`, #1265 Codex) that wrote the file on 2026-08-04 —
  `INTEGRATIONS_SCHEMA_VERSION` has been `3` since it was introduced and no shipped
  path writes `4` — so it is local residue and the forward-compat guard behaved
  correctly. But `doctor` has no row for it, so the exit code alone would have
  reported a degraded launcher as clean.

## What the v0.23.0 run settled

v0.23.0 (2026-08-18). §1 and §4 executed on Windows 11 Pro (26200); §0 and §3 are
automated and were green; **§2 macOS was skipped — no Apple Silicon hardware.** What
that skip leaves unverified is narrow and worth naming, because CI now covers most of
it: codesign, the notarization ticket and the arm64 sidecar boot smoke all passed in
`tauri-release.yml`, so what nobody checked is the Gatekeeper UX, the GUI window
itself, the updater from the previous version, and the keychain round-trip.

§1 passed on every item except two that were not run and are recorded as deliberate
skips: the **fresh NSIS install from the release page** (the machine updated in place
instead) and **uninstall → reinstall** (destructive to a working install). The updater
was exercised the way the v0.22.1 run established — a real v0.22.1 baseline already
installed, updated via the in-app prompt. SmartScreen did not appear at all. File
association passed cold and warm.

Three things this run established:

- **`tandem doctor` from a global install now exits 0 outside the checkout**, and that
  is the new baseline rather than a change to note once. `node-modules` and `mcp-json`
  report as skip-shaped **passes**; a `[FAIL]` on either is a regression. The instruction that stood
  here before #1470 told the operator to expect two failing rows and tick the box, which
  would now train them straight past a real fault. Measured here: 16 PASS, 6 WARN, 0 FAIL, exit 0.
- **§4 cannot run while the desktop app is running.** Both bind 3478/3479. The
  certification that stood here — "the npm server retries for 30s and gives up rather
  than displacing the app. Correct behaviour" — **is withdrawn: it never matched the
  code.** The store-lock retry ran first and then `freePort` SIGKILLed the desktop's
  sidecar anyway (#1758). Since that fix §4 identifies the holder over `/health` first
  and **refuses with a named message**, killing nothing — so the section still has to be
  run with Tandem quit, but the failure is now loud instead of destructive. Killing the
  `tandem` wrapper does **not** kill the node child it spawned, which will then take the
  ports the moment the app releases them. Confirm with `Get-Process node-sidecar` and
  `Get-NetTCPConnection -LocalPort 3478,3479 -State Listen` before and after.
- **The orphan check has a positive identity, not just a name.** The sidecar is
  `node-sidecar` (Tauri `externalBin`), distinct from the several `node.exe` under
  `C:\Program Files\nodejs` that Claude Code and MCP servers keep alive regardless.
  Checking the two commands above is more reliable than reading the Task Manager list.

## What the v0.22.1 run settled

v0.22.1 (2026-08-13) was the first cut with §1 executed end to end; results are on
PR #1430. Four things it established that no prior cut had, kept here because each
one changes how a future run should be done:

- **Test the updater against a real previous-version baseline**, not against the
  diff. The v0.22.1 run installed 0.22.1 → verified → reinstalled 0.22.0 from its
  own release → published → updated. That costs one extra install and forfeits
  nothing. Arguing the upgrade path from the diff is not the same check.
- **Open and inspect the signed installer.** This is the only check that covers
  `dist/stdio-bridge/` — new in v0.22.1, and its absence degrades silently to bare
  `npx` behind a `log::warn!`, which is the exact bug that release fixed.
- **An upgrade does not repair an already-broken Claude Desktop entry — true as of
  v0.22.1, since superseded.** The boot sweep repaired stale *absolute* paths and
  deliberately skipped bare `npx`, because Tandem emits that as a considered
  fallback; affected users had to re-run `tandem setup --apply`. The sweep now
  converges a bare-`npx` **Claude Desktop** entry onto the absolute pair, gated on
  a recognised `env` and a durable bridge path, so from the next release this
  finding no longer holds for that target. It still holds everywhere else — the
  entry in `~/.claude.json`, and any entry whose `env` Tandem did not write.
- **A Windows matrix leg failing inside Azure Trusted Signing is a re-run, not a
  burned tag.** The discriminator is whether the *same commit* passes on retry.

## Related

- [Releases and operations map](maps/releases-and-ops.md) — the release skill, the signing runbook and the v1.0 gates.
- [The release skill](../.claude/skills/release/SKILL.md) — the steps that produce the build this checklist checks.
- [macOS signing and notarization runbook](428-macos-notarization-runbook.md) — what to do when a macOS signing row goes red.
- [Troubleshooting](troubleshooting.md) — the user-facing fixes several rows link to.
- [Roadmap: v1.0 exit criteria](roadmap-v1.md#v100-exit-criteria) — the deeper one-time gates this pass does not replace.
- [Data locations](data-locations.md) — where `tandem.log`, sessions and credentials live when a row says to look.
- [Glossary: ships dark](glossary.md#ships-dark) — why several rows check that a feature is absent.
