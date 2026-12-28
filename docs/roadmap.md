# Roadmap

[Home](README.md) › [Releases and operations](maps/releases-and-ops.md)

This file holds only what is **ahead**. What shipped is in [CHANGELOG.md](../CHANGELOG.md). The
run-up to v1.0, with its exit criteria, is in [roadmap-v1.md](roadmap-v1.md), and every older plan
is in [roadmap-history.md](roadmap-history.md).

**Keeping it true.** When something ships, delete its line here: CHANGELOG already records it.
When an issue closes, remove it in the same PR or say what replaced it. A new item takes a place in
a release only by moving another one out, when Bryan adds it, or goes under Later. Check an issue's state on GitHub
rather than trusting a status recorded here.

_Last reconciled against the tracker: 2026-12-28 (v1.4.0 is the latest release)._

## Next release, whichever comes first

**In if ready, otherwise the one after:**

- **Tandem's own Claude inherits every API key in the environment** (#2479).
- **OpenCode** (#2764) stays open until the version Tandem runs has been tried again on a real desktop.

## 1.5: editing a .pmd on its pages, and handling crashes and changed files better

Page editing on Windows and the lost-tabs fix hold the release. Anything else here that is not ready
moves to the next one. An item without an issue gets one when its work starts.

- **The pages become the editor** ([ADR-063](decisions.md#adr-063-editing-a-pmd-on-its-laid-out-pages)):
  paragraphs and headings first, on Windows (#2865). Lists, quotes and tables follow, in 1.5 only if ready.
  macOS gets it only after the fidelity checks pass there (#2866). Not in 1.5: Chromium on
  Linux (#2864), and the Linux desktop app, whose WebKitGTK engine has no fidelity check yet.
- **Tabs come back after a crash** (#2900): a file opened a few seconds before one is lost today.
- **Text size, quickly:** a smaller/larger control beside Small, Medium and Large in the **Display** menu, with
  more sizes, a reset and shortcuts.
- **A visible zoom level and reset** in the desktop app, which also fixes the saved zoom drifting (#2862).
- **Side by side when a file changed on disk.** **Compare** shows one column today, for `.md` and `.txt` only, and
  you choose outside it. `.pmd` joins only if both sides can be read the same way.
- **Telling the user when a comment's text changed on disk.** Claude is told (`anchor: "degraded"`); the
  user is not.
- **Remove the old plugin monitor** (`src/monitor/`, `tandem monitor`): the Claude Code plugin stopped using
  it in 1.3 (#2015), and older plugins run the copy in their own pinned npm version.

## 1.6: cloud model keys

- **OpenAI, Gemini and Anthropic keys**, with the adapter behind them. On hold since 2026-12-24 by Bryan's
  decision, until Bryan accepts the risks, and hidden in the product until they work
  ([ADR-039](decisions.md#adr-039-non-mcp-model-providers-local-slice-v10-cloud-slice-v11), P4).

## Later

Not scheduled, in no order.

- **Opening `.tex` files.** Formulas inside Markdown already work.
- **Exporting an annotated document as PDF**, for formats other than `.pmd`.
- **How a save replaces the file** (#2274): it loses some file metadata, such as Finder tags.
- **Dependency majors:** TypeScript 7 (#1857).
- **Serving the new MCP protocol** alongside the old one (#1505), and what depends on it: event
  subscriptions (#2781) and a skill served over MCP (#2582).
- **The non-loopback bind** (#2141, ADR-056), with the #1906 decision behind it. Built, and switched off.
- **Remote access for cloud-only Claude surfaces (Claude Duet, mobile without Desktop) through a sign-in relay.** Tracked in #2739. Not supported; [integrations.md](integrations.md) still lists claude.ai web chat as not supported, deliberately left as is for now (Bryan, 2026-12-11). One observation, not a support claim: on 2026-12-11 a claude.ai cloud session with Claude Desktop running on the same computer reached Tandem through Desktop's local MCP entry. Claude Duet runs on its own cloud computer and could not reach Tandem, even when opened inside Claude Desktop (Bryan's test, 2026-12-11). The shape on the table: Tandem opens an outbound connection to a Cloudflare Worker on `tandem.ink`, which serves as a remote MCP connector with its own OAuth sign-in (the per-user sign-in claude.ai offers; a connector with no sign-in is open to anyone holding its URL, so the relay must never run without one) and delivers calls to a dedicated listener or gateway on the user's computer. Sign-in need not mean user accounts: the open option is a one-time pairing code that Tandem shows. Using the licence key itself is weaker, since it is a signed document rather than a secret and carries the buyer's email ([licensing-explained.md](licensing-explained.md)). Never deliver into, tunnel to or forward to the existing `127.0.0.1` listener: a loopback caller needs no token and gets write access (the ADR-056 warning). The remote listener treats every caller as remote and offers a narrowed tool set, because `tandem_open` has no root containment (#1666) and callers can name write destinations (#1654). Shipping it is a new AI surface that joins `aiRefusal()` (Critical Rule 9 in CLAUDE.md), reopens #1952 under its stated condition and needs its own entries in [security.md](security.md#open-findings). Not scheduled.
- **Merging a file that changed on disk:** picking change by change, or a three-way merge. Today it is
  compare, then keep or reload.
- **RANGE_MOVED auto-retry.** The caller retries with relocated coordinates today.
- **Document groups:** named groups, cross-reference tools, split panes.
- **Review mode:** a threshold banner and document dimming.
- **Linux tray** on GNOME without a StatusNotifier host, where closing the window can leave no way back but
  the app grid (noted in #2359).
- **A standalone mode** with a direct Anthropic API connection and no MCP client.
- **Open issues carried over from the v1.0 list:**
  - Claude: #2484 (an acknowledged chat message left unanswered), #2041 (Windows gives Claude no time to
    finish on a forced shutdown), #1335 (a plugin that carries its own files) and #1704 (setup paths that
    can't work).
- **Also open:** more AI clients validated, server auto-stop on idle, an authorship gutter, author avatars,
  compact density, a mobile layout, a PWA, spreadsheets, drawing, and a code editing mode.

## Not doing

- **Word (`.docx`) files**, and SuperDoc as an engine for them.
- **Accounts or a sign-in** to use Tandem.
- **Obsidian vault features.** Tandem warns once per open when a `.md` holds a `[[…]]` wikilink (#1827).
- **Several people in one document**, and emoji reactions.
- **Client-side rollback** after an update ([ADR-043](decisions.md#adr-043-updater--no-rollback-no-in-updater-post-restart-health-probe-v1)).

## Dated checkpoints

Each has a tracked issue. At its date the outcome is keep, replace or retire.

| Date | Issue | Checkpoint |
|---|---|---|
| monthly (next 2027-01-24) | #1506 | Has Claude Code gone modern-only? Last full pass 2026-12-24: no |
| 2027-01-31 | #2245 | Accepted: issuance Worker KV double-mint / refund race |
| 2027-01-31 | #2886 | Keep or retire the off side of `OWNERSHIP_ENABLED` |
| 2027-02-01 | #2340 | Accepted: issuance delivery check ignores an old adjustment failure |
| 2027-02-01 | #2341 | Accepted: issuance Worker signature window widened |
| 2027-02-24 | #1599 | Accepted: config-mutation lost-update race |
| 2027-02-26 | #1633 | ui-inspector screenshots on Windows |
| 2027-02-27 | #2593, #2600 | Context audit; the Dependabot knip hold |
| 2027-02-28 | #1671 | Accepted: caller-named write destinations |
| 2027-03-13 | #1363 | Native theme push on Linux; sooner if tao in `src-tauri/Cargo.lock` passes 0.37.1 |
| 2027-03-17 | #2752 | Whether to widen the audience beyond Claude users |
| 2027-03-31 | #2887 | Keep or retire `ACP_ENABLED` / `CODEX_AGENT_ENABLED` |
| 2027-04-22 | #2278 | Accepted: Windows DACL and ownership not kept on save |
| 2027-04-28 | #2323 | Accepted: the signing job shares a runner with the npm build |
| 2027-04-30 | #2797, #2687, #2373 | Node 22 ends; rotate the Linux smoke images |
| 2027-05-24 | #2554 | Accepted: the cloud review holds the subscription token |
| 2027-06-30 | #2888 | Keep or retire the Cowork cleanup code |
| 2027-10-24 | #2555 | Renew the cloud review's token |
| 2028-03-31 | #2795 | The next yearly Node move in the desktop app |

## Still unchecked from v1.0

These are the main [exit criteria](roadmap-v1.md#v100-exit-criteria) that v1.0 shipped without showing
to hold; the full list, with the smaller platform rows, is there. None blocks a release. When a run
shows one, delete its line here.

- **macOS on real hardware:** install, update and first-run setup (#2034), and stopping Tandem's Claude
  with the app (#1994).
- **Setup on every platform:** the first-run wizard with the operating system's key store, and the tutorial,
  in the desktop app.
- **Claude Code versions:** the connect, wake and reply loop on the current release and the previous minor
  (with #1506's monthly check).
- **Licensing on a real build:** the
  open items of [licensing-operations.md §8](licensing-operations.md#8-pre-launch-gate-all-of-these-before-a-stranger-can-pay) are listed there.
- **The in-app update on Linux**, and the banner for an update that may have failed.
- **Screen readers:** full Narrator and VoiceOver walkthroughs ([a11y-gate-results.md](a11y-gate-results.md)).
- **A local model with the network off**, end to end with Ollama.
- **The observer soak:** six documents, an hour, network drops.
- **Uninstalling** leaves nothing behind in Claude's configuration.
- **The bad-release runbook** has not been rehearsed (#2280).
- **The offer to beta testers** is not confirmed to read the same in README, ADR-040 and the app
  ([licensing-operations.md §1c](licensing-operations.md#1c-the-cohort-problem-settle-this-before-the-flip)).

## Integration Policy (ADR-038)

Tandem's integration contract is **MCP**. The default integration is **Claude** (Claude Code
and Claude Desktop). It is what we recommend and test against, and Claude-specific extras
are built around it. Any MCP-capable client can connect to the same endpoint and use the same
tools. Other clients are best-effort: compatible with the MCP contract, but not validated.

Four push paths wake a Claude session, and none is the default at setup:
- **[Self-armed `/api/wake` watch](glossary.md#wake-watch)** (ADR-049). It is recommended first, but only where Claude Code offers a Monitor tool.
- **[Plugin wake](glossary.md#plugin-wake)**: a Claude Code mod in the Tandem plugin.
- **Opt-in [channel shim](glossary.md#channel-shim)** (`--with-channel-shim`), which is the fallback.
- **[Supervisor](glossary.md#supervisor) stdin**, for auto-launched sessions.

An OpenCode the user opened is woken by a small plugin that setup adds to OpenCode's own settings folder.

Pull (`tandem_checkInbox`) is always authoritative. Integration setup runs through the
wizard, and Tandem never adds an integration without it. (The boot sweep does rewrite Tandem's
own existing MCP entries to keep them converged.) The browser UI stays: removing it would need
a fresh decision, the install matrix, and an announcement (#1467). Full policy:
[ADR-038](decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration).

## Known Limitations (v1)

These are intentional scope boundaries, not bugs:

- **No `.docx`.** Release builds open `.md`, `.txt`, `.html` and Portable Markdown `.pmd` (`.html` opens read-only; a `.pmd` is never autosaved). Word files are not planned.
- **No Cowork setup.** Tandem does not set itself up inside Cowork, Claude Desktop's separate agent mode, and Cowork is not a supported surface (ADR-062).
- **No LAN exposure.** Tandem listens on this computer only; a non-loopback `TANDEM_BIND_HOST` is refused at start (ADR-056).
- No spreadsheet-style formulas in tables
- No `.xlsx`/`.csv` support
- No drawing/freeform annotation
- **One human per document.** Several Claude sessions can connect at once (ADR-045), but there is no multi-human collaboration.
- **Documents over ~50 pages.** Tandem warns Claude when one opens. The perf gate passed at ~50 pages on one Windows machine, and larger documents are unmeasured.
- No plugin/extension architecture — custom extensions require code changes

## Related

- [Roadmap to v1.0](roadmap-v1.md): the exit criteria and how v1.0 was reached.
- [Releases and operations map](maps/releases-and-ops.md): the release checklist, gate results and runbooks.
- [CHANGELOG](../CHANGELOG.md): what has already shipped.
- [Roadmap history](roadmap-history.md): the full roadmap as it stood on 2026-09-28, frozen.
- [Decisions](decisions.md): ADR-056 holds the re-enable checklist for what is switched off.
- [Release smoke checklist](release-smoke-checklist.md): how each tagged build is checked on real machines.
- [Glossary → Ships dark](glossary.md#ships-dark): which features are built but switched off.
