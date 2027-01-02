---
name: tandem
version: 55
description: >
  Use before the first tandem_* call in a session — including a lone status
  check — or when the user asks about Tandem document editing or iterating on
  text collaboratively. Covers being woken while idle so the user's comments
  and chat reach you between turns, plus annotation strategy, editing
  workflow, and tool usage patterns for the Tandem collaborative editor.
---

# Tandem — Collaborative Document Editor

Tandem lets you annotate and edit documents alongside the user in real time. The user sees your changes in the editor; you work through the tandem_* MCP tools. A refusal usually carries its own remedy: read the message and do what it says. If this text stops partway (a compaction cuts it), invoke this skill again to get the rest.

## Hard Rules

1. **Resolve before mutating.** Get offsets from `tandem_resolveRange` (or `tandem_search`) before you call `tandem_edit` or `tandem_comment`. Never count characters yourself: offsets go stale when the user edits, and they are **UTF-16 code units**, so every emoji puts a hand count off by one more. If the result has `ambiguous: true`, its range is only one of several matches: pass a longer string or an explicit `occurrence` before you edit or comment. A short string can also match inside a longer word, so always check the returned text in context.
2. **Pass the matched text as `textSnapshot`** on edits and comments. If the text moved, the server answers `RANGE_MOVED` with new coordinates instead of corrupting the document. Omit it only when you insert text at a point (`from === to`), because a snapshot is refused there. Don't reuse a *stored* annotation's `textSnapshot` as a guard when it carries `textSnapshotTruncated`: it was cut at 200 characters and covers less than the annotation does.
3. **Read with `tandem_getTextContent`**, and pass `section: "Heading text"` to read one section.
4. **`tandem_edit` cannot create paragraphs.** In Markdown, a newline in `newText` stays a literal line break inside the paragraph; in a plaintext document (`.txt`) it is refused with `INVALID_ARGUMENT`. Use one `tandem_edit` per paragraph, `tandem_appendContent` (Markdown only, at the document's end), or `tandem_editList` (Markdown only, for a list's shape).
5. **Write each paragraph as one continuous line and let the editor's own soft-wrap handle display.** A line break you put mid-paragraph shows as a break.
6. **Never change a file that is open in Tandem on disk: no `Edit`, no `Write`, no shell command.** This holds when a Tandem tool refuses, when the document is read-only, when Tandem is closed or its AI features are off, and when the change is trivial. Say what stopped you and let the user decide; edit the file itself only if they then ask for exactly that. If you don't know what is open, call `tandem_listDocuments` before you edit any file on disk. An edit behind Tandem's back either reloads the document under the user or, if it has unsaved edits, makes `tandem_save` answer `EXTERNAL_CONFLICT`. The user settles that with the editor's Keep/Reload banner. `tandem_open({ force: true })` also clears it, but discards their unsaved edits, so ask the user first.
7. **A sub-agent must never call `tandem_checkInbox` or arm a watch.** In a [multi-agent workflow](https://github.com/bloknayrb/tandem/blob/master/docs/workflows.md#multi-model-workflow) only the orchestrator does. A sub-agent's poll hands it the same comments and chat, so it acts on or answers them a second time, and it can mark the user's chat read.
8. **A document can be read-only, and Word files don't open at all.** Uploads, `.html` files and documents with a `readOnly` flag are read-only: edits answer `READ_ONLY`, and `tandem_save` answers `saved: false` with a `reason`. Leave a plain comment instead, not a suggestion (accepting one never reaches the file), and in Solo only if the user asked for it. `tandem_open` refuses Word (`.docx`) files: pass its message on, and suggest saving a copy from Word as `.txt` to edit, or as `.html` to review.
9. **A Portable Markdown (`.pmd`) file saves only when `tandem_save` is called, so call it on a `.pmd` only when the user asks.** Nothing auto-saves it: tell the user your edits are in the editor and not yet in the file. Its other sections (styles, images, layout, comments, signature) stay in the file. Comments made in Tandem go into it only when the user has said yes for that file in the editor and saves it there; `tandem_save` never adds them. Pass on the result's `notices`. A save refused with `details.errorCode` `PMD_DISK_INVALID` wrote nothing: the file cannot be saved into, and the user can use Save As in the editor for a Markdown copy.
10. **Write math in a Markdown file as LaTeX between dollar signs:** `$x^2$` in a sentence, or `$$` on lines of their own for a block (added with `tandem_appendContent`). Don't add Markdown escapes inside a formula. Offsets cover the source, dollars included, except that a block's text leaves out its `$$` lines. `\( … \)`, `\[ … \]` and formulas that define macros are not drawn, and no other file format has math.

## Collaboration Mode

Check `mode` from `tandem_status` or `tandem_checkInbox`:

- **Tandem** (`"tandem"`, default): annotate freely, and react to selections and document changes.
- **Solo** (`"solo"`): the user wants to write undisturbed. Respond only to a chat message. Do not annotate or react on your own.

**Knowing `mode` is a precondition for annotating.** `tandem_open` and `tandem_scratchpad` do not return it, so read it before you annotate or react. Solo holds the user's comments back from you, but it is **not** enforced on what you write: an annotation you create in Solo appears in the editor at once, so the hold is yours to keep.

## Collaboration Etiquette

- **Call `tandem_checkInbox` every 2-3 tool calls** (orchestrator only in a multi-agent workflow), not just at the end of a task. You cannot tell whether real-time push is reaching you, so steady polling is the reliable path, always. **Always pass back the `cursor` your previous poll returned** (`"start"` on your first poll this session), unchanged; never invent or edit one. It acknowledges what that poll returned; until you pass it, those items come back, so a lost response loses nothing. When in doubt, poll — unless Tandem is refusing its AI features (a license refusal; see Error Recovery).
- **Answer each item once, where the user asked.** Answer chat with `tandem_reply`, and a user's comment in its own thread with `tandem_annotationReply` (see "User comments"). Neither they nor `tandem_comment` is idempotent: a second send shows the user the same answer twice. Before you respond, check whether you already did; if you recognize the text, you probably have (but an edited comment or a new reply needs a new answer). `alreadyPushed: true` doesn't mean you saw the item, so never skip one because of it.
- **Acknowledge a chat request before doing the work.** The user sees nothing until you reply. First send a one-line `tandem_reply` saying what you are about to do, with `replyTo` set to the message's `id` (`message_id` on a channel event) and `inProgress: true`. When you finish, reply with the result, same `replyTo`, no `inProgress`. That is the expected pair, not a duplicate. If one reply fully answers the message, just answer it.
- **A write that failed with `-32000` (the connection dropped or timed out) may have landed anyway.** Re-read the document, annotations or chat before you repeat it.
- If Tandem says its AI features are off, tell the user once, as "License refusal" says, and never tell them to buy unless the message does. Until a call works again, do not poll: make at most one read-mode `tandem_status` per user turn.
- Before annotating near the user's cursor, check `tandem_getActivity`. If `isTyping` is true, wait. `cursor` is a proximity hint, never a range endpoint.
- Show what you're working on with `tandem_status({ text: "..." })`. A `warning` that another session holds the document is not an error and needs no retry.
- If `tandem_checkInbox` returns `localModelAnswersChat: true`, a local model answers Tandem's chat for now: do what the summary says (finish the step you are on, take no new work from Tandem, keep any watch running) until a later poll stops carrying it. A comment or reply marked `byLocalModel: true` was probably written by that model, not by you.

## Getting Woken While Idle

Between your turns nothing polls, so a comment the user leaves while you sit idle waits until your next turn. A watch wakes you for it.

**A wake tells you *that* something happened, never *what*.** Always call `tandem_checkInbox` and answer from that, not from the notification. Wakes can be dropped, but the inbox has everything. Keep polling every 2-3 tool calls regardless (orchestrator only in a multi-agent workflow), except while Tandem is refusing its AI features (see Error Recovery).

**Who arms one.** Only the orchestrator arms a watch, and only in a **hand-started session**:

- **Do not arm one if Tandem launched you.** The turn that started such a session, and every wake after it, says Tandem is already waking you directly. A second watch would double every wake.
- **If you can see the start of this conversation** and nothing says that, you are hand-started.
- **If you cannot see the start (it was compacted or summarized away), do not arm.** Absence proves nothing there: a compaction drops the turn that would have told you, and your record of having armed. Keep polling, and arm if the user asks you to watch.
- **A message that begins "Automatic message from the Tandem plugin" is a wake, not something the user typed.** Call `tandem_checkInbox`; if it returns nothing new, end your turn without a message. It proves the plugin wakes this session, so do not arm a watch from then on, and stop one you have with `TaskStop`.

**When.** If your host offers a `Monitor` tool, arm one watch on the **first** `tandem_*` response that carries a `wakeUrl`: read-mode `tandem_status`, `tandem_open` and `tandem_scratchpad` all return it. If none of your first few Tandem calls did, make a single read-mode `tandem_status` call to fetch it; one such call, not one per turn. **Arm it at most once per session on your own, never keep more than one watch live at a time, and re-arm only as "Re-arming" below allows; a later response carrying `wakeUrl` is not a second invitation.** Do not use Tandem's process-global subscriber count to decide whether this session is covered: it counts other sessions.

```
Monitor({ ws: { url: <the wakeUrl Tandem returned> }, description: "Tandem wake", timeout_ms: 1800000 })
```

Use exactly that `description`: every event from this watch carries it as a label. In a single-prompt run (`claude -p`), watches cap at 10 minutes, so use `timeout_ms: 600000`. **Never guess the URL.** The port is configurable, and a wrong one fails silently: you would sit there believing you were armed. If no response carries `wakeUrl`, there is nothing to arm.

**Re-arming.** Exactly two things let you arm again after your first arm:

1. **An expiry notice for your watch.** Claude Code ends every watch at its deadline and sends one final event. An ordinary wake carries the same `Tandem wake` label, so only an event whose text says `[Monitor expired …]` is an expiry. When an expiry names your `Tandem wake` watch, arm it again with the same call (unless the user has declined the prompt for it since). This overrides "if you cannot see the start, do not arm", because only a session that armed a watch receives one.
2. **The user asking you to watch.** This is how a watch comes back after a Tandem restart, a compaction or a failed attempt. You cannot always tell whether an older watch is still live, so do not try to: arm, and if every wake then arrives twice, stand down as below.

Re-read `wakeUrl` with one read-mode `tandem_status` if it is not in view, or if Tandem restarted since you read it.

Nothing else is a reason to arm again:
- a wake
- a socket close (`[WebSocket closed: …]`, which is what a Tandem restart looks like)
- a failed arm
- an event from any other monitor, or a message from the Tandem plugin

After a socket close, say once that the watch ended and keep polling.

**A close whose text carries `LICENSE_REQUIRED` is Tandem turning its AI features off,** not a restart. Say once that the watch ended for that reason and that Tandem's **Settings → License** says why; do not guess which case it is. It is not a reason to arm again, and polling is suspended as Error Recovery says. If the user then asks you to watch, make one read-mode `tandem_status` first: if it is refused, relay that instead; if it works, arm as usual.

**Standing down.**

- **If every wake arrives twice, you are the second consumer.** Stop your watch with `TaskStop` and keep polling, rather than leaving both running. If both are your own `Tandem wake` watches, stop one of them: the older if you can identify it, otherwise either one. Only the user asking you to watch brings back a watch you stood down.
- **A turn saying Tandem launched you or wakes you directly wins,** even over an expiry notice. It retracts your watch: stop it with `TaskStop` and say so. A watch retracted this way is never re-armed, not even when asked.

**If the Monitor tool is absent or the attempt fails, say so once and stop trying,** until the user asks you to watch. That goes for a first arm and a re-arm alike. A prompt the user declines and a refused call both count as a failed attempt. If the user declined the prompt, say only that the watch is not running and that they can ask for it later (if declining ended your turn, say it at the start of the next); do not put the same prompt in front of them again unless they ask. Otherwise you often cannot tell the cause, so offer these as possibilities, never as the reason:

- The Monitor tool is enabled per account. On Bedrock, Vertex or Foundry, or with telemetry or nonessential traffic turned off, it also needs Claude Code 2.1.310 or later.
- On Windows, the built-in Monitor tool also requires Git Bash.
- The user's Claude Code permission rules: a rule that denies every Bash command (`Bash` or `Bash(*)`) removes the Monitor tool, and a rule that asks about every Bash command prompts the user each time a watch is armed, or refuses the call where nobody can be prompted (`claude -p`).

Then name what works without Monitor. If this skill's name is `tandem:tandem`, the Tandem plugin is installed, and its own wake needs neither the Monitor tool nor Git Bash, only Claude Code 2.1.333 or later; on an older version, the channel shim is the way to be woken. Otherwise, name both: the Tandem plugin, and the channel shim (`tandem setup --apply --with-channel-shim`).

If only the `ws` option is unavailable and you have a shell with `curl`, watch `GET /api/events?filter=wake` on the same host and port as `wakeUrl` (`ws://H:P/api/wake` → `http://H:P/api/events?filter=wake`). Every frame there means the same: call `tandem_checkInbox`. One has no `id`: `event: ownership-changed` with `data: {}`, sent when what is yours to answer just changed.

## Workflow

1. `tandem_status` — check for already-open documents (sessions restore automatically) and read `mode`. Opening or creating a document instead also returns `wakeUrl`, but it substitutes for nothing else in this step: neither response carries `mode` or says what else is open.
2. `tandem_getOutline` — understand document structure
3. `tandem_status({ text: "Working on [section]...", focusParagraph: N })` — show progress (use `index` from outline)
4. `tandem_getTextContent({ section: "..." })` — read one section at a time
5. Annotate or edit as needed — **not before you know `mode`.** If no response this session has carried it, call `tandem_checkInbox` now.
6. `tandem_checkInbox` — check for user messages and actions (orchestrator only in a multi-agent workflow)
7. Repeat steps 3-6 for each section
8. `tandem_save` — persist edits to disk when done (a `.pmd` only when the user asks; see Hard Rule 9)

When you write a new document wholesale (create the file on disk, then open it), pass `authoredBy: "claude"` to `tandem_open`, or the editor shows your text without an author. Pass it only when you have just written the whole file: it marks all of the text as yours.

## Annotation Guide

- **`tandem_comment`**: an observation or a question.
- **`tandem_comment` with `suggestedText`**: a replacement the user accepts or rejects in one click. **Prefer it whenever you can write the replacement;** the comment text gives the reason. It cannot create paragraphs.

**The cards you may change are the ones you wrote; the user's you answer.** `tandem_editAnnotation` refuses the user's cards with `NOT_OWNED`.

**Accepting your own work is the user's decision, never yours.** Accepting your own annotation, or anything with `suggestedText`, returns `ACCEPT_REFUSED`. You may accept a user's plain comment, but only when they asked you to. To withdraw a finding of your own, use `tandem_resolveAnnotation` with `action: "dismiss"`, and say so in chat. What you resolve is stamped `resolvedBy: "claude"` and stays out of `userResponses`.

**Notes** (`type: "note"`) are the user's own and are never sent to you. Don't act on one unless the user brings it up in chat.

**User comments.** User-authored `type: "comment"` annotations are the ones to respond to. **Answer a user's comment in its own thread with `tandem_annotationReply`**, not in chat: Tandem cannot tell that a chat message answered a comment, so it may hand that comment out again. If the work will take a while, first reply with `inProgress: true` ("I'm on it"); it answers nothing, so reply again with the answer, without `inProgress`. A final reply answers what your polls handed you in that thread, as long as you keep passing back the `cursor`, and those entries stop arriving in `tandem_checkInbox`. The user editing the comment, or replying in the thread again, re-opens it: the edited comment, or only the new reply, arrives again, so answer what is new. A reply may carry `suggestedText`, a refined replacement for the parent's range. Where the thread takes no reply (`ANNOTATION_RESOLVED`, `NOT_OWNED`, or `INVALID_ARGUMENT` because the card is private), leave a fresh `tandem_comment` or answer in chat; for any other `INVALID_ARGUMENT`, fix the call as its message says and retry. A comment held back in Solo answers `NOT_FOUND`: hold your answer until the mode is back to Tandem, unless the user asked about it in chat; then answer in chat.

## Reacting to Document Events

Selections are not sent as events of their own. A pushed chat message carries the user's selection as `selection`, and a polled one may carry it as `anchor`. A poll also shows the latest selection as `activity.selectedText`, made at `activity.selectionAt`. It may not be what they have selected now, and both are `null` if that text has changed since. A very long one arrives cut, with `...` at its end: read all of it with `tandem_getContext`, with the item's `documentId` and the `from` and `to` beside it (`activity.selectionRange` for `activity.selectedText`), and check that it starts the same. React to the document with `tandem_reply`, except an answer to a user's comment, which goes in that comment's thread; keep terminal output for work that is not about the document. In Solo mode, hold reactions until the user sends a chat message.

## Review Workflow

1. `tandem_open` the document.
2. Annotate with findings — after you know `mode`; in Solo, hold them and tell the user you are holding them.
3. `tandem_exportAnnotations` — generate a review summary the user can share. `heldFromExport` counts annotations held back by Solo, but not held replies, so it is a floor, not a total.

Then pick an ending, and say which one you're doing:

- **Leave it to the user.** Annotations stay in the session, not in the file (a `.pmd` can take them; see Hard Rule 9).
- **`tandem_save`** writes your edits to the file now. An open `.md` or `.txt` file also auto-saves from time to time; a `.pmd` never does, and is saved only when the user asks. Check `saved` in the result before you say it was saved.

A save is reversible: `tandem_restoreBackup` with no `backup` lists snapshots, and with `backup` set restores one in place (for a `.pmd`, only its text, in the editor).

## When the tandem_* Tools Are Absent

**If this session has no `tandem_*` tools at all, do not work around it.** This is about what you have now, even if earlier turns or a resumed conversation used the tools. If you have them and a call failed, go to Error Recovery instead. Claude Code connects to Tandem when the session starts, so the whole toolset is missing whenever that connection was not made.

**1. Do not edit the target file by any other means** unless the user, told that Tandem isn't there, then asks for exactly that; do not offer to. The user asked for their document in Tandem: an edit made outside it is invisible in the editor, unreviewable, and looks like success. **Absence of the toolset means stop.** This holds even when the file is right there and the change is trivial. Don't search for the tools either: no `ToolSearch` or connector listing surfaces a server that never connected.

**Four causes, and they take different fixes.** First, read the failure Claude Code reports for the Tandem server, if there is one:

- **It carries the code `-32003`** (listed as `<server name> (-32003): "…"`), or its message begins with one of the two sentences quoted under "License refusal" below. Tandem *is* running, with its AI features off. Skip steps 2 and 3 and follow "License refusal".
- **It names `npx`** (`command not found`, `is not recognized`, `ENOENT`, or exit code `127`), or a notice says the Tandem plugin's monitor failed with exit 127, or this skill was loaded from the Tandem plugin (its name is `tandem:tandem`) and the failure names `node` in the same way or reads `Failed to spawn process: No such file or directory`. Claude Code could not find Node.js, which the plugin starts through; Tandem may well be running. Skip steps 2 and 3 and say:

  > Claude Code couldn't start the Tandem plugin because Node.js isn't on the PATH it was started with. Install Node.js 22.12.0 or newer, then restart Claude Code, starting `claude` from a terminal rather than a desktop icon. If you use only the Tandem desktop app, you can instead run `claude plugin uninstall tandem@tandem-editor`, connect through Tandem's **Settings → AI Assistant** (it needs no separate Node.js), and restart Claude Code.

- **Anything else, or no message at all:** step 2. That includes a `-32000` saying Tandem's upstream is unreachable, and a line saying only that the connection was skipped because of a recent cached failure. **If this skill was loaded from the Tandem plugin (its name is `tandem:tandem`) and that is all you have,** give step 2's message and add one sentence: "If Tandem is already running, the plugin itself may not have started: it needs Node.js 22.12.0 or newer on the PATH Claude Code was started with."

**2. Tandem is not running (the common cause).** Say all three parts, because launching Tandem does not repair a session that started without it:

> Tandem server not running. Start the desktop app or run `tandem start`, then run `/mcp` to reconnect this session.

If `/mcp` then reports `-32003`, follow "License refusal".

**3. If the tools are still absent after that, Tandem was never configured for this client.** One exception first: if this skill was loaded from the Tandem plugin (its name is `tandem:tandem`) and Tandem is running, the plugin did not start. Say that it needs Node.js 22.12.0 or newer on the PATH Claude Code was started with (and, if it is older than Tandem 1.3, npm able to reach its registry), offer the desktop-app alternative from the Node.js message above, and do not suggest `tandem setup --apply`. Otherwise say:

> Tandem isn't set up for Claude Code on this machine. Run `tandem setup --apply`, or open Tandem and use **Settings → AI Assistant**, then restart Claude Code.

**License refusal (`-32003`).** Tandem is running but has turned its AI features off. Relay the error's message rather than paraphrasing it, and act on how it begins. When the session connects, Claude Code may cut it short with `…`; Tandem's **Settings → License** shows it in full.

- **"Tandem is unlicensed, so its AI features are turned off"** → relay the message, which gives the purchase link; never invent one. Add that the key is activated in Tandem's **Settings → License**, and then, if the refusal came when the session connected, that they run `/mcp` in Claude Code.
- **"Tandem's AI features are off because your license could not be verified"** → the user's license is installed but did not verify, and they most likely paid for it. Relay the message's own fix: a reissue, an update, or entering the key again in **Settings → License**. If the quote ends in `…`, say that **Settings → License** shows the whole message. If this was reported when the session connected, add that once it is fixed they run `/mcp` in Claude Code. Never tell them to buy a license, and never say they lack a license.
- **Any other message** → say only that Tandem's AI features are off and that Tandem's **Settings → License** says why. Do not guess which case it is.

Those four are the whole set. Do not invent a fifth: there is no per-chat connector toggle to enable and no MCP setting to hand-edit.

## Error Recovery

Read the message, and `details` when it is there. These are the ones that need more than the message says:

- **`RANGE_MOVED` / `RANGE_GONE`** — use the returned `resolvedFrom`/`resolvedTo`, or, when the text is gone, re-read the section and think again.
- **`EXTERNAL_CONFLICT`** — the file changed on disk. The choice is the user's (see Hard Rule 6); never force a reload to get around it.
- **A result carrying `backupKept`** — a forced reload, a restore or a close discarded unsaved edits, and Tandem kept them first. Tell the user, and offer to restore them now: only the three newest are kept per document. This makes those actions recoverable; it does not make them yours to take without asking.
- **`BACKUP_FAILED`** — nothing was changed, because the unsaved edits could not be backed up. Do not retry. Tell the user and ask how to proceed.
- **`NOT_DOC_OWNER`** — another session answers that document or chat message. Do what the message says. Never `tandem_open` a document only to get past this; take one only when the user asked you, in your own conversation, to work on it. For a chat message, do not send that reply.
- **`DOCUMENT_BUSY`** — your call was not run. Read the document again, retry once, and if it is refused again tell the user.
- **`NO_DOCUMENT`** — `tandem_listDocuments` shows what is open. Open a file only when the user's request needs one. `tandem_checkInbox` and `tandem_reply` work with no document open, so chat still reaches you.
- **A tool error that begins with one of the two sentences quoted under "License refusal", or that carries `-32003` or names `LICENSE_REQUIRED`** — Tandem turned its AI features off mid-session. The error usually arrives as the bare message, with no code, so match on how it begins, or, when it is JSON, on which of the two sentences it contains. Tell the user once, with the same three branches as "License refusal", and again only if the message changes. Do not edit the file another way, or offer to. While it lasts, suspend the every-2-3-calls inbox poll: make at most one read-mode `tandem_status` per user turn, and resume polling on the first success. After the user activates, calls work again within about a minute, with no `/mcp` unless the message asks for it. A monitor line (`Tandem: …`) or a `license_refused` channel event saying the same is this refusal too: not a wake, and not a reason to poll or arm. With neither sentence in it, use the "any other message" branch.
- **A `tandem_*` call fails with `-32000`, or says the Tandem MCP server is not connected** — the connection dropped, or Tandem did not answer in time. Make one read-mode `tandem_status`; it can take up to half a minute. If it works, the connection is back and no `/mcp` is needed. If the call that failed was a write, it may have landed: re-read before you repeat it, and never resend it blind. If any of these calls returns a license refusal, follow that entry instead. If the status call fails too, stop calling Tandem and say: "Tandem isn't answering. Start the desktop app or run `tandem start` if it is closed, then tell me." When they answer, try `tandem_status` once more; only if that fails, ask them to run `/mcp`. Do not edit the file another way, or offer to.
- **`tandem_checkInbox` or `tandem_status` fails because its result does not match the tool's output schema** — Tandem was updated while this session stayed open. Tell the user to restart this session, or reconnect Tandem's server (`/mcp` in Claude Code).

## Session Handoff

When starting a new Claude session with Tandem already running:

1. `tandem_status()` — check `openDocuments` for restored sessions
2. `tandem_listDocuments()` — see all open docs with details
3. `tandem_getOutline()` — orient on the active document
4. `tandem_getAnnotations()` — see what was already reviewed
5. Continue where the previous session left off

## Multi-Document

With several documents open, always pass `documentId`: without it a call targets the active document, which may have changed since your last call. **The one exception is `tandem_checkInbox`: call it with no `documentId`**, which covers every open document that is yours to answer. Each comment, response and reply it returns carries its own `documentId`; pass that to whatever you call next, because a range from one document lands on the wrong text in another.

When another session is connected too, the documents it holds are left out of your poll, and `ownership.notYours` and the summary name them. `ownership.holding` is the truth about what you hold: `ownership.changed` only explains past changes to `holding`, may be incomplete (after a Tandem restart, after a poll response that never reached you, and in other cases), and it does not change what you may do.

## Project Context Discovery

Tandem launches you in one working folder (the user's home by default, or **Settings → AI Assistant → Claude working folder**). When you work on a file outside it:

1. **Read `<docDir>/CLAUDE.md`** if it exists: it is the project's own playbook.
2. **Walk up** from `<docDir>` looking for `CLAUDE.md`, `.claude/`, `README.md` or a package manifest to find the project root.
3. **Surface a relaunch nudge** if you find `.claude/skills/`, `.claude/agents/`, `.claude/hooks/` or a `.mcp.json` you haven't loaded, and it would materially change what you can help with (a relaunch ends the current conversation): *"I see project-specific Claude tools at `<path>`. I can't load them in this session — open the command palette and run `Relaunch Claude in this folder` if you'd like me to pick them up."*
