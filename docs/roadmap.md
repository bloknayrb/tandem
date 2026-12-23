# Roadmap

[Home](README.md) › [Releases and operations](maps/releases-and-ops.md)

This file holds only what is **ahead**. What shipped is in [CHANGELOG.md](../CHANGELOG.md). The
design history and every older plan are in [roadmap-history.md](roadmap-history.md), a snapshot
frozen on 2026-09-28.

**Keeping it true.** When something ships, delete its line here. CHANGELOG already records it,
and a "DONE" left behind is how the old roadmap drifted. When an issue closes, remove it from
this file in the same PR, or say what replaced it. Every status below carries the date it was
last checked. Re-check before relying on it, and use `gh issue view` rather than trusting a
state recorded here.

_Last reconciled against the tracker, flags and CHANGELOG: 2026-10-20 (v0.28.0 is still the latest release; both licensing consts and `BYO_MODELS_ENABLED` still off). That pass re-checked every issue named here and added the v1.0-relevant issues filed since 2026-09-28; the exit-criteria statuses keep their own 2026-09-28 date. The pricing row under Decisions still owed was narrowed to the accountant question on 2026-10-22, once the price was confirmed as decided. On 2026-10-28 the open-work lists and exit criteria dropped every issue named here that had closed (#2187, #2188, #2192, #2219, #2180, #2201, #1696 and #1734) and gained #2269, #2294 and #2286. On 2026-10-29, after #2324–#2330 merged, they dropped the issues those PRs closed (#2001, #2064, #2069, #2070, #2269, #2294, #1662, #1683, #1725, #1943, #1949 and #2231); #1949's dated gate is now #2323. On 2026-11-10 (v0.30.0 is the latest release; every flag still off) the ownership programme and the release shape were added to "Where v1.0 stands", and two exit-criteria rows gained the 2026-11 hardware observations; the other statuses were not re-checked. On 2026-11-23 (v0.32.0, released 2026-11-20, is the latest; local models on, every other flag still off) "Where v1.0 stands" was brought up to master (ownership through PR 3b-2d, and the flip-blocker count), "In flight" was added, #1823 left the v1-review remainder and the anchor-bug criterion, the dated checkpoints gained their overdue marks, and the open-work list gained the v1.0-relevant issues filed since 2026-11-10 (#2453, #2479, #2481, #2484, #2489, #2501, #2515). Every issue named in the open-work list and the checkpoints table was re-checked open that day except #1943, already recorded as closed; the exit-criteria statuses were not re-run. On 2026-12-08 (v0.33.0, released 2026-12-02, is the latest; ownership and local models on; sales opened on tandem.ink that day) the closed #1920, #2481, #2009, #1792, #1822 and #1899 left, #1754 was marked as not labelled `v1.0`, "Where v1.0 stands" gained the `v1.0`-labelled issues it did not name (#2610, #2167, #2286, #1988, #1994, #1333; only #2610 is new to this file), the three passed checkpoints were marked as owing an outcome, and Bryan's 2026-12-08 decisions were recorded below the decisions table. The exit-criteria statuses were not re-run. On 2026-12-09 #1825 and #2167 left as closed, #2515 was narrowed to its real-`/mcp` check, #2610 was marked mitigated by #2700 and #2703, the stale "In flight" snapshot of 2026-11-23 was removed, and #2453 left once Bryan decided it (offer the window once to a new install after the walkthrough); the exit-criteria statuses were not re-run. On 2026-12-13 #1333 left the open-work lists and the performance gate, settled by Run 4 in [perf-gate-results.md](perf-gate-results.md) (Bryan's 2026-12-09 Windows run); the gate stays PARTIAL, and item 6's open count was not recounted._

## Active — Toward v1.0

> Every core feature rock-solid + redesign complete + pending decisions finalized. Quality > speed.
> — the v1.0 thesis (Bryan, 2026-05-14). The date floats; none is set.

### Where v1.0 stands

Document ownership (#2358) is built and on since v0.33.0 (released 2026-12-02). What
remains is the licence gate's last checks, the commercial setup, hardware verification, and
the flag flips.

**Release shape (2026-11-19).** Asked how close 0.32 was and whether it was a distraction from
launching v1.0, the review session recommended cutting 0.32 to local models switched on with
ownership still dark, so that the release unblocks the payment-provider work held "until after one
more pre-v1.0 release". Bryan answered: "ok ill take that advice. make the change". So 0.32 ships
with local models on and multi-session ownership dark. As the review session reads it (told to
Bryan, not changed by him), Claude's replies inside a user's comment thread (#2360) and honest chat
status (#2167) travel with the ownership series. Commercial readiness and the hardware matrix
below still stand before v1.0 either way.

0. **Document ownership (#2358): one Claude answers each comment. Shipped on in v0.33.0** (2026-12-02); what follows is the record of how its flip was gated. Status 2026-11-26: every
   PR of the series is built, and #2360's switch (PR C) is the commit before the flip. **The
   flip PR (PR 6)** sets `OWNERSHIP_ENABLED = true`, ships skill 44 and the lit
   `tandem_checkInbox` text, and closes the three flip-blocker rows that named it (ADR-054's
   flip amendment). Its gate passes: `tests/server/ownership-flip-blockers.ts` holds 10 rows,
   **all accepted, none open**, so `tests/server/ownership-flag.test.ts` is green with the literal
   `true`. The six the
   [consolidated hardware smoke](plans/2358-ownership.md#consolidated-pre-flip-hardware-smoke)
   left (S1 to S4, S6 and S8) were settled on 2026-11-26 by Bryan's Windows run (on #2358) and
   his picks: S1 closed by the Linux and Windows measurements and a fix (the launcher now asks
   `claude plugin list --json` and disables every `tandem@` plugin key, because an account-synced
   `tandem@synced` plugin loaded beside its bridge), with one accepted residual (a run file deleted
   before its ACL step launches unbound and silent); S2 and S4 closed by the measurements on both
   OSes; S3 closed by a fix (a 401 result ends presence as "Not logged in" does; since 2026-11-27 a
   403 is an access error that keeps Tandem's Claude running and shows in Settings); S6
   (Claude Desktop's client name `claude-ai` measured, the nobody-holds precondition unreachable)
   and S8's CTRL row (Chromium and WebView2 held; macOS not run) accepted for the flip. Earlier the
   same day S8's document-room row closed when Bryan dropped that guard, S7 closed measured, with
   the sentence moved into the skill and the tool description, and S5 closed measured. `ownership-flag-on` left
   branch protection's required checks on 2026-11-27 and the job is deleted. Still Bryan's: the
   plan's manual check, which runs after both flips, before that release. Separate, not the
   flip's: the launcher's early-crash session clear on Windows, where a killed child exits 1.
1. **The [license surface gate](glossary.md#licensing-gate) (#1521) is built, dark; one thing remains before the flip.**
   #2204: run the gate-ON smoke on a real build (trial expiring while Tandem's Claude runs,
   and real-key activation), which needs a signed key.
2. **Commercial readiness** — see [the exit criteria](#v100-exit-criteria). The live
   checklist is [licensing-operations.md §8](licensing-operations.md#8-pre-launch-gate-all-of-these-before-a-stranger-can-pay),
   and most of it is still open (19 of 46 ticked on 2026-12-08). The live Workers are deployed,
   sales opened on tandem.ink on 2026-12-08, and a real purchase and refund went through on 2026-12-03 (the refund did not revoke on its own, #2658; fixed in #2669 for orders minted after the 2026-12-07 redeploy). #1117, the old commercial-infra tracker, was closed on
   2026-06-13 with every box unchecked, so it tracks nothing.
3. **Hardware verification.** This covers the install matrix (#2034). Windows is the only
   platform with a machine on hand; Ubuntu 22.04 runs in a VM on it, and macOS has none.
   Bryan decided on 2026-12-09 that v1.0 ships without a fresh macOS hardware run, because
   earlier builds ran on macOS: the macOS rows below (#2034, and the macOS half of
   #1994) stay unverified for v1.0 rather than blocking it.
4. **One flip left** (licensing, at the v1.0 cut; ownership's shipped in v0.33.0):
   - **Licensing.** `LICENSE_GATE_ENABLED` (`tsup.config.ts`) and `LICENSE_UPDATE_ENDPOINT`
     (`src-tauri/src/lib.rs`) flip together. `tests/docs/license-flip-consts.test.ts` fails
     on a half-flip.
5. **The pre-v1.0 review is done for v1.0.** 1 of 93 `v1-review` issues is open (2026-12-09):
   #1754, which is not labelled `v1.0` because it is moot while `.docx` is dark. #1920 closed on
   2026-11-25. #1792 and #1822 closed on 2026-12-08, when Bryan accepted their last residuals
   (`welcome.md` is copied only on first install; the dark licence status fields stay as they
   are), and #1825 closed on 2026-12-09 with the advisory `perf-harness-smoke` CI job (#2702).
6. **The other `v1.0`-labelled issues** (12 open on 2026-12-09; the rest are named above, are
   #2244 in the open-work list below, or are the dated
   revisits #2245, #2340 and #2341):
   - #2610: populating a document is superlinear in block count. Mitigated, open: #2700 made GFM
     tables linear and pinned micromark below its quadratic 4.0.3, and #2703 parses large
     Markdown in a bounded worker, so the server refuses (`PARSE_BUSY`) rather than freezing. The
     upstream parser's own slowness is unfixed, which is why the issue stays open.
   - #2286: an auto-launched Claude can't call Tandem tools when `claude -p` starts in `default`
     permission mode. The fix landed in #2326; a real desktop run still needs human evidence.
   - #1994: the macOS reaper orphaning Claude. The fix landed and waits on the macOS desktop
     smoke row. (#1988, the orphaned sidecar after a force-quit, closed on 2026-12-13: the Linux
     smoke row passed on 2026-12-09 and macOS survival is accepted.)

### Decisions still owed

| Question | Where | Why it blocks |
|---|---|---|
| **The grandfather cohort's remaining copy.** Do `README.md`, ADR-040 §3 and the in-app banner and wall copy all name the beta offer (§1c item 2)? How keys reach the cohort is decided (below); this is what is left. | [licensing-operations.md §1c](licensing-operations.md#1c-the-cohort-problem-settle-this-before-the-flip) | The README already makes a public promise |

**Decided on 2026-12-08 (Bryan)**, kept here until each is reflected where it lives:

- **No accountant is needed before taking money.** That closes the ADR-040 §6 question. The price was already decided: $45, with a $25 student discount (so $20), in ADR-040's 2026-10-17 amendment.
- **Resale is not a concern.** `tandem deactivate` (#1943, closed 2026-10-29: local only, it deletes the file, releases no seat, and the key stays activatable from its email) is all there will be, and nothing more joins the commercial gate. licensing-terms.md §6 is the reference.
- **Grandfather keys are signed by hand**, per [licensing-operations.md §1a](licensing-operations.md#1a-sign-and-deliver-manual-the-reliable-path), as each beta tester replies. None of the testers contacted had replied by 2026-12-08.
- **#1899, the two-window Solo/Tandem policy: Adopt.** A window whose mode disagrees with the room takes the room's mode and updates its UI, so both windows always show the same thing. Built in #2697, which closed #1899 the same day.

**"At RC" means the build intended to become v1.0.0, checked before the tag.** Under Decision
G (#1748), any tag containing `-` publishes as a prerelease, and Bryan does not expect RC
tags in this repo. So wherever a criterion below says "at RC", run it on that build.

### Dated checkpoints

These are recorded here so they surface. Each one has a tracked issue, and at its date the
outcome is keep, replace or retire.

| Date | Issue | Checkpoint |
|---|---|---|
| monthly — next 2026-10-29 (**overdue**) | #1506 | Has Claude Code gone modern-only? Last full pass 2026-09-29: no. An interim, Claude Code-only check on 2026-10-22 also said no |
| 2026-11-30 (**passed, outcome owed**) | #1687 | Converge the lifecycle result families. No keep, replace or retire recorded |
| 2026-12-01 (**passed, outcome owed**) | #1728 | Make `coverage` a required check, or record that its floors stay advisory. No outcome recorded |
| 2026-12-01 (**passed, outcome owed**) | #1712 | Verify the app.css citations in the design-spec docs. No keep, replace or retire recorded |
| 2026-12-15 | #2015 | Claude Code function hooks as a fifth push path |
| 2027-01-31 | #2245 | Accepted: issuance Worker KV double-mint / refund race |
| 2027-02-01 | #2340 | Accepted: issuance delivery check ignores an old adjustment failure |
| 2027-02-01 | #2341 | Accepted: issuance Worker signature window widened |
| 2027-02-24 | #1599 | Accepted: config-mutation lost-update race |
| 2027-02-26 | #1633 | ui-inspector screenshots on Windows |
| 2027-02-28 | #1671 | Accepted: caller-named write destinations |
| 2027-03-13 | #1363 | Native theme push on Linux. Kept 2026-12-13 (tao 0.37.1 still has no release path); re-review when tao in `src-tauri/Cargo.lock` is newer than 0.37.1, or at the date |

### Open work that bears on v1.0

This is a selection, not the full open list: issues judged on 2026-09-28 (and, for those filed since, on 2026-10-20, 2026-10-28, 2026-11-23 or 2026-12-08) to affect
correctness, security, install or a named gate. Not all of them block. Triage each group
before the flip: fix it, mark it post-v1.0 below, or accept it in
[security.md](security.md#open-findings). For everything else, run `gh issue list`.

- **Security findings:** #2323 (the dated gate for #1949's accepted signing-job isolation bound in [security.md](security.md#open-findings), revisit 2027-04-28), #2160 (start-at-login registration scope on Windows), #2161 (desktop crash-report scrubbing; accepted 2026-11-24 in [security.md](security.md#accepted-bounded--decided-not-fixed), a real-crash check on a desktop build still owed), #2479 (the launcher passes its whole environment, third-party API keys included, to the Claude it starts). The RC security sweep (#1199) ran at the v1.0 flip commit on 2026-12-10 and closed.
- **Sidecar and process lifecycle:** #1994 (a restart or stop left the old Claude running on macOS: the signal relay landed in #2612 and waits on the macOS desktop smoke row in [release-smoke-checklist.md](release-smoke-checklist.md)), #1869, #2041.
- **Correctness:** #2610 (superlinear document populate; `v1.0`, mitigated by #2700 and #2703, open for the upstream parser), #1982.
- **Distribution and setup:** #1533, #1610, #1704, #1354 (the plugin monitor can't be resolved from a GUI launch), #2186 (a beta report's diagnosis tracker), #2286 (an auto-launched Claude can't call Tandem tools when `claude -p` starts in `default` permission mode; #2326 landed the fix, a real desktop run still needs human evidence), #2515 (Claude Code 2.1.326–2.1.330 changed what `/mcp` shows; the troubleshooting copy was updated on 2026-12-09 from Claude Code's changelog, and what is left is checking it against a real 2.1.330 `/mcp` and the shipped skill's matching line).
- **Local models (on since v0.32.0):** #2484 (a chat message Claude acknowledges and never answers stays stranded; a known limit in 0.32, accepted as an ownership flip-blocker row pending its design).
- **Accessibility:** #2489 (focus is lost when a focused toast closes, and new toasts may not be announced).
- **Licensing and issuance:** #2244 (the Paddle sandbox run. The "before the live issuance Worker deploys" in its title is past: the pre-live Worker fixes merged in #2344, the live Workers have been deployed since 2026-12-02, and sales opened on 2026-12-08. The U-checks are settled in the sandbox, as §8 says, except U1's live retry, which needs a human), #2245 (the KV double-mint / refund race; accepted for launch in [security.md](security.md#open-findings), revisit 2027-01-31).
- **CI and tests:** #1911, #1937, #2073.
- **Dependency majors:** #1857 (tiptap 3 + hocuspocus 4 + TS 7; zod 4 landed with #2098), #2099, #2100.

## Shelved

- **[`.docx` support](glossary.md#docx-support) (2026-09-24, [ADR-053](decisions.md#adr-053-docx-ships-dark)).** It is out of the live build behind `DOCX_ENABLED` because it wasn't ready for serious work. The code stays merged and tested. Re-enabling it is ADR-053's checklist (#2110), not a one-line flip. #576 shipped it, and #1142 is the open umbrella for editing `.docx` with confidence. The history file's Step 5b and Word Comment Import sections describe what it did while it shipped.
- **Tandem's [Cowork setup](glossary.md#cowork-setup) (2026-10-02, [ADR-055](decisions.md#adr-055-cowork-setup-ships-dark)).** It is out of the live build behind `COWORK_ENABLED`, and Cowork is out of v1.0. The route the setup builds was never verified against a desktop app whose server is pinned to loopback. The code stays merged and tested. Re-enabling it is ADR-055's checklist (#2134), which starts with the transport matrix retired from #1455.
- **SuperDoc as the `.docx` engine (2026-09-24, ADR-052).** Shelved after the engine spike reported NO-GO on nine of its ten questions.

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

## v1.0.0 Exit Criteria

Each criterion below carries a status, checked 2026-09-28. The last full hardware smoke is
[the v0.25.0 run](release-smoke-checklist.md#what-the-v0250-run-settled). None is recorded for
v0.26.0, v0.27.0 or v0.28.0. v0.30.0 has partial runs (the Windows updater and the Linux VM
rows, on #2349), and the bridge entry's pre-release smoke is on #2370.

**Install matrix (D12 = full parity). UNMET. Tracker: #2034.**
- Windows 10 22H2 and Windows 11 23H2. Only Windows 11 build 26200 has been observed. On it, a fresh install passed on the v0.22.1 run. The updater and file association (cold and warm) passed on the v0.22.1 and v0.23.0 runs, and the updater passed again on v0.25.0.
- macOS 14 Sonoma, on both Intel and Apple Silicon, as a notarized `.app` with no Gatekeeper warning. The v0.25.0 build notarized with "Accepted". Two real-hardware observations exist (Gatekeeper silent, updater v0.19.0→v0.20.0), but the OS and CPU went unrecorded, so neither ticks this row.
- macOS 26.1 on Apple Silicon (M1). Unobserved.
- The two macOS rows above do not block v1.0: Bryan decided on 2026-12-09 to ship without a fresh macOS hardware run, because earlier builds ran on macOS. They stay listed as unverified.
- Ubuntu 22.04 LTS (`.AppImage` and `.deb`). `.deb` install-and-load is automated per tag in an `ubuntu:22.04` container (and in `ubuntu:24.04`, `debian:12` and `debian:13`, beyond the exit criteria). The v0.30.0 AppImage ran on Ubuntu 22.04.5 in a VM on 2026-11-04 (results on #2349); it does not run on 20.04, whose glibc is older than the 2.34 the build needs (#2356).
- Fedora 39 (`.rpm`). The per-tag container is **Fedora 44**, not 39. Either change the criterion or run 39.
- Windows `.msi`. `bundle.targets` is `"all"`, so an MSI ships, but no smoke row covers it.

**Functional gates**
- **Claude Code CLI works zero-config:** loopback-exempt, and tools work unchanged. Checked at RC.
- **Claude Code version compatibility.** UNMET. At RC, the connect → tools → wake → reply loop runs against the current stable Claude Code and the latest release of the previous minor, and the report records both versions. "Wake" means the self-armed `/api/wake` watch where a Monitor tool exists, falling back to the channel shim where it does not, and the report says which path each run used. It also needs a #1506 pass dated within the RC window; that check is what guards against a *future* Claude Code release. #1505 (serving MCP `2026-07-28` alongside the legacy protocol) needs a migration to the v2 SDK packages (`@modelcontextprotocol/server` and friends, per #1506's 2026-09-29 pass), so until it lands a modern-only Claude Code would break Tandem outright.
- **Tauri update flow.** PARTIAL. Download → install → restart must work on all three platforms, with the sidecar restarting and no data loss. Observed on macOS once and on Windows three times, most recently v0.24.1→v0.25.0 (closing #1596); Bryan also reported v0.29.0→v0.30.0 installing without trouble on Windows (2026-11-03, #2349). Linux has not been observed. The `MayHaveFailed` arm, which should show the banner, is untested. A successful update writes nothing to `tandem.log` at the release log level, so someone has to watch the window.
- **Tutorial.** PARTIAL. It must complete end to end on `sample/welcome.md` with anchors holding. Since #1711 the tutorial is a three-item getting-started checklist, and "complete" means all three items ticked by the real actions (accept or dismiss a comment from Claude, ask Claude something, make an edit), never by the × dismiss. `tests/e2e/onboarding-tutorial.spec.ts` drives that in a browser and re-checks the remaining seeds' anchors after the interaction; the anchor regression test is `tests/design-system-impl/tutorial-anchor.test.ts`. No desktop run is recorded, and the redesign shipped without user testing (no beta-tester responses, 2026-10-30).
- **Dark/light toggle** works on desktop and in the browser. No recorded run.
- **First-run wizard and keychain.** UNMET. One-click Claude Code connect has to work on all three platforms (detect → connect → `/mcp` shows Tandem's tools). The OS keychain must also pass a store→read round-trip on Windows Credential Manager and macOS Keychain, which CI cannot do. The rows exist in the smoke checklist (§1–§2, #1761), but no run of them is recorded.
- **Updater banner and dot.** PARTIAL. The dot was observed on the macOS update run, and the Windows runs recorded the in-app banner. The dot clearing, on opening settings or on install, was not recorded.
- **Local model.** UNMET. Local models are on from v0.32.0, and the flip merged with this check still owed (ADR-039 item 30, by the owner's pick of 2026-11-20): it is done by hand with Ollama and the network off before v1.0 (macOS and Linux unverified). With a local model served by Ollama on the same computer and the network off: add it in Settings → Models (the setup wizard's AI models row opens that tab), choose it for chat, and complete a chat round trip. Then, in Tandem mode with the experimental editing toggle on, the model reads the document, comments on text the user selected, and proposes a replacement that the user accepts or rejects; in Solo mode it only chats. Results depend on the model, and smaller models answer less reliably. Multi-step and 50-page autonomous flows are out of scope. See ADR-039.

**Soak gates**
- **Observer soak.** UNMET, with no recorded run. Six docs open, rapid tab switching, Y.Doc swaps, and network drop and reconnect, with zero leaks and zero broken observers. Then a one-hour session with 50+ annotations, 20+ tab opens and closes, and 5+ network blips.
- **Claude config JSON shapes corpus.** PARTIAL. It is automated in `tests/server/integrations/apply-malformed.test.ts` (#645). The named-pipe transport, 5 MB+ and concurrent Claude Desktop write shapes have not been confirmed individually.
- **AR5 `.docx` batch-promote soak.** Suspended while `.docx` ships dark. Restore it with ADR-053's re-enable checklist (#2110), which un-skips the automated `batch-promote` E2E specs but does not mention this manual row.

**Security gate.** The threshold is **zero unresolved HIGH findings**, self-graded by the `security-reviewer` agent.
- The last full run, on 2026-08-05, failed with two HIGHs. Both are now fixed: #1291 by PR #1296, and #1292 through the #1340 work. The threshold has been met since #1292 closed on 2026-09-08.
- The RC re-run (#1199) was done on 2026-12-10 at the v1.0 flip commit 71e7697, with the verdict "nothing blocks publishing v1.0.0" (its issue comment has the table). It covered every HTTP route added since v0.13.0, enumerated by diffing the route registrations, plus outbound surfaces the diff cannot find (the local-model client's SSRF posture). The method is the three-surface audit (CORS × Host header × loopback-vs-LAN) plus path validation. The LAN leg now checks that a release build cannot listen beyond the machine (ADR-056), rather than auditing what a LAN peer reaches.
- The open findings listed above in *Open work that bears on v1.0* are in scope.
- Full history is in [security.md](security.md#open-findings) and in the history file.

**Performance gate.** PARTIAL. See [perf-gate-results.md](perf-gate-results.md).
- **Pass conditions** on the smoke-checklist machines, using the ~50-page fixture from `scripts/fixtures/make-perf-doc.mjs`:
  - open-to-interactive under 3 s
  - an annotation create or accept reflected in the editor under 500 ms
  - no frame stall over 100 ms during a scripted scroll
- **Run 3 (2026-09-11)** passed every condition on one Windows 11 workstation.
- **Run 4 (2026-12-09, `bf28e3ca`)** passed every condition 3/3 on one Windows 11 machine: worst frame gap 33.3 ms or less, 0 long tasks. It settled #1333 (the run-2 condition-3 stalls did not reproduce on a settled machine). macOS and Linux were never measured.
- **If a run fails, that is a finding to fix, not a reason to relax the numbers.** [perf-gate-results.md](perf-gate-results.md) relies on this rule.

**Commercial readiness.** UNMET. This gates the license flip. If it is not ready at code-complete, the date floats and **the gate flag does not ship enabled**. A v1.0 demanding a license nobody can buy is a brick.
- Pricing settled. **Done:** $45, students $20 (ADR-040's 2026-10-17 amendment).
- The accountant question answered (ADR-040 §6). **Done:** no accountant (Bryan, 2026-12-08).
- **MoR checkout live end to end:** a test purchase goes through the issuance webhook, the signed license is delivered, and it activates a gate-ON build. **Half met:** the first live purchase (2026-12-03) was issued and its key emailed; activation on a gate-ON build is not yet shown (#2204).
- Grandfather licenses issued to the cohort decided under §1c. How is decided: signed by hand per §1a as each tester replies (2026-12-08); none had replied that day.
- **[licensing-operations.md §8](licensing-operations.md#8-pre-launch-gate-all-of-these-before-a-stranger-can-pay) is complete.** §8 owns the item list, and several of its items fail silently if skipped. One item needs more than its checkbox says:
  - **The beta-cohort claim path.** Decide who is grandfathered, and make the banner and wall copy name the beta offer (§1c item 2). The trial banner and Settings → License name it (#2698); the "AI features are off" notice still does not. Keys go out privately, never in an issue or comment: verification is offline, so anyone can activate a key that has been posted publicly.

**Accessibility.** PARTIAL. See [a11y-gate-results.md](a11y-gate-results.md).
- Windows Narrator and macOS VoiceOver full walkthroughs are both **unrun**. Each needs a human at a real OS.
- Forced colors, the axe-core scan, keyboard-only navigation, and WCAG AA contrast across all status colors and themes all **pass**. Contrast must be re-verified after any redesign. The axe scans exclude the editable document, whose colours are measured separately.
- #1721 is closed: every color-contrast node axe leaves `incomplete` is now measured per node, proven covered, measured as behind an open aria-modal, or named in a keyed waiver (see [a11y-gate-results.md](a11y-gate-results.md#a4--axe-core)).

**Cleanup gates**
- **The uninstaller strips all integration entries** on Windows and on macOS `.app` removal, leaving no orphan entries in the Claude config JSON. Unverified: the v0.23.0 run skipped uninstall.
- **Zero open position- or anchor-related bugs.** Met on the live build (2026-11-23): #1632 closed, and #1823, the server Lows batch that held the remaining range items, closed on 2026-11-23. Its follow-up #2517 (mark inheritance in `tandem_edit`) merged the same day. Still open are #1754 and #1693, both on the `.docx` path that ships dark, so they block re-enabling `.docx`, not v1.0.
- **Inline decorations show on pending annotations** after MCP creates them, in the Tauri build. No recorded run.

**Documentation gates**
- CHANGELOG `[1.0.0]` section finalized.
- Every redesign artboard is either shipped or deferred with a reason.
- Every locked design decision (D1–D12, in the history file) is linked to an ADR or PR.
- **A bad-release recovery runbook**, written and rehearsed once without moving the real `latest` pointer. **Written; not rehearsed** (#2280): [bad-release-runbook.md](bad-release-runbook.md).
  - **Rehearsal build.** Exists: `npm run build:tauri:staging` makes a staging build whose updater reads a manifest you name, baked in at build time through a Tauri `--config` overlay. Shipped builds still have no runtime override, as decided 2026-10-22. It covers the public route only; the licensed route needs a staging Worker that does not exist yet.
  - **Rehearsal.** Needs Bryan with a test machine and the npm login; the steps are in the runbook. It uses a separate staging repository, so the real pointer never moves.
  - **Desktop.** The license update Worker is meant to proxy the same `releases/latest/download/latest.json` (deployed since 2026-12-02; the tracked `wrangler.toml` keeps placeholders, and the live values live on Cloudflare), and it adds no caching of its own. So moving GitHub's `latest` pointer back should stop a broken release on both routes. Record how long real clients take to see the change the first time the procedure is used.
  - **ADR-043.** This doesn't conflict with [ADR-043](decisions.md#adr-043-updater--no-rollback-no-in-updater-post-restart-health-probe-v1), which rules out *client-side* rollback.

## After v1.0

What is deliberately not in v1.0 and is still open. Closed and shipped rows from the old
deferred table are in the history file.

**Next (committed)**
- **Cloud BYO-model providers** (OpenAI, Gemini, Anthropic API keys) and their adapter. Hidden in the product until they work ([ADR-039](decisions.md#adr-039-non-mcp-model-providers-local-slice-v10-cloud-slice-v11), P4).

**Deferred, open**
- **Diff/Apply-edit hunk staging.** D3 locked option B (modal-based) for a v1.1 *revisit*, which is not a commitment. The surface is the `.docx` Apply-changes flow, so it waits on #2110.
- **Merge and conflicts.** Three-way merge and a side-by-side conflict UI. Keep-vs-reload is what v1.0 has.
- **RANGE_MOVED auto-retry.** The caller retries with relocated coordinates today.
- **Provider-keyed annotation authorship.** Every MCP client is stored as author `"claude"` (#2115). Local models have provider-keyed authorship (M3); other MCP clients don't.
- **Auto-launchers beyond Claude Code and OpenCode, and validating other MCP clients.**
- **Obsidian vaults**, out of scope for v1 (Decision A, #1827). The README says so. Tandem warns once per open when a `.md` file contains a `[[…]]` wikilink.
- **Search in Settings.** A search box that finds a setting by name and opens the tab that holds it. Settings has 11 tabs and no search. The command palette (`Ctrl+Shift+P`) searches commands, some of which toggle a setting, but not Settings itself. Requested by Bryan on 2026-12-23; no release picked and no design yet.
- **Document groups**, only if demand appears: named groups, cross-reference tools, split panes.
- **Server auto-stop on idle.** Never wired.
- **Review mode:** a threshold banner and document dimming.
- **Platform follow-ups:** #552 (KDE titlebar), #317 (firewall rule scoping for Cowork on macOS/Linux), #630 (a `startup-file-error` event for `request_open_file` POST failures, plus its HTTP tests).
- **Linux tray on GNOME without a StatusNotifier host** (stock GNOME without the AppIndicator extension, e.g. Fedora Workstation). The library loads and the tray builds, but the icon may show nowhere, closing the window hides Tandem, and Quit is tray-only, so relaunching from the app grid is the only way back. Untested; noted in #2359. (A missing library is handled: Tandem runs without a tray and closing the window quits, #2359.)
- **Flag annotations on externally changed text.** Degraded anchors are surfaced to Claude (`anchor: "degraded"`), but the user sees no flag.
- **Design decisions deferred by D2, D5 and D7–D9:**
  - an authorship gutter and its pulses (D2 picked per-character)
  - mobile/responsive (D7)
  - author chip or avatar (D8)
  - compact density (D9)
  - annotation emoji reactions, which are an explicit cut, not a deferral (D5)
- **Desktop shell:** frameless window, vibrancy, multi-window, and a file-explorer sidebar are out of scope per HANDOFF.
- **Re-enabling `.docx`** (#2110).
- **Re-enabling Tandem's Cowork setup** (#2134), with Cowork on macOS/Linux (#316) and the pre-flight enum decision (#1373) behind it.
- **Re-enabling the non-loopback bind** (#2141, ADR-056), with the #1906 decision behind it (the #1952 `wakeUrl` fix landed live, independent of the bind, on 2026-11-05).
- **Remote access for cloud-only Claude surfaces (Claude Duet, mobile without Desktop) through a sign-in relay.** Not supported in v1.0; [integrations.md](integrations.md) still lists claude.ai web chat as not supported, deliberately left as is for now (Bryan, 2026-12-11). One observation, not a support claim: on 2026-12-11 a claude.ai cloud session with Claude Desktop running on the same computer reached Tandem through Desktop's local MCP entry. Claude Duet runs on its own cloud computer and could not reach Tandem, even when opened inside Claude Desktop (Bryan's test, 2026-12-11). The shape on the table: Tandem opens an outbound connection to a Cloudflare Worker on `tandem.ink`, which serves as a remote MCP connector with its own OAuth sign-in (the per-user sign-in claude.ai offers; a connector with no sign-in is open to anyone holding its URL, so the relay must never run without one) and delivers calls to a dedicated listener or gateway on the user's computer. Sign-in need not mean user accounts: the open option is a one-time pairing code that Tandem shows. Using the licence key itself is weaker, since it is a signed document rather than a secret and carries the buyer's email ([licensing-explained.md](licensing-explained.md)). Never deliver into, tunnel to or forward to the existing `127.0.0.1` listener: a loopback caller needs no token and gets write access (the ADR-056 warning). The remote listener treats every caller as remote and offers a narrowed tool set, because `tandem_open` has no root containment (#1666) and callers can name write destinations (#1654). Shipping it is a new AI surface that joins `aiRefusal()` (Critical Rule 9 in CLAUDE.md), reopens #1952 under its stated condition and needs its own entries in [security.md](security.md#open-findings). Not scheduled.

## Known Limitations (v1)

These are intentional scope boundaries, not bugs:

- **No `.docx`.** Release builds open `.md`, `.txt`, `.html` and Portable Markdown `.pmd` (`.html` opens read-only; a `.pmd` is never autosaved). `.docx` is shelved (ADR-053).
- **No Cowork setup.** Tandem does not set itself up inside Claude Desktop's Cowork, and Cowork is not a supported surface (ADR-055).
- **No LAN exposure.** Tandem listens on this computer only; a non-loopback `TANDEM_BIND_HOST` is refused at start (ADR-056).
- No formula support in tables
- No `.xlsx`/`.csv` support
- No drawing/freeform annotation
- **One human per document.** Several Claude sessions can connect at once (ADR-045), but there is no multi-human collaboration.
- **Documents over ~50 pages.** Tandem warns Claude when one opens. The perf gate passed at ~50 pages on one Windows machine, and larger documents are unmeasured.
- No plugin/extension architecture — custom extensions require code changes

## Future Extensions (v2+)

- **Progressive Web App (PWA)** — Lower priority now that the desktop app ships. Would still be useful as a lighter-weight alternative for users who prefer not to install a native app.
- Further model providers beyond the committed cloud slice, through the same registry surface (ADR-039)
- Spreadsheet component (Handsontable/AG Grid)
- Drawing/freeform annotation layer
- Exportable annotated documents as PDF (Markdown and JSON annotation export already ship)
- Code editing mode (CodeMirror 6)
- Standalone mode with a direct Anthropic API connection (no MCP client required) — an alternative to the MCP integration path, not a replacement

## Related

- [Releases and operations map](maps/releases-and-ops.md): the release checklist, gate results and runbooks.
- [CHANGELOG](../CHANGELOG.md): what has already shipped.
- [Roadmap history](roadmap-history.md): the full roadmap as it stood on 2026-09-28, frozen.
- [Licensing operations → Pre-launch gate](licensing-operations.md#8-pre-launch-gate-all-of-these-before-a-stranger-can-pay): the commercial checklist behind the licence flip.
- [Decisions](decisions.md): ADR-053, ADR-055 and ADR-056 hold the re-enable checklists for the shelved features.
- [Release smoke checklist](release-smoke-checklist.md): how each tagged build is checked on real machines.
- [Glossary → Ships dark](glossary.md#ships-dark): which features are built but switched off.
