import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { WAKE_URL_PRODUCERS } from "../src/server/mcp/wake-url.js";
import { TANDEM_SITE_URL } from "../src/shared/constants.js";
import {
  AI_REFUSAL_LOCAL_MODEL_UNLICENSED_MESSAGE,
  AI_REFUSAL_STATE_UNREADABLE_MESSAGE,
  AI_REFUSAL_UNLICENSED_MESSAGE,
  AI_REFUSAL_UNLICENSED_OPENING,
  AI_REFUSAL_UNVERIFIABLE_OPENING,
  aiRefusalUnverifiableMessage,
  LICENSE_REQUIRED_RPC_CODE,
} from "../src/shared/license-copy.js";

function readShippedSkill(): string {
  return readFileSync(new URL("../skills/tandem/SKILL.md", import.meta.url), "utf8");
}

function readRepoText(relativePath: string): string {
  return readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8");
}

function frontmatter(skill: string): string {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skill)?.[1];
  expect(block, "the shipped skill has no frontmatter").toBeDefined();
  return block ?? "";
}

function namedSection(skill: string, heading: string): string {
  const pattern = new RegExp(
    `^## ${heading.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}\\r?\\n([\\s\\S]*?)(?=^## )`,
    "m",
  );
  const section = pattern.exec(skill)?.[1];
  expect(section, `the shipped skill has no ${heading} section`).toBeDefined();
  return section ?? "";
}

function gettingWokenSection(skill: string): string {
  return namedSection(skill, "Getting Woken While Idle");
}

function reviewWorkflow(skill: string): string {
  return namedSection(skill, "Review Workflow");
}

function hardRules(skill: string): string {
  return namedSection(skill, "Hard Rules");
}

/**
 * Extracts one numbered Hard Rule item's own text, up to (not including) the next
 * numbered item. Scoping to the literal `N. ` / `N+1. ` markers — rather than matching
 * loose keywords anywhere in the whole Hard Rules section — is what makes an assertion
 * here fail when rule N is deleted: a sibling rule that happens to share vocabulary
 * (e.g. `INVALID_ARGUMENT`, `tandem_appendContent`) can no longer stand in for it.
 */
function hardRuleItem(skill: string, n: number): string {
  const rules = hardRules(skill);
  const pattern = new RegExp(`^${n}\\. ([\\s\\S]*?)(?=^${n + 1}\\. |$(?![\\s\\S]))`, "m");
  const item = pattern.exec(rules)?.[1];
  expect(item, `Hard Rule ${n} not found in the shipped skill`).toBeDefined();
  return item ?? "";
}

/**
 * Instruction guard: this tests the behavior Claude is told to perform. It is
 * intentionally lexical because SKILL.md is the public interface delivered to
 * the host; there is no executable implementation behind these instructions.
 */
function expectPerSessionAutoArmContract(skill: string): void {
  const wake = gettingWokenSection(skill);

  // Pinned exactly, and it is a TRIPWIRE rather than a constant: the installed copy only
  // refreshes when the bundled version is newer, so a wake-contract change that forgets the
  // bump ships to nobody. Pinning the current number forces a deliberate look here whenever
  // the version moves — including for an unrelated edit, which is the cost of the guard, not
  // a bug in it. When you land here: confirm the assertions below still describe the shipped
  // wake instructions, then move the number. Last moved to 26 by the W13a activity-awareness
  // group (#1961/#1991): the not-running message now says "the desktop app" rather than "the
  // Tauri app", and the `activity.selectionAt` sentence drops the re-stamp caveat the client
  // fix made false. Both paragraphs are outside the wake section; every wake assertion below
  // was re-read against the bumped file and is unchanged. Before that, to 22 by the G10 awareness-hygiene group
  // (#1624): the Reacting to Document Events paragraph now says `activity.selectedText` is
  // the most recent selection rather than the current one and names `activity.selectionAt`.
  // That paragraph is outside the wake section; every wake assertion below was re-read
  // against the bumped file and is unchanged. Before that, to 21 by the arm-trigger REVIEW group,
  // which changed the wake contract again in two ways. (a) The launcher test now FAILS CLOSED:
  // "if you cannot see the start of this conversation, do not arm". Concluding hand-started from
  // ABSENCE was wrong because a compaction drops exactly the turn that would have said otherwise
  // — and the supervised double-wake does NOT present as "every wake arrives twice" (the
  // supervisor writes a stdin USER TURN, which the contract then called "indistinguishable from the
  // user speaking"; since #2627 it is marked `isSynthetic` and Claude Code labels it non-user), so
  // the stand-down bullet was never its recovery. A spurious watch also silences
  // the zero-subscriber advisory process-globally, so the cost is not confined to the session
  // that armed. (b) A retraction bullet: the no-arm clause rides every wake turn, so it must
  // also stand a watch DOWN, not only prevent one. Before that, to 20 by the arm-trigger group: this
  // one DOES change the wake contract rather than passing through it. The trigger is no longer
  // anchored to read-mode `tandem_status` — `tandem_open` and `tandem_scratchpad` now return
  // `wakeUrl` too, and the anchor moved to "the FIRST `tandem_*` response that carries a
  // `wakeUrl`". The word `first` is what carries the at-most-once bound now that four moments
  // can supply the URL, so it is pinned below in its own assertion; a reword that drops it
  // turns a single anchored event back into a standing obligation. A launcher-detection
  // paragraph was added directly under the trigger, because `SUPERVISOR_NO_ARM_CLAUSE`
  // (`src/shared/launcher/contract.ts`) rides every supervisor turn and makes "hand-started"
  // mechanically decidable — the skill previously never stated that test.
  // (The narration below skipped 19: the bump to 19 moved the assertion without extending this
  // chain. 19 was the Gd docx group — no wake-section change.) Before that, to 18 by the Gc2a
  // position-mapping group
  // (#1776): the Collaboration Etiquette bullet now says `tandem_getActivity`'s `cursor` is a
  // flat UTF-16 offset and a proximity hint only. That bullet is outside the wake section; every
  // wake assertion below was re-read against the bumped file and is unchanged. Before that, to
  // 17 by the #1821 docs-drift group B:
  // Hard Rule 1 now says offsets are UTF-16 code units, not characters. The wake section was
  // re-read against the bumped file and is unchanged. Before that, to 15 by the J1 group (#1771, #1820,
  // #1737): the dead Word-comment recipe fix, four SKILL.md content gaps (stale Hard Rule 4,
  // the missing tandem_annotationReply/Edit-Write/sub-agent-inbox rules), and the
  // mid-paragraph line-break rule. The sub-agent-inbox rule (Hard Rule 7) DOES reach into this
  // section — the wake section's own review fix scoped arming and the post-wake poll to the
  // orchestrator, and the "Wakes are best-effort" bullet carries the same qualifier — so the
  // orchestrator-only assertion below is part of the wake contract, not an extra. Every wake
  // assertion here was re-read against the bumped file.
  // 27 is the .docx ship-dark group (ADR-053): the .docx Review Workflow became a plain
  // Review Workflow and Hard Rule 8 now says Word files do not open. Outside the wake
  // section; every wake assertion below was re-read against the bumped file.
  // 28 is #2128, and it IS a wake-section change. Claude Code 2.1.271 removed Monitor's
  // `persistent` option and gave every watch a deadline plus an expiry notice, so the fence
  // changed shape and a re-arm rule was added, keyed on the `[Monitor expired …]` text. Both
  // the host's expiry notice and its socket-close notice were measured on 2.1.284 before the
  // rule was written against them.
  // 29 is the chat ack rule: Collaboration Etiquette now says to acknowledge a chat request
  // with `tandem_reply` (`replyTo` + `inProgress: true`) before doing the work, and the
  // idempotency paragraph names ack + result as the expected pair. Outside the wake
  // section; every wake assertion below was re-read against the bumped file.
  // 30 softens the `tandem_status({ text })` bullet in Collaboration Etiquette from "the user
  // sees it" to "may see it": the status bar now hides presence text beside Tandem's own
  // launched Claude, because it can't be attributed to the chat's session (#2167). Outside the
  // wake section; every wake assertion below was re-read against the bumped file.
  // 31 rewrites the `NO_DOCUMENT` bullet in Error Recovery: `tandem_checkInbox` now delivers
  // chat with no document open, the error is no longer an instruction to open one unasked,
  // and Claude opens a file when the user asks. Outside the wake section; every wake
  // assertion below was re-read against the bumped file.
  // 32 corrects that bullet's summary claim: the no-document summary has three variants
  // (none open, none active, an unknown id), not one fixed sentence. Outside the wake section.
  // 33 adds the licence refusal (#1521 PR 3): a third absent-tools cause keyed on `-32003`,
  // an Error Recovery bullet, polling suspended while refused, and — INSIDE the wake section —
  // a paragraph after "After a socket close…" saying a `LICENSE_REQUIRED` close is not a
  // reason to re-arm. Appended, never inserted into the pinned four-bullet list; every wake
  // assertion below was re-read against the bumped file.
  // 34 keys the licence refusal on what the model actually receives (measured 2026-10-13,
  // interactive): `<server> (-32003): "…"` at the handshake, the bare message mid-session.
  // The Error Recovery bullet now matches on the opening sentences. Outside the wake section;
  // the `LICENSE_REQUIRED` close paragraph is untouched.
  // 35 is the prompt-audit group (2026-10-13): Hard Rule 6's force-open reason, the User
  // comments paragraph, the references to removed tools, the absent-tools intro and its
  // maintainer note, the Scope note, the Hard Rules booster and the Review Workflow autosave.
  // All outside the wake section.
  // 36 makes `tandem_checkInbox` the exception to Multi-Document's "always pass
  // `documentId`" (#2187: a default poll now covers every open document, and an explicit id
  // narrows it back to one), tells Claude to act on an item with its own `documentId`, and
  // corrects the NO_DOCUMENT bullet: tabs open with none active now returns their items.
  // Before shipping it also gained the `ambiguous-document` Error Recovery entry (PR #2225
  // review: the four id-keyed annotation tools find the open document holding the id).
  // Also unreleased at 36: the Settings label for the launch directory is corrected to
  // "Claude working directory" (2026-10-20 docs audit).
  // Outside the wake section.
  // 37 adds the `tandem_resolveRange` ambiguity note to Hard Rule 1 (#2114: `totalCount` /
  // `ambiguous` on a hit). Outside the wake section.
  // 37 also carries #1997: the Reacting to Document Events paragraph's background-tab caveat
  // becomes the null rule. Outside the wake section; every wake assertion below was re-read.
  // 39 adds the fourth absent-tools cause (#2357): the plugin starts through `npx`, so a
  // Claude Code with no Node.js on its PATH gets no tools while Tandem is running. Keyed in
  // the lead-in, with a carve-out at the head of step 3. Outside the wake section.
  // 40 adds the local period and the `byLocalModel` mark (#1123, the flip). Outside the wake
  // section.
  // 41 drops "or an unrecognized extension" from Hard Rule 4: `tandem_open` refuses an
  // unrecognized extension, so it never reaches the plaintext path. Outside the wake section.
  // 42 adds `backupKept` and `BACKUP_FAILED` to Error Recovery (ADR-057: a Claude force-open,
  // restore or close keeps the unsaved edits it discards), and rewords Hard Rule 6's force
  // clause to match. Outside the wake section.
  // 43 answers a user's comment in its own thread (#2360 PR C, the switch): `inProgress`,
  // answered threads leaving the inbox, and the NOT_OWNED fallback; the in-thread "I'm on it"
  // and the answer tracking are keyed on the tool's schema listing `inProgress`, which a dark
  // server's does not. Outside the wake section.
  // 44 is the multi-session ownership flip (#2358, ADR-054's flip amendment): INSIDE the wake
  // section, the `/api/events?filter=wake` paragraph says an id-less `ownership-changed` frame
  // means "call tandem_checkInbox" (every wake assertion below was re-read; none keys on that
  // paragraph). Outside it: Multi-Document's default poll covers what is yours to answer, the
  // NO_DOCUMENT bullet's no-document sentence, and three Error Recovery bullets (NOT_DOC_OWNER,
  // DOCUMENT_BUSY, and an output-schema failure after an update: restart or reconnect).
  // Still 44 (unreleased): smoke S7 found Claude Code never shows output-schema descriptions
  // to a model, so Multi-Document also says `holding` is the truth and `changed` may be
  // incomplete (Bryan, 2026-11-26, "Skill and description (Recommended)"; pinned below).
  // 45 is #2167: the `tandem_status({ text })` bullet in Collaboration Etiquette says the
  // status shows, named, while the session holds the document, and that a status on another
  // session's document writes nothing and warns. Outside the wake section; every wake
  // assertion below was re-read against the bumped file.
  // 46 adds Hard Rule 9 (Portable Markdown: a `.pmd` saves only on `tandem_save`, call it only
  // when the user asks, pass on its `notices`, and what `PMD_DISK_INVALID` means) and the
  // `tandem_save` bullet's "a `.pmd` never does". Outside the wake section.
  // 47 drops "on their computer" from the `localModelAnswersChat` bullet: since #2778 a local
  // model may run on the LAN. Outside the wake section.
  // 48 renames the Settings label for the launch directory to "Claude working folder". Outside
  // the wake section.
  // 49 adds Hard Rule 10 (math in a Markdown file is LaTeX between dollars). Outside the wake
  // section.
  // 50 adds the `frontmatter` reason to `INVALID_RANGE`, outside the wake section, and #2388: the
  // user's Bash permission rules can take away or prompt for the watch, and a declined prompt is
  // a failed attempt. That is inside the wake section; pinned below.
  // Also 50: #2782 adds the lost-connection bullet to Error Recovery (Claude Code
  // reconnects after a Tandem restart, so `/mcp` is the last resort there) and scopes the
  // absent-tools section to a session with no tools now. Outside the wake section.
  // 51: Hard Rule 9 says comments made in Tandem go into a `.pmd` only when the user has said
  // yes for that file in the editor and saves it there; `tandem_save` never adds them. Outside
  // the wake section.
  // 52 is Word support's removal (ADR-061): Hard Rule 8 drops "in this version" and
  // `FORMAT_ERROR` drops `VERIFY_BLOCKED`. Outside the wake section.
  // 53 is the plugin's own wake (#2015), INSIDE the wake section: the plugin starts a turn with
  // one fixed sentence instead of a monitor event. The skill says that turn is not the user, and
  // that it proves the plugin wakes this session, so no watch is armed beside it.
  // 55 says how to read all of a quote or selection that arrived cut. Outside the wake section.
  // 54 is the shorter skill: 8,200 words down to about 5,100, with what has to survive a compaction
  // moved to the front (pinned in "keeps its first 5,000 tokens…" below). It rewrites the wake
  // section: each rule is said once, no case was dropped, and every wake assertion below was
  // re-read against the new text.
  expect(skill).toMatch(/^version:\s*55$/m);
  expect(wake).toMatch(/hand-started session/i);
  // The anchor is source-agnostic but still a SINGLE moment. `first` is the whole bound —
  // without it, four tools returning `wakeUrl` read as four standing invitations to arm.
  expect(wake).toMatch(/\*\*first\*\* `tandem_\*` response that carries a `wakeUrl`/i);
  expect(wake).toMatch(/a later response carrying `wakeUrl` is not a second invitation/i);
  // Derived from WAKE_URL_PRODUCERS, never a literal. A hardcoded list here is why adding a
  // fourth producer to the constant left the SHIPPED skill green with a stale claim —
  // measured: `tests/docs/` + this file were 32/32 green with `tandem_getOutline` added.
  // That is the PR's own bug one layer up: a fact stated in prose that nothing ties to code.
  for (const tool of WAKE_URL_PRODUCERS) {
    expect(
      wake,
      `the wake section never names \`${tool}\`, which returns wakeUrl. A session whose only ` +
        "Tandem call is that tool would read this and not know it can arm.",
    ).toContain(tool);
  }
  expect(wake).toMatch(/read `wakeUrl`/i);
  // The fence must keep the provenance instruction: a bare <wakeUrl> placeholder reads as
  // "any URL of that shape", which is the hardcoded-port silent failure this section exists
  // to prevent.
  expect(wake).toContain(
    'Monitor({ ws: { url: <the wakeUrl Tandem returned> }, description: "Tandem wake", timeout_ms: 1800000 })',
  );
  // `persistent` was removed in Claude Code 2.1.271, and the current schema is
  // additionalProperties:false, so a fence carrying it fails validation outright (#2128).
  expect(wake).not.toMatch(/persistent:\s*true/);
  // Re-arming: one bound (one live watch) and exactly two events that allow another arm. Since
  // Claude Code 2.1.271 every watch has a deadline, so without event 1 a hand-started session
  // stops being woken after 30 minutes.
  expect(wake).toMatch(/Arm it at most once per session on your own/i);
  expect(wake).toMatch(/re-arm only as "Re-arming" below allows/i);
  expect(wake).toMatch(/never keep more than one watch live at a time/i);
  expect(wake).toMatch(/Exactly two things let you arm again after your first arm/i);
  expect(wake).toMatch(/Use exactly that `description`/i);
  expect(wake).toMatch(/Every event from this watch carries it as a label/i);
  // Every event from the watch carries the same `Monitor event: "Tandem wake"` label, so the
  // label alone cannot identify an expiry. Re-arming on an ordinary wake leaves the first watch
  // running, doubles every wake, trips the stand-down, and can end with no watch at all.
  expect(wake).toMatch(/An ordinary wake carries the same `Tandem wake` label/i);
  expect(wake).toMatch(/only an event whose text says `\[Monitor expired …\]` is an expiry/i);
  expect(wake).toMatch(
    /When an expiry names your `Tandem wake` watch, arm it again with the same call/i,
  );
  // Without this override, every compacted session would lose wake at its next 30-minute expiry.
  expect(wake).toMatch(
    /This overrides "if you cannot see the start, do not arm", because only a session that armed a watch receives one/i,
  );
  // Event 2 must not depend on the model knowing whether a watch is live: after a compaction it
  // cannot know. A resulting double is removed by the doubled-wake stand-down.
  expect(wake).toMatch(/\*\*The user asking you to watch\.\*\*/i);
  expect(wake).toMatch(
    /You cannot always tell whether an older watch is still live, so do not try to/i,
  );
  expect(wake).toMatch(
    /do not try to: arm, and if every wake then arrives twice, stand down as below/i,
  );
  expect(wake).toMatch(
    /This is how a watch comes back after a Tandem restart, a compaction or a failed attempt/i,
  );
  // "Keep the newer" could strand a double: after compaction the older watch's task id is gone,
  // and each surviving watch re-arms itself at every expiry. Stopping either one heals it.
  expect(wake).toMatch(
    /If both are your own `Tandem wake` watches, stop one of them: the older if you can identify it, otherwise either one/i,
  );
  expect(wake).toMatch(/Only the user asking you to watch brings back a watch you stood down/i);
  // The operative halves of the stand-down and launcher rules, not just their headings.
  expect(wake).toMatch(/If every wake arrives twice, you are the second consumer/i);
  expect(wake).toMatch(/rather than leaving both running/i);
  expect(wake).toMatch(/It retracts your watch: stop it with `TaskStop` and say so/i);
  // The launcher retraction is the one case a request must not undo.
  expect(wake).toMatch(/A watch retracted this way is never re-armed, not even when asked/i);
  expect(wake).toMatch(/say so once and stop trying,\*\* until the user asks you to watch/i);
  // Guessing the port after a restart is the silent failure the section warns about.
  expect(wake).toMatch(
    /re-read `wakeUrl` with one read-mode `tandem_status` if it is not in view, or if Tandem restarted since you read it/i,
  );
  // Measured: a server-side close arrives as `[WebSocket closed: …]`, with no re-arm prompt.
  // Re-arming on it would reconnect into a dead or restarted server on every close.
  expect(wake).toMatch(
    /Nothing else is a reason to arm again:\n- a wake\n- a socket close \(`\[WebSocket closed: …\]`, which is what a Tandem restart looks like\)\n- a failed arm\n- an event from any other monitor, or a message from the Tandem plugin/i,
  );
  expect(wake).toMatch(/After a socket close, say once that the watch ended and keep polling/i);
  // A single-prompt run caps the deadline at 10 minutes, so the 30-minute value is scoped.
  expect(wake).toMatch(/watches cap at 10 minutes, so use `timeout_ms: 600000`/i);
  // Precedence: a visible launcher clause beats an expiry notice, so a launched session that
  // wrongly armed stands down instead of reading the notice as proof it was hand-started.
  // The skill keys on how the plugin's message begins, so the two files must agree.
  const opening = "Automatic message from the Tandem plugin";
  expect(readRepoText("hooks/tandem-wake.js")).toContain(`"${opening}: `);
  expect(wake).toContain(`**A message that begins "${opening}" is a wake`);
  expect(wake).toMatch(/if it returns nothing new, end your turn without a message/i);
  expect(wake).toMatch(/proves the plugin wakes this session, so do not arm a watch from then on/i);
  expect(wake).toMatch(
    /A turn saying Tandem launched you or wakes you directly wins,\*\* even over an expiry notice/i,
  );
  // One failure rule for both arms, so a failed re-arm is not retried either.
  expect(wake).toMatch(/That goes for a first arm and a re-arm alike/i);
  expect(wake).toMatch(/Never guess the URL/i);
  // The launcher test, stated where arming is decided rather than three paragraphs below it.
  // Mirrors SUPERVISOR_NO_ARM_CLAUSE, which rides both the bootstrap and every wake turn.
  expect(wake).toMatch(/\*\*Who arms one\.\*\*/i);
  // The fallback is the clause that makes the producer LIST non-load-bearing: a session
  // working on an already-open document reaches none of the three producers, and this is
  // what tells it to go get an address rather than finish unarmed. Every other clause in
  // the paragraph is pinned; this one carries more weight than the tool names beside it.
  expect(wake).toMatch(/make a single read-mode `tandem_status` call to fetch it/i);
  expect(wake).toMatch(/one such call, not one per turn/i);
  // FAIL CLOSED on absence. This is the half a compaction breaks, and the half whose failure is
  // silent and cross-session: a wrongly-armed supervised session degrades the zero-subscriber
  // signal for every other session in the process.
  expect(wake).toMatch(/If you cannot see the start .* do not arm/i);
  expect(wake).toMatch(/Absence proves nothing there/i);
  // The clause is a RETRACTION as well as a pre-arm test — it rides every supervisor wake turn,
  // so a session that already armed must read it as "stand down", not as advice about a past
  // decision. Without this the once-per-session bound argues for leaving the duplicate running.
  expect(wake).toMatch(/retracts your watch/i);
  // Hard Rule 7 forbids a sub-agent the poll a wake exists to trigger, so arming has to be
  // scoped too — an unqualified "arm one watch" here is read by the sub-agent that also loads
  // this skill, and its first wake drives the poll that empties the orchestrator's inbox.
  expect(wake).toMatch(/only the orchestrator arms a watch/i);
  expect(wake).toMatch(/Arm it at most once per session/i);
  expect(wake).toMatch(/Do not use Tandem's process-global subscriber count/i);
  expect(wake).not.toMatch(/only if Tandem's tool output has told you nothing is subscribed/i);

  expect(wake).toMatch(/Do not arm one if Tandem launched you/i);
  expect(wake).toMatch(/wake tells you \*that\* something happened, never \*what\*/i);
  expect(wake).toMatch(/Always call `tandem_checkInbox`/i);
  expect(wake).toMatch(/Keep polling every 2-3 tool calls regardless/i);
  expect(wake).toMatch(/If every wake arrives twice/i);
  expect(wake).toMatch(/(?:^|[.!?](?:\*\*)?\s+)Stop your watch with `TaskStop` and keep polling/i);
  // #2388: the user's Bash permission rules, measured on Claude Code 2.1.358. Without the
  // declined-prompt halves, a session under an "ask" rule prompts again at every expiry.
  expect(wake).toMatch(
    /a rule that denies every Bash command \(`Bash` or `Bash\(\*\)`\) removes the Monitor tool/i,
  );
  expect(wake).toMatch(/a rule that asks about every Bash command prompts the user each time/i);
  expect(wake).toMatch(/its own wake needs neither the Monitor tool nor Git Bash/i);
  expect(wake).toMatch(/offer these as possibilities, never as the reason/i);
  expect(wake).toMatch(
    /A prompt the user declines and a refused call both count as a failed attempt/i,
  );
  expect(wake).toMatch(
    /If the user declined the prompt, say only that the watch is not running and that they can ask for it later[\s\S]*?Otherwise you often cannot tell the cause/i,
  );
  expect(wake).toMatch(/do not put the same prompt in front of them again unless they ask\./i);
  expect(wake).toMatch(/channel shim/i);
}

describe("shipped Tandem skill instruction contract", () => {
  // Solo is enforced on what reaches Claude, never on what Claude writes: `readModeState` is
  // read at the annotation READ and EXPORT filters only (`src/server/mcp/annotations.ts`), never
  // on the create path. So an annotation written in Solo lands in the user's editor exactly as a
  // Tandem-mode one would, and the entire "don't annotate at me" promise is this prose.
  //
  // Widening the arm trigger let a session substitute `tandem_open`/`tandem_scratchpad` for the
  // Workflow's opening `tandem_status` — but neither carries `mode`, so that substitution
  // silently removed the only step that supplied it before the step that annotates.
  it("never lets a session reach the annotate step without knowing mode", () => {
    const skill = readShippedSkill();
    const workflow = namedSection(skill, "Workflow");

    // Step 1 must deny the wholesale substitution, not just describe it.
    expect(workflow).toMatch(/substitutes for nothing else in this step/i);
    expect(workflow).toMatch(/neither response carries `mode`/i);
    // And the precondition must sit on the step that annotates, where it is acted on.
    expect(workflow).toMatch(/not before you know `mode`/i);

    // The standing rule, reachable from every path — including the ones with no numbered list.
    const collab = namedSection(skill, "Collaboration Mode");
    expect(collab).toMatch(/precondition for annotating/i);
    expect(collab).toMatch(/not\*\* enforced on what you write|not enforced on what you write/i);

    // The review path annotates at its own step 2 and touches neither status nor inbox.
    expect(reviewWorkflow(skill)).toMatch(/after you know `mode`/i);
  });

  it("attempts one session-local wake watch on first hand-started use, re-armed only on expiry", () => {
    expectPerSessionAutoArmContract(readShippedSkill());
  });

  /**
   * The description is what decides whether the skill is invoked at all, so it is the
   * load-bearing half of the first-use fix — and it was unpinned: reverting it while
   * keeping the version bump passed every other test in this file. #1393 measured natural
   * first-use dispatch at 3 of 6, and every declining trace called `ToolSearch` before
   * `tandem_status`, so the description is read (if at all) before any tool call exists.
   */
  it("states the trigger as a precondition in time, not as an offering", () => {
    // Collapsed: the YAML folded block wraps mid-phrase, so a literal match would be
    // asserting on where the line breaks fall rather than on what the text says.
    const front = frontmatter(readShippedSkill()).replace(/\s+/g, " ");

    expect(front).toMatch(/before the first tandem_\* call/i);
    // A lone status check was the exact case a model rationalised as too small to
    // warrant the skill, so it is named rather than left to inference.
    expect(front).toMatch(/lone status check/i);
    expect(front).toMatch(/woken while idle/i);
    // "Provides workflow guidance…" described what the skill offers, which a model that
    // can answer from one `tandem_status` call correctly reads as skippable.
    expect(front).not.toMatch(/\bprovides workflow guidance\b/i);
  });

  it("rejects the version-9 process-global subscriber precondition", () => {
    const shipped = readShippedSkill();
    const mutant = shipped.replace(
      "Do not use Tandem's process-global subscriber count to decide whether this session is covered: it counts other sessions.",
      "Only arm if Tandem's tool output has told you nothing is subscribed.",
    );

    expect(mutant, "the mutation did not alter the guarded instruction").not.toBe(shipped);
    expect(() => expectPerSessionAutoArmContract(mutant)).toThrow();
  });

  it.each([
    [
      "the once-per-session limit",
      // No trailing period: the sentence now continues into the "not a second invitation"
      // clause, which is what holds the bound once several tools can supply a `wakeUrl`.
      "Arm it at most once per session",
      "Arm a persistent watch for this turn",
    ],
    [
      "the wake-is-not-an-expiry distinction",
      "only an event whose text says `[Monitor expired …]` is an expiry",
      "any event carrying that label is an expiry",
    ],
    [
      "the not-a-second-invitation clause",
      "a later response carrying `wakeUrl` is not a second invitation",
      "each later response carrying `wakeUrl` is a fresh invitation",
    ],
    [
      "the failed-attempt stop rule",
      "say so once and stop trying,** until the user asks you to watch.",
      "retry it on every turn.**",
    ],
    [
      "the declined-prompt rule",
      "A prompt the user declines and a refused call both count as a failed attempt.",
      "A prompt the user declines is not a failure, so ask again.",
    ],
    [
      "the re-arm-on-expiry exception",
      "When an expiry names your `Tandem wake` watch, arm it again",
      "When an expiry names your `Tandem wake` watch, leave it",
    ],
    [
      "the socket-close keep-polling rule",
      "After a socket close, say once that the watch ended and keep polling.",
      "After a socket close, re-arm at once.",
    ],
    [
      "the compaction override for an expiry re-arm",
      'This overrides "if you cannot see the start, do not arm"',
      'This never overrides "if you cannot see the start, do not arm"',
    ],
    [
      "the launcher-retraction no-re-arm rule",
      "A watch retracted this way is never re-armed, not even when asked",
      "A watch retracted this way is re-armed when asked",
    ],
    [
      "the launcher-clause precedence over an expiry notice",
      "A turn saying Tandem launched you or wakes you directly wins,** even over an expiry notice.",
      "An expiry notice wins over a turn saying Tandem launched you.**",
    ],
    [
      "the removed persistent option",
      'description: "Tandem wake", timeout_ms: 1800000 })',
      "persistent: true })",
    ],
    [
      "the duplicate-watch stand-down direction",
      "Stop your watch with `TaskStop` and keep polling",
      "Never stop your watch with `TaskStop`; keep polling",
    ],
  ])("rejects a mutation that reverses %s", (_contract, from, to) => {
    const shipped = readShippedSkill();
    const mutant = shipped.replace(from, to);

    expect(mutant, "the mutation did not alter the guarded instruction").not.toBe(shipped);
    expect(() => expectPerSessionAutoArmContract(mutant)).toThrow();
  });

  it.each([
    ["shipped skill", readShippedSkill()],
    ["README", readRepoText("README.md")],
    ["troubleshooting guide", readRepoText("docs/troubleshooting.md")],
  ])("%s distinguishes the account gate from the Git Bash requirement", (_surface, text) => {
    expect(text).toMatch(
      /(?:built-in )?Monitor tool(?:(?!\n\n)[\s\S]){0,250}(?:needs|requires|wants) Git Bash|on Windows(?:(?!\n\n)[\s\S]){0,150}(?:needs|requires|wants) Git Bash/i,
    );
    // The plugin wakes without a Monitor tool since 1.3 (#2015), so it is a
    // way round both. Telling a reader it shares the gate would be false now.
    expect(text).toMatch(/plugin(?:(?!\n\n)[\s\S]){0,200}neither the Monitor tool nor Git Bash/i);
    expect(text).not.toMatch(/plugin monitor shares/i);
  });

  // #2302: Claude Code 2.1.310 added the Monitor tool and plugin monitors on
  // Bedrock, Vertex and Foundry and with telemetry or nonessential traffic off,
  // so for that population upgrading IS what adds it. The per-account claim is
  // narrowed, not withdrawn (asserted above); the version floor joins it.
  it.each([
    ["shipped skill", readShippedSkill()],
    ["README", readRepoText("README.md")],
    ["troubleshooting guide", readRepoText("docs/troubleshooting.md")],
  ])("%s names the 2.1.310 floor and never says upgrading cannot add Monitor", (_s, text) => {
    expect(text).not.toMatch(/upgrading (?:will not|won't|may not) add it/i);
    expect(text).toMatch(/Bedrock, Vertex or Foundry[^.]*2\.1\.310/);
  });

  it.each([
    ["README", readRepoText("README.md")],
    ["troubleshooting guide", readRepoText("docs/troubleshooting.md")],
  ])("%s describes the three transports as routes with automatic overlap", (_surface, text) => {
    expect(text).toMatch(/choose one setup route where possible/i);
    expect(text).toMatch(/plugin[^.]*built-in Monitor[^.]*start both automatically/i);
    expect(text).not.toMatch(
      /want exactly one of them|Use ONE of the three|alternatives — not layers/i,
    );
  });

  it("does not narrow automatic plugin/watch overlap to double-installed sessions", () => {
    const troubleshooting = readRepoText("docs/troubleshooting.md");
    expect(troubleshooting).toMatch(/plugin-only or double-installed session/i);
  });

  it("closes the four SKILL.md content gaps (#1820)", () => {
    const skill = readShippedSkill();
    const rules = hardRules(skill);
    const etiquette = namedSection(skill, "Collaboration Etiquette");
    const workflow = reviewWorkflow(skill);

    // Rule 4: format-conditional newline handling, not the stale unconditional claim.
    // Scoped to Rule 4's own text (not the whole Hard Rules block) — Rule 5, added in the
    // same change, independently mentions `tandem_appendContent` and `INVALID_ARGUMENT`,
    // so a block-wide scan would keep passing even with Rule 4 deleted outright.
    const rule4 = hardRuleItem(skill, 4);
    expect(rule4).toContain("tandem_appendContent");
    expect(rule4).toContain("tandem_editList");
    expect(rule4).not.toMatch(
      /\.html?\b[\s\S]{0,80}INVALID_ARGUMENT|INVALID_ARGUMENT[\s\S]{0,80}\.html?\b/i,
    );
    expect(rule4).toMatch(
      /(?:plaintext|`\.txt`)[\s\S]{0,250}INVALID_ARGUMENT|INVALID_ARGUMENT[\s\S]{0,250}(?:plaintext|`\.txt`)/i,
    );
    expect(rule4).not.toContain("Newlines become literal characters.");

    // New Hard Rule: sub-agents must not poll the inbox (decision H).
    expect(rules).toMatch(
      /sub-agent[\s\S]{0,300}(?:must not|never)[\s\S]{0,150}tandem_checkInbox/i,
    );

    // New Hard Rule: no Edit/Write on a Tandem-open file.
    expect(rules).toContain("`Edit`");
    expect(rules).toContain("`Write`");
    expect(rules).toContain("EXTERNAL_CONFLICT");
    expect(rules).toMatch(
      /force: true[\s\S]{0,250}(?:ask the user|the user resolves)|(?:ask the user|the user resolves)[\s\S]{0,250}force: true/i,
    );
    // Since #1813 a forced open keeps notes; the old reason must not come back.
    expect(rules).not.toMatch(/wiping the whole document's annotations/i);

    // Rule 2 addendum: textSnapshotTruncated.
    expect(rules).toContain("textSnapshotTruncated");

    // Collaboration Etiquette: tandem_annotationReply named as an idempotency-checked reply tool.
    expect(etiquette).toMatch(
      /tandem_annotationReply[\s\S]{0,80}Neither they nor `tandem_comment` is idempotent/i,
    );

    // Error Recovery: both new codes present.
    expect(skill).toContain("EXTERNAL_CONFLICT");
    expect(skill).toContain("NO_DOCUMENT");

    // Review Workflow: heldFromExport noted on the export step.
    expect(workflow).toContain("heldFromExport");
  });

  // Smoke S7 (#2358, 2026-11-26): Claude Code 2.1.332 shows a model a tool's name, top-level
  // description and input schema only, so `ownership.changed`'s output-schema description
  // (`CHANGED_FIELD_DESCRIPTION`) never reaches it. Bryan's pick, "Skill and description
  // (Recommended)": the sentence lives in Multi-Document, beside `holding` and `notYours`.
  it("Multi-Document says `holding` is the truth and `changed` may be incomplete (S7)", () => {
    const section = namedSection(readShippedSkill().replace(/\r\n/g, "\n"), "Multi-Document");
    const paragraph = section.split("\n\n").find((p) => p.includes("`ownership.notYours`")) ?? "";
    expect(paragraph).toContain("`ownership.holding` is the truth");
    expect(paragraph).toContain("`ownership.changed` only explains past changes to `holding`");
    expect(paragraph).toContain(
      "may be incomplete (after a Tandem restart, after a poll response that never reached you, and in other cases)",
    );
    expect(paragraph).toContain("it does not change what you may do");
  });

  it("docs/workflows.md's Multi-Model Workflow names orchestrator-only polling (#1820)", () => {
    const doc = readRepoText("docs/workflows.md");
    const section = /^## Multi-Model Workflow\r?\n([\s\S]*?)(?=^## )/m.exec(doc)?.[1];
    expect(section, "docs/workflows.md has no Multi-Model Workflow section").toBeDefined();

    expect(section).toMatch(/orchestrator/i);
    expect(section).toContain("tandem_checkInbox");
  });

  // #1790 item 3. Until now this file pinned the frontmatter `version:` NUMBER only, so a
  // content-only edit at an unchanged version was invisible — the miss that made v0.20.0 and
  // v0.20.1 never reach upgraders, since the refresh gate is version-keyed.
  //
  // The hash covers the text AFTER the frontmatter's closing `---`, with CRLF normalised
  // first (this repo's CRLF-staleness hazard must not red the suite). Excluding the
  // frontmatter is deliberate: a version bump alone does not churn the hash, so the loud case
  // is exactly "body changed, version did not".
  //
  // HONEST LIMIT: this forces a deliberate edit at the spot that says what to do. It cannot
  // prove the bump happened.
  it("reds on a body-only skill edit, not just a version change (#1790)", () => {
    const skill = readShippedSkill().replace(/\r\n/g, "\n");
    const frontmatterBlock = /^---\n[\s\S]*?\n---\n/.exec(skill)?.[0];
    expect(frontmatterBlock, "the shipped skill has no frontmatter").toBeDefined();
    const body = skill.slice((frontmatterBlock ?? "").length);
    const bodyHash = createHash("sha256").update(body, "utf8").digest("hex").slice(0, 12);

    expect(
      { version: /^version:\s*(\d+)\s*$/m.exec(skill)?.[1], bodyHash },
      "skills/tandem/SKILL.md changed. Bump its frontmatter `version:` AND update BOTH " +
        "literals here in the same commit — the installed copy only refreshes when the " +
        "bundled version is newer, so a body edit at an unchanged version never ships.",
    ).toEqual({ version: "55", bodyHash: "19c02332a2b8" });
  });

  // #2782: Claude Code reconnects by itself after a Tandem restart (measured 2026-12-24, 2.1.310
  // to 2.1.358 through the bridge), but not in a session that started while Tandem was down.
  it("asks for /mcp last after a lost connection, and still asks for it when none was made (#2782)", () => {
    const skill = readShippedSkill().replace(/\r\n/g, "\n");
    const bullet = namedSection(skill, "Error Recovery")
      .split(/\n(?=- )/)
      .find((p) => p.includes("fails with `-32000`"));
    expect(bullet).toBeDefined();
    const text = bullet ?? "";
    // A failed call may have been a write that landed, so the probe is a read.
    expect(text).toMatch(/Make one read-mode `tandem_status`/);
    expect(text).toMatch(/never resend it blind/);
    // The absent-tools hard rule is worded for a missing toolset, so this branch carries its own.
    expect(text).toMatch(/Do not edit the file another way, or offer to/);
    // A refusal is an answer: "Tandem isn't answering" would be false.
    expect(text).toMatch(
      /If any of these calls returns a license refusal, follow that entry instead\. If the status call fails too,/,
    );
    const retry = text.indexOf("try `tandem_status` once more");
    expect(retry).toBeGreaterThan(-1);
    expect(text.indexOf("ask them to run `/mcp`")).toBeGreaterThan(retry);

    const absent = namedSection(skill, "When the tandem_* Tools Are Absent");
    expect(absent).toMatch(/what you have now, even if earlier turns/);
    expect(absent).toMatch(/> Tandem server not running\.[\s\S]{0,80}then run `\/mcp`/);
  });

  // #1521: what the model sees of a licence refusal is the code and message at the handshake
  // (`tandem (-32003): "…"`) and the bare message, with no code, on a mid-session tool error
  // (measured: PR #2194 under `-p`, 2026-10-13 interactive). So the skill keys on `-32003`
  // and, everywhere, on how the message BEGINS. The
  // openings are imported, so a copy change reds here instead of silently de-keying the
  // skill. The scoping asserts are the point: a presence check cannot see that a paying
  // user (unverifiable) or a kind-neutral wake close is told "unlicensed" or "buy".
  describe("licence refusal (#1521)", () => {
    const skill = readShippedSkill().replace(/\r\n/g, "\n");
    // A paragraph is a blank-line-separated block or a single list item.
    const paragraphs = skill.split(/\n\n|\n(?=- )/);
    const absent = /## When the tandem_\* Tools Are Absent\n([\s\S]*?)\n## /.exec(skill)?.[1] ?? "";
    const recovery = namedSection(skill, "Error Recovery");
    const code = String(LICENSE_REQUIRED_RPC_CODE);

    it.each([
      [AI_REFUSAL_UNLICENSED_MESSAGE, AI_REFUSAL_UNLICENSED_OPENING],
      [AI_REFUSAL_LOCAL_MODEL_UNLICENSED_MESSAGE, AI_REFUSAL_UNLICENSED_OPENING],
      [aiRefusalUnverifiableMessage("UNKNOWN"), AI_REFUSAL_UNVERIFIABLE_OPENING],
    ])("refusal message %# begins with the opening the skill keys on", (message, opening) => {
      expect(message.slice(0, opening.length + 2)).toBe(`${opening}. `);
    });

    // #2206: the fail-closed copy keys on neither opening, so the skill sends it to the
    // "Any other message" arm (say only that AI is off; do not guess).
    it("routes the state-unreadable refusal to the skill's no-opening arm", () => {
      const m = AI_REFUSAL_STATE_UNREADABLE_MESSAGE;
      expect(m.startsWith(AI_REFUSAL_UNLICENSED_OPENING)).toBe(false);
      expect(m.startsWith(AI_REFUSAL_UNVERIFIABLE_OPENING)).toBe(false);
      expect(m).not.toContain(AI_REFUSAL_UNVERIFIABLE_OPENING);
      expect(m).not.toContain(TANDEM_SITE_URL);
      expect(m).not.toMatch(/installed|unlicensed|buy|purchase|activate a license/i);
    });

    it("names the third absent-tools cause, keyed on -32003, before the not-running step", () => {
      expect(absent).toContain(AI_REFUSAL_UNLICENSED_OPENING);
      expect(absent).toContain(AI_REFUSAL_UNVERIFIABLE_OPENING);
      // The rendering Claude Code was measured to use, not the SDK's `MCP error …` string.
      expect(absent).toContain(`(${code}): "…"`);
      expect(absent).not.toContain("MCP error");
      expect(absent).toMatch(/Four causes/);
      expect(absent).toMatch(/Those four are the whole set/);
      expect(absent).not.toMatch(/Two causes|Those two are|Three causes|Those three are/);
      // Positive evidence is read before the default remedy, or "not running" is said first.
      const leadIn = absent.indexOf("First, read the failure");
      const step2 = absent.indexOf("**2. Tandem is not running");
      expect(leadIn).toBeGreaterThan(-1);
      expect(leadIn).toBeLessThan(step2);
    });

    // #2357: the plugin starts all its parts through `npx`. With no Node.js on Claude Code's
    // PATH, the tools are absent while Tandem is running, and step 2 ("not running") and step 3
    // ("run `tandem setup --apply`") would both be wrong. So the Node.js branch must sit in the
    // lead-in, before step 2, keyed on the spawn failure's own text on every platform, and
    // step 3 must carry the plugin carve-out.
    it("keys the missing-Node.js cause in the lead-in, before the not-running step", () => {
      const leadIn = absent.indexOf("First, read the failure");
      const step2 = absent.indexOf("**2. Tandem is not running");
      const nodeBranch = absent.indexOf("**It names `npx`**");
      expect(nodeBranch).toBeGreaterThan(leadIn);
      expect(nodeBranch).toBeLessThan(step2);
      // Prose wraps, so compare on collapsed whitespace.
      const branch = absent.slice(nodeBranch, step2).replace(/\s+/g, " ");
      // POSIX shells, Windows cmd, a spawn error (both renderings), and the exit code.
      for (const tell of [
        "command not found",
        "is not recognized",
        "ENOENT",
        "No such file or directory",
        "127",
      ]) {
        expect(branch).toContain(tell);
      }
      expect(branch).toContain("Skip steps 2 and 3");
      expect(branch).toContain("22.12.0");
      // The bridge's own unreachable error means Tandem is down, not Node: step 2.
      expect(branch).toMatch(/`-32000` saying Tandem's upstream is unreachable/);
      // The measured #2357 case: only a cached-failure line. It cannot be told apart, so a
      // plugin session gives step 2's message AND names Node.js in the same answer.
      expect(branch).toMatch(
        /cached failure[^.]*\.[^*]*\*\*If this skill was loaded from the Tandem plugin \(its name is `tandem:tandem`\) and that is all you have,\*\* give step 2's message and add one sentence: "If Tandem is already running[^"]*Node\.js 22\.12\.0/,
      );
      // The bare spawn error is keyed on the plugin, so an npm user's moved install is not
      // told to uninstall a plugin they do not have.
      expect(branch).toMatch(
        /`tandem:tandem`\) and the failure names `node` in the same way or reads `Failed to spawn process: No such file or directory`/,
      );
      const step3 = absent.slice(absent.indexOf("**3. If the tools are still absent"));
      expect(step3).toMatch(/`tandem:tandem`[\s\S]*do\s+not suggest `tandem setup --apply`/);
    });

    it("keeps the licence refusal's evidence and its no-opening fallback", () => {
      expect(recovery).toContain(code);
      expect(recovery).toContain("LICENSE_REQUIRED");
      // The no-opening fallback, which names no case: the shape a bare code takes.
      expect(absent).toMatch(/\*\*Any other message\*\*[^\n]*do not guess which case/i);
    });

    // Mid-session the tool error is the bare message: no code, no `LICENSE_REQUIRED`
    // (measured). A trigger keyed on those alone never fires for the case it is for.
    it("keys the mid-session bullet on the openings, in its own trigger", () => {
      const bullet = recovery.split(/\n(?=- )/).find((p) => p.includes("names `LICENSE_REQUIRED`"));
      expect(bullet).toBeDefined();
      const trigger = /^- \*\*([^\n]*?)\*\*/.exec(bullet ?? "")?.[1] ?? "";
      expect(trigger).toMatch(
        /begins with one of the two sentences quoted under "License refusal"/,
      );
      expect(trigger).toContain(code);
      expect(bullet).toMatch(/bare message, with no code/);
      // The label the trigger points to must still exist, and the absent-tools lead-in must
      // key on the openings too (the branch bullets alone would satisfy a containment check).
      expect(absent).toContain("**License refusal (");
      expect(absent).toMatch(
        /First, read the failure[\s\S]*?or its message begins with one of the two/,
      );
    });

    it("says 'unlicensed' only where the message itself says it", () => {
      const hits = paragraphs.filter((p) => /unlicensed/i.test(p));
      expect(hits.length).toBeGreaterThan(0);
      for (const p of hits) expect(p).toContain(AI_REFUSAL_UNLICENSED_OPENING);
    });

    it("never tells an unverifiable holder to buy", () => {
      const unverifiable = paragraphs.filter((p) => p.includes(AI_REFUSAL_UNVERIFIABLE_OPENING));
      expect(unverifiable).toHaveLength(1);
      expect(unverifiable[0]).toMatch(/never[^.]*\b(buy|purchase)/i);
      // And nothing else in it points toward buying: with every "never …" clause
      // removed (up to the next comma or full stop, so "never X, but buy" keeps
      // its "but buy"), no purchase word or activation-of-a-new-key remains.
      const affirmative = unverifiable[0].replace(/\bnever\b[^.,;]*/gi, "");
      expect(affirmative).not.toMatch(/\bbuy\b|purchase|activate a license/i);
    });

    it("suspends the inbox poll while Tandem refuses, at both polling rules", () => {
      expect(recovery).toMatch(/suspend the every-2-3-calls inbox poll/);
      expect(recovery).toMatch(/at most one read-mode `tandem_status` per user turn/);
      // The two standing "poll every 2-3 calls" rules each carry the carve-out.
      expect(skill).toMatch(/When in doubt, poll — unless Tandem is refusing its AI features/);
      expect(skill).toMatch(
        /Keep polling every 2-3 tool calls regardless[^\n]*except while Tandem is refusing/,
      );
    });

    // A link written into the skill would reach every reader, paying or not; the
    // refusal message is the only place a purchase link may come from.
    it("carries no purchase link of its own", () => {
      expect(skill).not.toContain(TANDEM_SITE_URL);
    });

    it("keeps the kind-neutral wake close kind-neutral", () => {
      const close = paragraphs.filter((p) => p.includes("`LICENSE_REQUIRED` is Tandem turning"));
      expect(close).toHaveLength(1);
      expect(close[0]).not.toMatch(/unlicensed|\bbuy\b|purchase/i);
      expect(close[0]).toMatch(/not a reason to arm again/);
      // It belongs to the wake rules, after the socket-close sentence it qualifies.
      const wake = gettingWokenSection(skill);
      const anchor = wake.indexOf("After a socket close, say once");
      expect(anchor).toBeGreaterThan(-1);
      expect(wake.indexOf("`LICENSE_REQUIRED` is Tandem turning")).toBeGreaterThan(anchor);
    });
  });

  // The editor's pickup row shows "working on it" only from an `inProgress` ack, and the
  // idempotency paragraph must not read that ack + result pair as a duplicate to avoid.
  it("tells Claude to acknowledge a chat request before the work", () => {
    const skill = readShippedSkill();
    expect(skill).toMatch(/Acknowledge a chat request before doing the work/);
    expect(skill).toMatch(/`inProgress: true`/);
    expect(skill).toMatch(/is the expected pair, not a duplicate/);
  });

  // #1770: the skill is the only surface that tells Claude what it may NOT do with a card
  // it did not write. The MCP tool descriptions carry the refusal, but a refusal read at
  // failure time is a worse teacher than a rule read before the call.
  it("scopes annotation authority to the author (#1770)", () => {
    const skill = readShippedSkill();
    expect(skill).toMatch(/NOT_OWNED/);
    expect(skill).toMatch(/ACCEPT_REFUSED/);
    // The positive half: withdrawing is what Claude may do instead of accepting.
    expect(skill).toMatch(
      /action: "dismiss"[\s\S]{0,120}withdraw|withdraw[\s\S]{0,160}action: "dismiss"/i,
    );
    expect(skill).toMatch(/resolvedBy/);
  });

  // #2360 PR C, the switch (Bryan's decision 6: "comments should get answered with replies to
  // the comment directly, not in the chat"). Lands right before the ownership flip, so it
  // describes the lit server. Every release since 0.33.0 is lit, so 54 dropped the wording for a
  // server that takes no thread replies.
  it("tells Claude to answer a user's comment in its own thread (#2360)", () => {
    const skill = readShippedSkill();
    const userComments = skill.split(/\n\n/).filter((p) => p.startsWith("**User comments.**"));
    expect(userComments).toHaveLength(1);
    const p = userComments[0] ?? "";
    expect(p).toMatch(/Answer a user's comment in its own thread with `tandem_annotationReply`/);
    // "I'm on it" in the thread, and that it answers nothing.
    expect(p).toMatch(/`inProgress: true`[\s\S]{0,80}it answers nothing/);
    // Answered threads stop arriving; an edit or a new reply re-opens one.
    expect(p).toMatch(/stop arriving in `tandem_checkInbox`/);
    expect(p).toMatch(/editing the comment, or replying in the thread again, re-opens it/);
    // The refusals that stay, and where the answer goes then.
    // `INVALID_ARGUMENT` also answers a bad call on a thread that does take a reply.
    expect(p).toContain(
      "Where the thread takes no reply (`ANNOTATION_RESOLVED`, `NOT_OWNED`, or `INVALID_ARGUMENT` because the card is private), leave a fresh `tandem_comment` or answer in chat; for any other `INVALID_ARGUMENT`, fix the call as its message says and retry.",
    );
    // A new reply re-opens with only that reply; a chat question about a Solo-held comment
    // is still answered in chat.
    expect(p).toMatch(/only the new reply, arrives again/);
    expect(p).toMatch(/unless the user asked about it in chat; then answer in chat/);
    // A Solo-held comment's NOT_FOUND is held, never answered with a fresh comment.
    expect(p).toMatch(/`NOT_FOUND`: hold your answer until the mode is back to Tandem/);
    // The selections paragraph no longer sends a comment's answer to chat.
    expect(skill).not.toMatch(/\(chat messages, question annotations\)/);
    expect(skill).toMatch(
      /except an answer to a user's comment, which goes in that comment's thread/,
    );
    // The old rule is gone.
    expect(skill).not.toMatch(/answering inside their thread is not your seat/);
    expect(skill).not.toMatch(/is for continuing \*your own\* threads/);
  });

  // Claude Code keeps only a skill's first 5,000 tokens after it compacts a session. Version 53
  // measured 2.9 characters a token: 50,792 characters, and about 17,600 tokens more in a session's
  // first request with the skill than without it (behaviour tests, 2026-12-30). So 14,000 characters
  // is about 4,850 tokens, some 3% of room. When a line here falls below the cut, take something
  // else out above it rather than raise the number.
  // Each text is the instruction itself, not the condition before it, so reversing a rule fails too.
  const SURVIVES_COMPACTION: ReadonlyArray<readonly [string, string]> = [
    ["how to get the rest back", "invoke this skill again to get the rest"],
    [
      "never changing an open file on disk",
      "This holds when a Tandem tool refuses, when the document is read-only, when Tandem is closed or its AI features are off, and when the change is trivial. Say what stopped you and let the user decide; edit the file itself only if they then ask for exactly that.",
    ],
    [
      "the sub-agent rule",
      "7. **A sub-agent must never call `tandem_checkInbox` or arm a watch.**",
    ],
    [
      "a comment on a read-only document",
      "Leave a plain comment instead, not a suggestion (accepting one never reaches the file), and in Solo only if the user asked for it.",
    ],
    ["Solo before annotating", "**Knowing `mode` is a precondition for annotating.**"],
    ["polling with the cursor", "**Always pass back the `cursor` your previous poll returned**"],
    ["answering once", "Neither they nor `tandem_comment` is idempotent"],
    ["an edited comment", "an edited comment or a new reply needs a new answer"],
    ["a write that may have landed", "may have landed anyway.** Re-read the document"],
    [
      "AI features off",
      "Until a call works again, do not poll: make at most one read-mode `tandem_status` per user turn.",
    ],
    ["a wake is not the news", "Always call `tandem_checkInbox` and answer from that"],
    ["not arming when the start is gone", "do not arm.** Absence proves nothing there"],
    [
      "re-arming on an expiry",
      "arm it again with the same call (unless the user has declined the prompt for it since)",
    ],
    [
      "what is no reason to re-arm",
      "Nothing else is a reason to arm again:\n- a wake\n- a socket close",
    ],
    ["a license close", "It is not a reason to arm again, and polling is suspended"],
    ["standing down", "Stop your watch with `TaskStop` and keep polling, rather than leaving both"],
    ["the launcher's retraction", "never re-armed, not even when asked"],
    [
      "a declined prompt",
      "do not put the same prompt in front of them again unless they ask. Otherwise",
    ],
  ];

  it("keeps its first 5,000 tokens for what must survive a compaction", () => {
    const kept = readShippedSkill().replace(/\r\n/g, "\n").slice(0, 14_000);
    for (const [rule, text] of SURVIVES_COMPACTION) {
      expect(kept, `${rule} would be lost when Claude Code compacts the session`).toContain(text);
    }
  });

  // Without the skill, Claude changed the file on disk in all three clear failures of the
  // behaviour tests (2026-12-30). The rule itself is pinned above; this is the one place that
  // could contradict it, since a session with no tools has read "stop".
  it("lets only the user's own request undo the no-disk-edit rule", () => {
    const skill = readShippedSkill();
    expect(hardRuleItem(skill, 6)).toMatch(/no `Edit`, no `Write`, no shell command/);
    expect(namedSection(skill, "When the tandem_* Tools Are Absent")).toMatch(
      /by any other means\*\* unless the user, told that Tandem isn't there, then asks for exactly that; do not offer to/,
    );
  });

  it("tells Claude not to insert mid-paragraph line breaks (#1737)", () => {
    const rules = hardRules(readShippedSkill());
    expect(rules).toMatch(
      /own soft-wrap handle display[\s\S]{0,80}mid-paragraph|mid-paragraph[\s\S]{0,80}own soft-wrap handle display/i,
    );
  });
});
