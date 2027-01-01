# Workflows

> **Scope:** Real-world usage patterns. Examples use Claude Code as the default AI integration per [ADR-038](https://github.com/bloknayrb/tandem/blob/master/docs/decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration); patterns generalize to any MCP-capable client speaking the same MCP tools at `http://127.0.0.1:3479/mcp`.

> **Looking for editor UI help?** See the [User Guide](https://github.com/bloknayrb/tandem/blob/master/docs/user-guide.md) for how to use the editor, annotations, chat, and keyboard shortcuts. This document covers Claude Code workflows with MCP tool examples.

Real-world patterns for using Tandem with Claude on the kinds of documents an individual writes and reviews — reports, proposals, and prose drafts. The scenarios below use concrete example documents, but the workflow is the same whatever you are working on.

> **Note:** These workflows assume the desktop app, where the server runs automatically and the first-run wizard connects Claude Code. If you installed via npm instead (`npm install -g tandem-editor`), run `tandem` to start the server and complete the first-run wizard — or, for a scripted setup, run `tandem setup --apply` first.

## Quick Start (npm Global Install)

**Setup:** First-time user installs Tandem globally and connects Claude.

```bash
npm install -g tandem-editor
tandem            # launches the editor; the first-run wizard connects your AI
```

Prefer a non-interactive setup (CI / dotfiles)? `tandem setup --apply` finds Claude Code, Claude Desktop, OpenCode and Codex, connects each one it finds, and installs a Claude Code skill with workflow guidance. With only Claude Code installed it prints:
```
Tandem Setup (--apply)

Detecting AI assistants...
  Found: Claude Code (~/.claude.json)

Writing MCP configuration...
  ✓ Claude Code

Installing Claude Code skill...
  ✓ ~/.claude/skills/tandem/SKILL.md

Setup complete! Start Tandem with: tandem
Then in Claude, your tandem_* tools will be available.
```

Bare `tandem setup` (no flags) prints this guidance instead of writing anything — setup is wizard-driven; `--apply` is the explicit opt-in to write config.

The skill teaches Claude how to use Tandem's MCP tools effectively — workflow patterns, annotation strategy, Solo/Tandem mode respect, and error recovery. The skill loads when you first use Tandem in a session — ask for Tandem by name.

Start Tandem from any directory:
```bash
tandem
```

The server starts. The desktop app opens its own window; the npm install opens nothing and prints the URL to visit instead — `http://127.0.0.1:3479`, served by the same process. (`http://127.0.0.1:5173` is the Vite dev server, and only exists in a source checkout.) `sample/welcome.md` loads on first run with the onboarding tutorial.

In a separate terminal, start Claude Code as you normally would:
```bash
claude
```

Then try:
```
"Let's work on the welcome document in Tandem"
```

Claude connects to the running Tandem server, opens the document, and starts reading. Asking for Tandem by name is what runs the bundled skill on first use. Where Claude Code offers a Monitor tool, the skill makes one automatic attempt to open a watch on Tandem's wake stream on the first Tandem response carrying a wake-stream address — `tandem_open`, `tandem_scratchpad` or a read-mode `tandem_status` — so your comments and chat messages reach it while it is idle.

The [Tandem plugin](https://github.com/bloknayrb/tandem/blob/master/README.md#plugin-install) is a second route: it needs no flag and no Monitor tool, but it does need Claude Code 2.1.333 or newer.

If neither route is available to you, the channel shim is the fallback — and it needs both halves, registration and the flag:

```bash
tandem setup --apply --with-channel-shim
claude --dangerously-load-development-channels server:tandem-channel
```

See [troubleshooting → I sent a chat message and nothing happened](https://github.com/bloknayrb/tandem/blob/master/docs/troubleshooting.md#i-sent-a-chat-message-or-left-a-comment-and-nothing-happened) for choosing between the routes. Whichever you use, `tandem_checkInbox` is what the AI actually reads, so nothing is ever lost.

**After upgrading** (re-apply to update the skill and MCP paths):
```bash
npm update -g tandem-editor
tandem setup --apply    # re-writes MCP config with new paths
```

## Reviewing a Progress Report

**Setup:** Bryan has a monthly progress report draft and wants a review pass before sending it on.

```
Claude: tandem_open({ filePath: "C:\\Users\\you\\Documents\\progress-report-feb.md" })
```

Editor opens, document loads. Claude starts by understanding the structure:

```
Claude: tandem_getOutline()
→ { outline: [
    { level: 1, text: "Monthly Progress Report - February 2026" },
    { level: 2, text: "Executive Summary" },
    { level: 2, text: "Project Status" },
    { level: 2, text: "Cost Summary" },
    { level: 3, text: "Labor Costs" },
    { level: 3, text: "Direct Expenses" },
    { level: 2, text: "Issues and Risks" }
  ]}
```

Claude reads section by section without loading the full doc:

```
Claude: tandem_status({ text: "Working on Cost Summary...", focusParagraph: 8 })
Claude: tandem_getTextContent({ section: "Cost Summary" })
```

Bryan sees Claude's focus move to the Cost Summary section (blue tint). Claude finds an issue:

```
Claude: tandem_resolveRange({ pattern: "$12.4 million" })
→ { from: 342, to: 355 }

Claude: tandem_comment({
  from: 342, to: 355,
  text: "Q3 revenue was updated to $13.1M in the latest financial report",
  suggestedText: "$13.1 million"
})
```

One call does both jobs: `text` is the remark, `suggestedText` is the proposed replacement. The passage is marked in Bryan's editor, and the side-panel card shows the change as a word-level diff — he accepts or dismisses it with one click, and accepting applies the replacement. Repeat for each section.

When done:
```
Claude: tandem_save()
Claude: tandem_status({ text: "Done" })
```

## Cross-Referencing an Invoice (Multi-Document)

**Setup:** Bryan needs to verify that an invoice matches the work described in a progress report. Both files are open simultaneously.

```
Claude: tandem_open({ filePath: "C:\\Users\\you\\Documents\\progress-report-feb.md" })
→ { documentId: "progress-report-f-1a2b3c", fileName: "progress-report-feb.md", ... }

Claude: tandem_open({ filePath: "C:\\Users\\you\\Documents\\invoice-feb.txt" })
→ { documentId: "invoice-feb-d4e5f6", fileName: "invoice-feb.txt", readOnly: false, ... }
```

Bryan sees two tabs in the editor. Claude verifies both are open:

```
Claude: tandem_listDocuments()
→ { documents: [
    { id: "progress-report-f-1a2b3c", fileName: "progress-report-feb.md", isActive: false },
    { id: "invoice-feb-d4e5f6", fileName: "invoice-feb.txt", isActive: true }
  ], count: 2 }
```

Claude searches for dollar figures in the progress report using `documentId`:

```
Claude: tandem_search({ query: "\\$[\\d,.]+", regex: true, documentId: "progress-report-f-1a2b3c" })
→ { matches: [
    { from: 342, to: 355, text: "$13.1 million" },
    { from: 487, to: 498, text: "$2.4 million" },
    { from: 612, to: 621, text: "$847,000" }
  ]}
```

Claude cross-references against the invoice and annotates the progress report:

```
// Matches invoice
Claude: tandem_comment({ from: 342, to: 355, text: "Matches invoice line 12",
  documentId: "progress-report-f-1a2b3c" })

// Discrepancy found
Claude: tandem_comment({ from: 487, to: 498, text: "Invoice shows $2.6M -- $200K discrepancy",
  documentId: "progress-report-f-1a2b3c" })

// Not in invoice
Claude: tandem_comment({ from: 612, to: 621, text: "Not found in invoice -- verify",
  documentId: "progress-report-f-1a2b3c" })
```

Bryan switches to the progress report tab and sees three comment cards, one per figure. Claude adds a summary:

```
Claude: tandem_comment({
  from: 0, to: 40,
  text: "Invoice cross-reference: 1 match, 1 discrepancy ($200K on labor), 1 item not in invoice.",
  documentId: "progress-report-f-1a2b3c"
})
```

Bryan reviews the comments and addresses discrepancies before approving the invoice.

## Drafting an RFP Response

**Setup:** Bryan needs to draft a response to an RFP. He has the RFP open in another window for reference.

```
Claude: tandem_open({ filePath: "C:\\Users\\you\\Documents\\rfp-response-draft.md" })
```

The document starts with a skeleton. Claude drafts a section:

```
Claude: tandem_status({ text: "Drafting Technical Approach section..." })
Claude: tandem_resolveRange({ pattern: "[Technical approach content here]" })
→ { from: 156, to: 192 }

Claude: tandem_edit({
  from: 156, to: 192,
  newText: "Our approach combines a decade of hands-on experience delivering comparable projects to provide a comprehensive, low-risk solution..."
})
```

The placeholder is replaced with draft text -- Bryan sees it appear live. He edits inline in the editor, refining the language. Claude notices Bryan is working:

```
Claude: tandem_getActivity()
→ { active: true, isTyping: true, cursor: 203 }
```

Claude waits until Bryan pauses, then reviews what changed:

```
Claude: tandem_getActivity()
→ { active: true, isTyping: false, lastEdit: 1710936000000 }

Claude: tandem_getTextContent({ section: "Technical Approach" })
// Reads Bryan's edits and suggests improvements
```

## Multi-Model Workflow

**Setup:** Large document that benefits from parallel processing. Opus orchestrates, Sonnet agents handle sections.

Opus reads the outline:
```
Opus: tandem_getOutline()
// Sees 8 sections
```

Opus dispatches Sonnet agents (via Claude Code's Agent tool) with targeted context:
```
Agent A: tandem_getTextContent({ section: "Executive Summary" })
// Reviews and annotates just that section

Agent B: tandem_getTextContent({ section: "Cost Summary" })
// Reviews cost figures, cross-references

Agent C: tandem_getTextContent({ section: "Issues and Risks" })
// Checks for completeness and specificity
```

Each agent uses `tandem_comment` independently. All annotations appear in Bryan's editor in real-time. Opus monitors progress:

```
Opus: tandem_getAnnotations({ author: "claude", status: "pending" })
// Sees all annotations from all agents
```

Only Opus (the orchestrator) polls `tandem_checkInbox` in this workflow. Since #2064 a sub-agent's poll no longer hides items from Opus — each caller's `cursor` is its own — but the sub-agent would be handed the same comments and chat, act on or answer them a second time, and its acknowledgement stamps the user's chat read.

## Reviewing Annotations from the Keyboard

**Setup:** Your AI has finished and left 15+ annotations. Bryan wants to process them efficiently.

The editor's side panel shows all pending annotations with filter controls:

- Filter by type (highlights, comments, notes) — comments with replacement text show as "With replacement"
- Filter by author (Anyone, AI, You, Imported) — **AI** covers Claude's annotations and a local model's
- Filter by status (Any status, Pending, Accepted, Dismissed/resolved)

There is no separate review mode to enter — the shortcuts work wherever you are:

```
Alt+]              → Jump to the next annotation (the editor scrolls to it)
Alt+[              → Previous annotation
Ctrl+Enter         → Accept the selected annotation (or the first pending one)
Ctrl+Shift+Enter   → Dismiss the selected annotation (or the first pending one)
Escape             → Deselect
```

Each accepted suggestion applies its text change automatically. After accepting or dismissing, the resolved card briefly offers an **Undo** action; for accepted comments with replacement text, undo reverts the text change and the annotation status together.

`Alt+]` and `Alt+[` are remappable in **Settings → Shortcuts**. Accept and dismiss are not.

For bulk operations, use **Accept All** or **Dismiss All** in the side panel header. These require a confirmation step. When filters are active, bulk actions only affect the filtered annotations (e.g. "Accept 3 of 12 pending?"). To act on only some, click **Select…** and tick them.

### Solo / Tandem Mode

The **Solo / Tandem** toggle in the title bar (`Ctrl+Shift+M`) controls whether the comments and replies you write reach the AI.

- **Tandem** (default) — the AI's annotations appear as they arrive, and the comments and replies you write are visible to it.
- **Solo** — the comments and replies you author are withheld from the AI until you switch back. Each held item shows an amber **Held** pill, and the status bar keeps a running count. Chat and document edits are not affected: your chat messages still reach the AI, and it can still read, answer and edit.

Solo is a one-way hold. Tandem's skill asks the AI to hold off on new annotations while you are in Solo, but nothing hides one it creates anyway. If you would rather not see the annotation list while you write, **Settings → Panels & annotations → Hide side panel in Solo mode** (on by default) collapses the right rail whenever you are in Solo.

Switching back to Tandem releases everything you held at once. See [User Guide → Solo / Tandem Mode](https://github.com/bloknayrb/tandem/blob/master/docs/user-guide.md#solo--tandem-mode) for exactly which surfaces the hold covers.

## Onboarding Tutorial (First Run)

**Setup:** First-time user launches Tandem with no restored sessions.

The server auto-opens `sample/welcome.md` and injects four tutorial annotations:
1. A **highlight** on a sentence in the opening paragraph — demonstrates visual markers
2. A **comment** on a paragraph — shows the annotation side panel
3. A **comment** with replacement text — introduces accept/reject workflow
4. A **note** on a paragraph — a private reminder the AI never sees

A **Getting started** checklist strip appears in the top-of-shell banner stack, above the document (#1711 — it replaced a step-by-step card with a Next button that users clicked through without reading). Its three items tick independently, in any order, and only on the real action:

**Accept or dismiss a comment from Claude.** Ticks when the user accepts or dismisses an annotation — one of the two tutorial comments or a real one — from its card, in bulk, or with `Ctrl+Enter` / `Ctrl+Shift+Enter`. The signal is `useAnnotationReview`'s `recentlyResolved` set, which only the user's own resolves write, so Claude resolving one over MCP does not tick it, and neither does the user resolving their own comment in the active document (#2360; one resolved earlier on another tab is not recognised and still ticks). It also starts ticked when there is nothing left to review — every Claude tutorial seed is resolved, at least one by the user (Claude's resolves carry `resolvedBy`, #1770) — because a reload without saved ticks would otherwise leave an item no action can tick. Settings → Help & about → **Replay tutorial** resets Claude's tutorial seeds to pending (#2605), and until this tab has seen a reset seed pending, neither the seed's earlier resolve nor its stale resolved state ticks the item; after that, only the user's own resolve of it does (not Claude's, nor the dismiss that deleting its text causes). The tutorial highlight and note are the user's, so they have no Accept or Dismiss.

**Ask Claude something.** Ticks on a comment of the user's own that Claude can see (not a note, not a private comment), or a chat message the user sends, created after the strip armed. Without AI (keyless, ADR-040) the send still ticks it; no reply comes.

**Make an edit.** Ticks on a focused, local, user-authored change. Remote changes (Claude's `tandem_edit`) and Claude-authored local writes (accepting a suggestion) are skipped.

When all three are ticked the strip shows "You're ready!" with a **Done** button and completes itself after 3 s. The **×** dismisses it at any time. Either way it doesn't return (persisted to localStorage); Settings → Help & about → **Replay tutorial** re-arms it, after `POST /api/replay-tutorial` has put `welcome.md` back to the shipped text (the user's copy goes to Version history first) and reset the seeds. Ticks are saved too (`tandem:tutorialProgress`), so a reload or restart mid-checklist keeps them; completion, × and replay clear them. It is shown only while `welcome.md` is the active tab, and never to a user who completed the old card.

## Editing Annotations After Creation

**Setup:** Claude left annotations during review, and the user (or Claude) wants to refine one without deleting and recreating it.

### Editor-Side Editing

Each pending annotation card shows a pencil (edit) button. Clicking it enters inline edit mode:

- **For highlights and notes:** A single textarea appears with the current note/text content.
- **For comments:** A textarea for the comment text, plus an optional field for `suggestedText` (replacement proposal) if one exists.

Click "Save" to apply the edit or "Cancel" to discard. The annotation card shows "(edited)" after saving, with the `editedAt` timestamp.

### Claude-Side Editing via MCP

Claude can edit its own annotations programmatically:

```
Claude: tandem_editAnnotation({
  id: "ann_1710936000000_a1b2c3",
  content: "Updated observation: This figure is correct per the March revision"
})
```

For comments with replacement text, Claude can update the proposed text:

```
Claude: tandem_editAnnotation({
  id: "ann_1710936000000_g7h8i9",
  newText: "$14.2 million"
})
```

Only pending annotations can be edited — accepted or dismissed annotations are immutable.

## Session Handoff

**What persists** across server restarts (via session persistence):
- Document content (Y.Doc state, restored on reopen)
- All annotations (stored in session file alongside Y.Doc state)
- File path, format, and metadata
- Multiple documents can each have their own session

**What doesn't persist:**
- Claude's awareness state (status text, focus paragraph)
- User awareness state (selection, typing indicator)

**How a new Claude session picks up:**

1. New Claude session starts, Tandem MCP server is already configured
2. Call `tandem_status()` to see open documents (`openDocuments` array)
3. If documents are open, call `tandem_listDocuments()` for full details
4. Call `tandem_getOutline()` on the active document to orient
5. Call `tandem_getAnnotations()` to see what was already reviewed
6. Continue where the previous session left off

**If the server restarted:**

1. Previously-open documents are auto-restored on startup (no manual `tandem_open` needed)
2. Call `tandem_status()` to see which documents were restored
3. If the source file hasn't changed, the session is restored (annotations preserved)
4. If a source file was deleted from disk, the stale session is cleaned up automatically
5. Open additional documents with more `tandem_open()` calls -- each gets its own tab

**If a file changed on disk while already open (git pull, external editor):**

1. Usually nothing to do — Tandem watches open files and reloads them automatically, preserving annotations
2. **Unless the document has unsaved edits.** Then the reload is held and the editor shows a keep-vs-reload banner, because reloading would discard the only copy of those edits (the CRDT undo stack does not cover a server-side content replacement). Saves stay blocked until the user answers; `tandem_save` returns `EXTERNAL_CONFLICT` rather than reporting a success that didn't happen. Only the user can resolve it — there is no MCP tool for the choice
3. Call `tandem_open({ filePath: "...", force: true })` to force a reload regardless, only when the user asks for it
4. Force-reload discards unsaved edits and the session; annotations are kept and re-anchored, but one whose text changed may come back `degraded` — don't use it mid-review

**If chat is set to a local model** (Settings → Models & chat → Who answers your chat; see [User Guide → Local models](https://github.com/bloknayrb/tandem/blob/master/docs/user-guide.md#local-models)):

1. `tandem_checkInbox` hands Claude nothing: its answer carries only a status line saying chat is answered by a local model and that Claude should finish the step it is on and take no new work from Tandem
2. Nothing wakes Claude, and Tandem does not start its own Claude
3. Claude can still read the document and its annotations with its tools, including the local model's comments and replies
4. Chat sent while the local model answered is not handed to Claude afterwards. Once chat is switched back to **Connected assistant**, the inbox delivers new items as before

**Tip:** Always `tandem_save()` before ending a session to persist edits to disk.

## Opening Files from the Editor

Users can open files without Claude Code using the editor UI:

### Recent Files
1. Click the arrow beside the **+** at the end of the tab bar (or Shift+click the **+**)
2. Type to filter the recently opened files
3. Click one — it opens in a new tab

### Drag-and-Drop
1. Drag a file from Windows Explorer (or Finder) onto the editor area
2. A dashed border appears as a drop indicator
3. Drop the file — it opens in a new tab

### Browse or Upload
1. Press `Ctrl+O`, or click the arrow beside the **+** → **Browse files…**
2. On desktop this opens a native file picker for real (write-capable) editing
3. In the browser build it opens an **Open File** dialog instead. Its path field opens the real file on disk: type or paste the full path and press Enter. Its **Browse…** button (or a file dropped anywhere in the window) uploads a read-only copy instead. The dialog also lists your **Recent** files and **Saved sessions**. See [User Guide → Opening Files](https://github.com/bloknayrb/tandem/blob/master/docs/user-guide.md#opening-files).

**Note:** Uploaded copies have no disk path — they use synthetic `upload://` paths and are always read-only. `tandem_save` on an uploaded file saves only the session (annotations), not the file content.

## Using Scratchpads for Drafting

Scratchpads are ephemeral documents with no file on disk — useful for brainstorming, drafting outlines, or working on throwaway content without touching the filesystem.

**Opening a scratchpad:**
- Press `Ctrl+N` in the desktop app (a browser keeps that key for itself)
- Click the `+` button in the tab bar. It goes to a blank scratchpad of yours if one is open already
- Use the command palette (`Ctrl+Shift+P`) → "New Scratchpad"
- Claude can create one via `tandem_scratchpad`

```
tandem_scratchpad()
→ { documentId: "abc123", fileName: "Scratchpad.md", format: "md",
    wakeUrl: "ws://127.0.0.1:3479/api/wake" }   // wakeUrl omitted in stdio mode and for a non-loopback caller

tandem_edit({ from: 0, to: 0, newText: "# Draft Outline\n\n1. Introduction\n2. Analysis\n3. Conclusion" })
→ Content appears in the scratchpad tab
```

The user can edit alongside Claude in real-time. To keep the work, use **Save As** (`Ctrl+Shift+S`) — it turns the scratchpad into a real file. Closing a scratchpad tab that has content asks for confirmation first, and confirming discards the text. If the app or browser window closes instead, or Tandem restarts, the scratchpad reopens with its text and annotations.

**Notes:**
- Each `Ctrl+N` / `tandem_scratchpad` call creates a new scratchpad with a unique ID
- Scratchpads reopen after a restart, and are excluded from channel events (Claude is not notified of scratchpad opens/closes)
- Multiple scratchpads can be open simultaneously

## Related

- [User guide](https://github.com/bloknayrb/tandem/blob/master/docs/user-guide.md): the editor itself, annotations, chat and keyboard shortcuts.
- [MCP tool reference](https://github.com/bloknayrb/tandem/blob/master/docs/mcp-tools.md): the parameters and responses of every tool used above.
- [Integrations](https://github.com/bloknayrb/tandem/blob/master/docs/integrations.md): using these patterns with an AI client other than Claude Code.
- [Troubleshooting](https://github.com/bloknayrb/tandem/blob/master/docs/troubleshooting.md): when Claude doesn't respond or a document won't open.
- [Glossary](https://github.com/bloknayrb/tandem/blob/master/docs/glossary.md): annotations, scratchpads, Solo mode and the other terms used here.
- [All documentation](https://github.com/bloknayrb/tandem/blob/master/docs/README.md): every page, grouped by what you are trying to do.
