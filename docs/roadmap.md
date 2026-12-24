# Roadmap

[Home](README.md) › [Releases and operations](maps/releases-and-ops.md)

This file holds only what is **ahead**. What shipped is in [CHANGELOG.md](../CHANGELOG.md). The
run-up to v1.0, with its exit criteria, is in [roadmap-v1.md](roadmap-v1.md), and every older plan
is in [roadmap-history.md](roadmap-history.md).

**Keeping it true.** When something ships, delete its line here: CHANGELOG already records it.
When an issue closes, remove it in the same PR or say what replaced it. A new item takes a place in
a release only by moving another one out, or goes under Later. Check an issue's state on GitHub
rather than trusting a status recorded here.

_Last reconciled against the tracker: 2026-12-24 (v1.2.1 is the latest release)._

## 1.3: Codex, .pmd pages and foundations

Nothing new joins this release. The aim is to publish before 2027-01-27, when the promised fixes for
the MCP SDK that Tandem uses today can end (#2581). What is left of it:

- **Scratchpads come back after a restart** (#2361).
- **Codex.** Tandem wakes a Codex session you opened (#2800), setup connects it, and the desktop app
  can run it as Tandem's assistant. The last part needs a run on Windows with a real OpenAI sign-in,
  and an accepted entry in [security.md](security.md#open-findings) for what a document's text can
  steer it into. If either is missing when the rest is ready, 1.3 ships with that part off.
- **A `.pmd` file's real pages** beside the text, following edits (#2798).
- **Fix:** a `.pmd` save that rewrites HTML tags (#2788).
- **Word support is removed** (#2801). It has been off since 0.28.
- **MCP SDK v2** (#2796), with the same protocol on the wire. Needs a run with Claude Desktop and the desktop app.
- **Node 26 in the desktop app, macOS 13.5 or later** (#2742, #2794). Node 22 ends on 2027-04-30.
  Needs a run on a real Mac.
- **OpenCode** (#2764) stays open until the version Tandem runs has been tried again on a real desktop.

## 1.4: lost work

**1.4 waits for these:**

- **Unsaved edits in a document too large to reopen** are deleted after 30 days (#2619).
- **A document can outgrow the sync limit while open**, and then stops syncing (#2618).

**In if ready, otherwise the next release:**

- **Tandem's own Claude against current Claude Code:** #2727, #2678, #2387, #2339 and the rest of #2145,
  tested together and decided once. #2479 (it inherits every API key in the environment) belongs with them.
- **Export your comments from the app.** Today only an AI client can, through `tandem_exportAnnotations`,
  so someone without a licence can't get a review out (no issue yet).
- **One access token per computer** (#2570).
- **`.pmd` saves:** a bold or italic that can't be written blocks the whole save (#2799), and a save
  drops the file's recorded page layout (no issue yet).
- **A leaked licence key stays revoked after a restore** (#2744).
- **Claude Code mods as a wake path** (#2015): one experiment, then keep or drop.

## 1.5: editing a .pmd on its pages, and reviewing direct edits

None of these has an issue yet; file one when its work starts.

- **The pages become the editor:** paragraphs and headings first, then lists, quotes and tables.
  Building starts once 1.3 is out. macOS gets it only after the fidelity check passes on a Mac.
- **PDF export** of those pages.
- **Comments in the file:** a `.pmd`'s own comments show in the margin as private notes, and Tandem's
  comments are written into the file.
- **Reviewing what the AI changed directly,** as an option you can choose: step through its direct edits
  and keep each one or put it back. Today only a suggestion waits for Accept; a direct edit just gets
  the AI's color.

## 1.6: cloud model keys

- **OpenAI, Gemini and Anthropic keys**, with the adapter behind them. Committed, and hidden in the
  product until they work
  ([ADR-039](decisions.md#adr-039-non-mcp-model-providers-local-slice-v10-cloud-slice-v11), P4).

## Later

Not scheduled, in no order.

- **Opening `.tex` files.** 1.3 covers formulas inside Markdown.
- **Which AI wrote a comment** (#2115, #2455). Every MCP client is stored as author `"claude"`.
- **Making a read-only document editable** (#1590).
- **Linux AppImage sound** (#2575), and notifications: focus is lost when one closes, and a screen reader
  may not announce a new one (#2489).
- **Exporting an annotated document as PDF**, for formats other than `.pmd`.
- **How a save replaces the file** (#2274): it loses some file metadata, such as Finder tags.
- **Dependency majors:** hocuspocus 4 (#2099) and TypeScript 7 (#1857).
- **Serving the new MCP protocol** alongside the old one (#1505), and what depends on it: event
  subscriptions (#2781) and a skill served over MCP (#2582, #2628).
- **Tandem's [Cowork setup](glossary.md#cowork-setup)** (#2134, [ADR-055](decisions.md#adr-055-cowork-setup-ships-dark)),
  with macOS and Linux (#316, #317) and #1373 behind it. Built, and switched off.
- **The non-loopback bind** (#2141, ADR-056), with the #1906 decision behind it. Built, and switched off.
- **Remote access for cloud-only Claude surfaces (Claude Duet, mobile without Desktop) through a sign-in relay.** Tracked in #2739. Not supported; [integrations.md](integrations.md) still lists claude.ai web chat as not supported, deliberately left as is for now (Bryan, 2026-12-11). One observation, not a support claim: on 2026-12-11 a claude.ai cloud session with Claude Desktop running on the same computer reached Tandem through Desktop's local MCP entry. Claude Duet runs on its own cloud computer and could not reach Tandem, even when opened inside Claude Desktop (Bryan's test, 2026-12-11). The shape on the table: Tandem opens an outbound connection to a Cloudflare Worker on `tandem.ink`, which serves as a remote MCP connector with its own OAuth sign-in (the per-user sign-in claude.ai offers; a connector with no sign-in is open to anyone holding its URL, so the relay must never run without one) and delivers calls to a dedicated listener or gateway on the user's computer. Sign-in need not mean user accounts: the open option is a one-time pairing code that Tandem shows. Using the licence key itself is weaker, since it is a signed document rather than a secret and carries the buyer's email ([licensing-explained.md](licensing-explained.md)). Never deliver into, tunnel to or forward to the existing `127.0.0.1` listener: a loopback caller needs no token and gets write access (the ADR-056 warning). The remote listener treats every caller as remote and offers a narrowed tool set, because `tandem_open` has no root containment (#1666) and callers can name write destinations (#1654). Shipping it is a new AI surface that joins `aiRefusal()` (Critical Rule 9 in CLAUDE.md), reopens #1952 under its stated condition and needs its own entries in [security.md](security.md#open-findings). Not scheduled.
- **Merge and conflicts:** three-way merge and a side-by-side view. Today it is keep or reload.
- **Flagging a comment whose text changed on disk.** Claude is told (`anchor: "degraded"`); the user is not.
- **RANGE_MOVED auto-retry.** The caller retries with relocated coordinates today.
- **Document groups:** named groups, cross-reference tools, split panes.
- **Review mode:** a threshold banner and document dimming.
- **Platform follow-ups:** #552 (KDE titlebar), #630 (failures when opening a file from the OS), and the
  Linux tray on GNOME without a StatusNotifier host, where closing the window can leave no way back but
  the app grid (noted in #2359).
- **A standalone mode** with a direct Anthropic API connection and no MCP client.
- **Open issues carried over from the v1.0 list:**
  - Claude: #2286 (tools in `default` permission mode; fixed, a desktop run owed), #2484 (an acknowledged
    chat message left unanswered), #2041 (Windows gives Claude no time to finish on a forced shutdown),
    #2186 (a beta tester's messages not reaching Claude Desktop), #1354 and #1704 (setup paths that
    can't work), #2515 (troubleshooting copy).
  - Desktop: #2160 (start-at-login can register for every Windows user), #2161 (crash-report scrubbing
    is accepted; a real-crash check is owed).
  - Large documents: #2610. Large Markdown is refused instead of freezing Tandem; the parser is still slow.
  - Licensing and tests: #2244 (Paddle sandbox checks), #1911 (cold-cache test timeouts).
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
| monthly (**overdue** since 2026-10-29) | #1506 | Has Claude Code gone modern-only? Last full pass 2026-09-29: no |
| 2026-11-30 (**overdue**) | #1687 | Converge the lifecycle result families |
| 2026-12-01 (**overdue**) | #1712 | Verify the app.css citations in the design-spec docs |
| 2026-12-15 (**overdue**) | #2015 | Claude Code mods as a push path (in 1.4 above) |
| 2027-01-27 | #2581 | Earliest end of fixes for MCP SDK v1 (in 1.3 above) |
| 2027-01-31 | #2245 | Accepted: issuance Worker KV double-mint / refund race |
| 2027-02-01 | #2340 | Accepted: issuance delivery check ignores an old adjustment failure |
| 2027-02-01 | #2341 | Accepted: issuance Worker signature window widened |
| 2027-02-24 | #1599 | Accepted: config-mutation lost-update race |
| 2027-02-26 | #1633 | ui-inspector screenshots on Windows |
| 2027-02-27 | #2593, #2600 | Context audit; the Dependabot knip hold |
| 2027-02-28 | #1671 | Accepted: caller-named write destinations |
| 2027-03-13 | #1363 | Native theme push on Linux; sooner if tao in `src-tauri/Cargo.lock` passes 0.37.1 |
| 2027-03-17 | #2752 | Whether to widen the audience beyond Claude users |
| 2027-03-31 | #2742 | Node 26 in the desktop app (in 1.3 above) |
| 2027-04-22 | #2278 | Accepted: Windows DACL and ownership not kept on save |
| 2027-04-28 | #2323 | Accepted: the signing job shares a runner with the npm build |
| 2027-04-30 | #2797, #2687, #2373 | Node 22 ends; rotate the Linux smoke images |
| 2027-05-24 | #2554 | Accepted: the cloud review holds the subscription token |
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
- **Licensing on a real build:** a trial that expires mid-session, and activating a real key (#2204). The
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
- **[Plugin monitor](glossary.md#plugin-monitor).**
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
- **No Cowork setup.** Tandem does not set itself up inside Claude Desktop's Cowork, and Cowork is not a supported surface (ADR-055).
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
- [Decisions](decisions.md): ADR-055 and ADR-056 hold the re-enable checklists for what is switched off.
- [Release smoke checklist](release-smoke-checklist.md): how each tagged build is checked on real machines.
- [Glossary → Ships dark](glossary.md#ships-dark): which features are built but switched off.
