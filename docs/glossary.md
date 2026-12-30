---
tags: [glossary, reference]
aliases: [Glossary, Tandem glossary, Terms]
---

# Glossary

Plain-language definitions of the words Tandem's docs use. Each entry links to the doc that
owns the detail; when the two disagree, the linked doc wins. Back to the [docs hub](README.md).

**By theme**

- **Working with the AI:** [Solo mode](#solo-mode) · [Tandem mode](#tandem-mode) ·
  [annotation](#annotation) · [comment](#comment) · [suggestion](#suggestion) · [direct edit](#direct-edit) · [note](#note) ·
  [highlight](#highlight) · [pending, accepted, dismissed](#pending-accepted-dismissed) ·
  [inbox](#inbox) · [chat](#chat) · [who answers your chat](#who-answers-your-chat) ·
  [local-model collaborator](#local-model-collaborator) · [default model](#default-model) ·
  [endpoint](#endpoint) · [local period](#local-period)
- **Documents:** [scratchpad](#scratchpad) · [read-only document](#read-only-document) ·
  [upload](#upload) · [Portable Markdown](#portable-markdown) · [documentId](#documentid)
- **Connecting and waking Claude:** [MCP](#mcp) · [MCP server](#mcp-server) ·
  [Tandem's Claude](#tandems-claude) · [supervisor](#supervisor) · [wake watch](#wake-watch) ·
  [plugin wake](#plugin-wake) · [channel shim](#channel-shim) · [push and pull](#push-and-pull)
- **Switched off, switched on, or removed:** [ships dark](#ships-dark) · [LAN bind](#lan-bind) ·
  [licensing gate](#licensing-gate) · [multi-session document ownership](#multi-session-document-ownership) ·
  [.docx support](#docx-support) · [Cowork setup](#cowork-setup)
- **Under the hood:** [Hocuspocus](#hocuspocus) · [Y.Doc and CRDT](#ydoc-and-crdt) ·
  [flat offsets](#flat-offsets) · [ProseMirror positions](#prosemirror-positions) ·
  [RelativePosition](#relativeposition) · [degraded anchor](#degraded-anchor) ·
  [origin tags](#origin-tags) · [CTRL_ROOM](#ctrl_room)
- **Your machine:** [app-data directory](#app-data-directory) · [auth token](#auth-token)
- **Contributing:** [reserved harness ports](#reserved-harness-ports) · [ADR](#adr) ·
  [claim tests](#claim-tests)

## Solo mode

One of the two collaboration modes, switched from the title bar. In Solo, the comments and replies
you write are held back from the AI until you switch to Tandem mode; chat messages and document
edits still flow both ways. The hold is enforced on everything the AI reads, while the AI's own
restraint during Solo is a request from Tandem's skill, not a block. The mode is app-wide, not
per document. See [Solo / Tandem mode](user-guide.md#solo--tandem-mode) and
[Privacy and trust](../README.md#privacy-and-trust).

## Tandem mode

The default collaboration mode: your comments and replies reach the AI as you write them, and its
annotations appear as they arrive. Switching from Solo back to Tandem releases everything that was
held, together. See [Solo / Tandem mode](user-guide.md#solo--tandem-mode).

## Annotation

Feedback attached to a span of text: a [highlight](#highlight), a [comment](#comment) or a
[note](#note). Annotations are stored beside the document's content, not inside it, so they never
change your file and they follow their text as it is edited. See
[Annotations](user-guide.md#annotations) and
[ADR-027](decisions.md#adr-027-annotation-system-redesign--audience-based-model).

## Comment

The shared annotation type: you write comments to ask the AI something about a passage, and it
writes comments to give you feedback. Each one appears as a card in the side panel or the margin.
See [Comment](user-guide.md#comment).

## Suggestion

An AI comment that carries replacement text. Its card shows the change as a diff, and accepting it
rewrites the passage; Undo reverts both the text and the card. Only the AI makes suggestions; to
get one, ask in a comment. See [Comment](user-guide.md#comment).

## Direct edit

A change the AI makes in the text by itself, without waiting for you, usually because you asked for it.
It appears at once, in the AI's color. With a setting on, a bar lets you step through them and keep each
one or put the earlier text back. See [The AI's direct edits](user-guide.md#the-ais-direct-edits).

## Note

A private annotation for yourself. The AI cannot read, edit, resolve, remove or reply to a note through
any tool or event, in either mode. You can promote a note to a comment if you later want the AI to see
it. See [Note](user-guide.md#note) and
[ADR-027](decisions.md#adr-027-annotation-system-redesign--audience-based-model).

## Highlight

A coloured mark you put on text, in one of four colours, to flag a passage for yourself. The AI
never creates highlights. See [Highlight](user-guide.md#highlight).

## Pending, accepted, dismissed

The three states of an annotation. A new one is pending; **Accept** or **Dismiss** resolves it,
and accepting a suggestion also applies its text. Only pending annotations can be edited.
See [Reviewing annotations](user-guide.md#reviewing-annotations) and
[ADR-035](decisions.md#adr-035-annotation-lifecycle-module).

## Inbox

What the AI pulls with `tandem_checkInbox`: your new chat messages, comments and replies, and your
accepts and dismissals since it last looked, plus the current mode. The inbox is the authority on
what the AI has been told; every push route only nudges Claude to check it. See
[Awareness tools](mcp-tools.md#awareness-tools) and
[Polling remains authoritative](user-guide.md#polling-remains-authoritative). During a
[local period](#local-period) the inbox hands the AI nothing: it returns one line saying chat is
answered elsewhere, and nothing it was owed is lost.

## Chat

The conversation panel beside the document. There is one chat thread for the whole app, not one
per document; each message records which document it was sent from. Claude answers with
`tandem_reply`, unless [who answers your chat](#who-answers-your-chat) is set to a local model.
Chat is never held in Solo mode. See [Chat](user-guide.md#chat) and
[ADR-048](decisions.md#adr-048-chat-stays-global-ctrl_room-scoped-not-document-scoped).

## Local-model collaborator

Letting a model on your computer or local network (Ollama, LM Studio, llama.cpp or another OpenAI-compatible server)
answer chat instead of the assistant you connect and, if you allow it, comment and suggest changes. On from v0.32.0,
in Settings → **Models & chat**. See [User guide → Local models](user-guide.md#local-models) and
[ADR-039](decisions.md#adr-039-non-mcp-model-providers-local-slice-v10-cloud-slice-v11).

## Who answers your chat

The switch in Settings → **Models & chat** that decides whether **Connected assistant** (an app you
connect, or the assistant Tandem runs for you) or **Local model** answers the chat panel. It starts on
Connected assistant. While it is set to the local model, the title bar shows the
model's name, the status pill reads "Chat: your local model", and Tandem's own assistant is not started.
See [Local models](user-guide.md#local-models).

## Default model

The local model marked **Default** in Settings → Models & chat: the one that answers when chat is set to
a local model. If none is marked and exactly one local model is On, that one is used; if several
are On and none is marked, none answers and Tandem says why.

## Endpoint

The address of the model server a local model runs on, entered in Settings → Models & chat. It must be a
plain `http` address on this computer (`127.0.0.1`, `localhost` or `[::1]`) or a numeric private
IP address on your local network (such as `192.168.1.50`), with its port. Tandem sends your
document's text only there, and to a local network address it travels unencrypted.

## Local period

The time during which [who answers your chat](#who-answers-your-chat) is set to a local model.
Throughout it, `tandem_checkInbox` hands Claude nothing and nothing wakes it; chat sent during it is
never handed to Claude afterwards. Comments and replies written during it reach Claude once chat
is switched back. See [Awareness tools](mcp-tools.md#awareness-tools).

## Scratchpad

A Markdown document not tied to any file, for drafting before you decide where the text belongs.
It comes back when Tandem restarts, and is gone once you close its tab.
**Save As** turns it into an ordinary file. The AI can create one with `tandem_scratchpad`. See
[Scratchpads](user-guide.md#scratchpads) and
[Using scratchpads for drafting](workflows.md#using-scratchpads-for-drafting).

## Read-only document

A document Tandem opens for reading and annotating but never writes back. The status bar shows
**Review Only**, with a button to edit it, or a copy of it, where that is possible. Uploaded files,
every HTML file and the changelog opened from Settings are read-only. See [Supported formats](user-guide.md#supported-formats).

## Upload

In the browser build, a file opened through the **Open File** dialog's **Browse…** button. It gets
a synthetic `upload://` path and is always read-only: saving keeps its annotations but cannot write
to disk. See [Opening files](user-guide.md#opening-files).

## Portable Markdown

A document format (`.pmd`, still a draft) that keeps Markdown together with its styles, images, page
layout, form fields, comments and signatures in one file. Tandem edits the text, shows the laid-out
pages beside it, exports them as a PDF, and writes the file only when you save. See
[Portable Markdown](user-guide.md#portable-markdown).

## documentId

The stable ID of an open document, derived from its file path. Most MCP tools take an optional
`documentId` and default to the active document. Two kinds differ: `tandem_checkInbox` polls
every open document by default, and the four tools that take an annotation ID (resolve, remove,
edit and reply) default to whichever open document holds that annotation. See
[Multi-document support](mcp-tools.md#multi-document-support) and
[ADR-010](decisions.md#adr-010-docidfrompath-for-multi-document-room-names).

## MCP

The Model Context Protocol, an open standard that lets AI clients call tools. It is Tandem's
integration contract: Claude Code is the default and most-tested client, and any MCP-capable
client can connect. See [Integrations](integrations.md#the-mcp-integration-policy) and
[ADR-038](decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration).

## MCP server

The part of the Tandem server that AI clients connect to over HTTP, on this computer only. It
exposes the MCP tools and also serves the editor's `/api` routes. Each connected client gets its
own MCP session. See the [MCP tool reference](mcp-tools.md) and
[ADR-045](decisions.md#adr-045-mcp-transport-multiplexing--one-mcpserver-per-session-keyed-by-mcp-session-id).

## Tandem's Claude

A Claude Code session that Tandem starts and runs in the background to answer your chat and
comments. You can start or turn it off from the chat panel, and choose how it starts and whether
it stops when idle under Settings → AI Assistant. It is woken by the [supervisor](#supervisor),
so it needs no push setup. While chat is set to a local model, Tandem does not start it. See [Tandem's Claude in chat](user-guide.md#tandems-claude-in-chat).

## Supervisor

The server component that launches Tandem's Claude and wakes it. When a chat message or annotation
event arrives, it writes a short turn telling Claude to check its inbox; the turn carries no
content, and Solo holds apply to it. A chat message, or your reply on one of Claude's comment
threads, can also start a stopped Tandem's Claude. See
[Auto-launched sessions](architecture.md#auto-launched-sessions-do-not-use-the-channel-1266) and
[A message starts a stopped Claude](architecture.md#a-message-starts-a-stopped-claude-2196).

## Wake watch

The self-armed push route for a Claude Code session you start yourself: Claude watches a wake
stream on the Tandem server with its built-in Monitor tool, and each frame tells it to check its
inbox. Frames carry no message content. See
[Real-time updates](../README.md#real-time-updates) and
[ADR-049](decisions.md#adr-049-the-self-armed-wake--ws-transport-no-arbitration-payload-free-frames).

Tandem's skill arms the watch automatically on the first Tandem response that carries the
wake-stream address: `tandem_open`, `tandem_scratchpad` or a read-mode `tandem_status`. Claude
Code ends a watch after at most 30 minutes, and the skill re-arms it.

It works only where Claude Code offers a Monitor tool. That tool is enabled per account, and on
Bedrock, Vertex or Foundry, or with telemetry or nonessential traffic turned off, it also needs
Claude Code 2.1.310 or later; on Windows it also needs Git Bash. A Claude Code permission
rule that denies every Bash command removes the tool, and one that asks about every Bash command
prompts you each time the watch starts. The stream answers only on this computer. Where
Claude Code offers no Monitor tool, the [plugin wake](#plugin-wake) or the
[channel shim](#channel-shim) is the fallback.

## Plugin wake

The part of Tandem's Claude Code plugin that wakes an idle session. It is a Claude Code *mod*: a
small script that Claude Code runs itself, so it needs no Monitor tool, no Git Bash and no channel
flag. It starts listening after Claude's first successful use of a Tandem tool in a session, not
before, so ask for Tandem by name. When something new is waiting it sends Claude one fixed sentence,
which says to check the [inbox](#inbox) and never what is in it. It needs Claude Code 2.1.333 or
newer; on an older version the plugin's tools work and the wake stays off. Plugins from before
Tandem 1.3 used a *plugin monitor* for this. See [Plugin install](../README.md#plugin-install) and
[Plugin wake](architecture.md#plugin-wake).

## Channel shim

An optional relay (`tandem-channel`) that delivers Tandem events into a Claude Code session through
Claude Code's channels feature. It is opt-in: the setup wizard cannot register it; only
`tandem setup --apply --with-channel-shim` does, and Claude Code must also be started with the
channel flag each time, in an interactive session. The desktop app does not install the `tandem`
command, so a desktop-only user needs the npm install to run that setup. It depends on no Monitor
tool and works on older versions of Claude Code, which makes it the fallback when the other routes are
unavailable. See
[Real-time updates](../README.md#real-time-updates) and
[Why the channel is opt-in](architecture.md#why-tandem-channel-is-opt-in).

## Push and pull

Pull is the AI checking its [inbox](#inbox), and it is always authoritative. Push is a route that
wakes an idle Claude. Sessions Tandem launches are woken by the [supervisor](#supervisor), with no
setup. For a Claude Code session you start yourself there are three routes: the
[wake watch](#wake-watch), the [plugin wake](#plugin-wake) and the
[channel shim](#channel-shim). An OpenCode you open is woken by a
plugin that setup adds to it, and Tandem wakes a Codex you open itself. Push is best-effort; a
wake can be dropped or rate-limited, so Claude keeps polling. In Solo mode only chat messages are
pushed. See [Real-time push](user-guide.md#real-time-push-recommended).

## Ships dark

Built, merged and tested, but switched off in release builds by a constant in the source, so users
cannot reach it. Docs that describe a dark feature describe the code, not something you can use
today, and turning one on follows its ADR's checklist. The
[LAN bind](#lan-bind) ships dark. The
[licensing gate](#licensing-gate) and [multi-session document ownership](#multi-session-document-ownership)
shipped dark and are now on. [Cowork setup](#cowork-setup) shipped dark and was then removed. Each one's ADR is listed under
[Internals → Decisions by topic](maps/internals.md#decisions-by-topic).

## .docx support

Tandem does not open or save Word documents, and no work towards it is planned. It once did, and
[ADR-061](decisions.md#adr-061-word-support-is-dropped) records why that ended. To work on a Word
document, save a copy from Word as Plain Text (`.txt`) to edit it, or as Web Page (`.html`) to
review it; an HTML file opens read-only. See [Supported formats](user-guide.md#supported-formats).

## Cowork setup

Versions up to v0.28.0 could set Tandem up inside Cowork, Claude Desktop's separate agent mode, on
Windows. That setup has been removed ([ADR-062](decisions.md#adr-062-tandems-cowork-setup-is-removed)).
What an earlier version wrote stays until you uninstall. See [Cowork](../README.md#cowork) and
[data-locations](data-locations.md#if-you-enabled-cowork-in-an-earlier-version).

## Licensing gate

The v1.0 one-time paid licence. Without a key, Tandem stays a fully editable editor and only the AI
features are refused, at the points where the AI connects. It is on from v1.0. Every pre-1.0 release, where it shipped dark,
stays free for personal use and individual self-hosting with nothing enforced. See [How licensing works](licensing-explained.md) and
[ADR-040](decisions.md#adr-040-audience-and-monetization-individuals-same-canvas-moat-free-beta-to-one-time-license).

## LAN bind

Letting the server listen beyond this computer. It ships dark: Tandem binds to the loopback address
only and refuses a non-loopback bind host. See [LAN exposure](configuration.md#lan-exposure),
[Network posture](security.md#network-posture) and
[ADR-056](decisions.md#adr-056-the-non-loopback-bind-ships-dark).

## Multi-session document ownership

Letting each open document, and each chat message, belong to at most one AI session, so two Claude
sessions don't answer or write over each other. It shipped dark and is on since the flip. See
[ADR-054](decisions.md#adr-054-multi-session-document-ownership--identity-and-shipping-dark).

## Hocuspocus

The WebSocket server that keeps each open document in sync between the Tandem server and the
editor, one room per document. See
[ADR-002](decisions.md#adr-002-hocuspocus-for-yjs-websocket-hocuspocusprovider-on-the-client) and
[Container diagram](architecture.md#container-diagram).

## Y.Doc and CRDT

A CRDT (conflict-free replicated data type) lets several editors change the same data and merge
without locks. Tandem uses Yjs: each open document is one Y.Doc holding its content, annotations and
presence, and every change goes through the server's copy. See
[Shared state](architecture.md#shared-state-ydoc).

## Flat offsets

Character positions into a document's plain text, as the server and the MCP tools count them.
They include heading prefixes such as `## ` and the line breaks between blocks, and are counted in
UTF-16 code units. See [Coordinate systems](architecture.md#coordinate-systems) and
[Coordinate system](mcp-tools.md#coordinate-system).

## ProseMirror positions

The editor's own positions, which count node boundaries instead of characters and include no
heading prefixes. They stay inside the editor; the AI never sees them. See
[Coordinate systems](architecture.md#coordinate-systems).

## RelativePosition

A Yjs anchor tied to particular characters rather than to a number, so it keeps pointing at the
same text while others edit. An annotation keeps one beside its flat range, and
`anchoredRange()` creates the two together. See
[Yjs RelativePosition](architecture.md#yjs-relativeposition-crdt-anchored-ranges).

## Degraded anchor

An annotation whose anchor no longer matches the text it was made on, usually because that text was
edited or deleted. `tandem_getAnnotations` marks it `degraded` and reports the last range the server
trusted. See [Annotation tools](mcp-tools.md#annotation-tools) and the
[Y.js / CRDT gotchas](gotchas.md#yjs--crdt).

## Origin tags

A label on every change to a Y.Doc saying where it came from (the MCP tools, file sync, the browser
and so on), applied through helper functions. The label decides which changes become events for the
AI, which stops Tandem echoing the AI's own edits back to it. See
[Which helper to use](gotchas.md#origin-tagging--which-helper-to-use-critical-rule-2) and
[ADR-031](decisions.md#adr-031-origin-tagged-transaction-wrappers).

## CTRL_ROOM

A reserved sync room for app-wide state rather than for one document: the list of open documents,
the Solo/Tandem mode and the chat thread. It is never a valid document ID. See
[Multi-document rooms](architecture.md#ydoc-identity-and-multi-document-rooms) and
[ADR-048](decisions.md#adr-048-chat-stays-global-ctrl_room-scoped-not-document-scoped).

## App-data directory

The folder where Tandem keeps its own state: saved sessions, the durable annotation store, backups
taken before it overwrites a file, and integration and launcher settings. The desktop app and the
npm install use separate folders, and logs live elsewhere. Your documents stay where they are. See
[App data directory](data-locations.md#app-data-directory) and
[Configuration](configuration.md#app-data-directories).

## Auth token

A random secret Tandem generates so that callers from outside this computer must prove who they
are; callers on this computer do not need it. The desktop app keeps it in the OS keychain, the npm
install in a file; a desktop app with no keychain entry (or no keychain) uses that same file.
`tandem rotate-token` replaces the npm install's token file only; it does not reach a token held
in the desktop app's keychain (see [OS keychain](data-locations.md#os-keychain)). See
[Auth tokens](security.md#auth-tokens) and [Rotating the token](configuration.md#rotating-the-token).

## Reserved harness ports

Dedicated ports, defined in `scripts/test-ports.ts`, that the end-to-end and performance test runs
use instead of the product's own, so tests can run beside a live Tandem. Anything else holding them
is refused or stopped. See [Running E2E tests](../CONTRIBUTING.md#running-e2e-tests) and the
[Testing gotchas](gotchas.md#testing--e2e).

## ADR

Architecture Decision Record: a numbered entry in [decisions.md](decisions.md) recording a choice,
why it was made and what it rules out. A superseded ADR gets a dated amendment rather than a
rewrite. The [internals map](maps/internals.md) groups the key ones by topic.

## Claim tests

Tests under `tests/docs/` (for example
[`wake-availability-claims.test.ts`](../tests/docs/wake-availability-claims.test.ts)) that read the documentation and fail when a sentence,
count or list in a doc stops matching the code, or when a claim already proven false comes back.
If one fails after a doc edit, it has flagged a pinned phrase. See the
[docs audit's method section](reviews/2026-10-20-docs-audit.md#2-method-and-scope).
