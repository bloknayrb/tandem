---
tags: [audience/contributor, topic/architecture]
aliases: [Architecture, System architecture, How Tandem is built]
---

# Architecture

[Home](README.md) › [Internals](maps/internals.md)


## Contents

- [Integration Compatibility](#integration-compatibility)
- [System Context](#system-context)
- [Container Diagram](#container-diagram)
- [Data Flows](#data-flows)
- [Chat Data Flow](#chat-data-flow)
- [Channel Push (Real-Time Events)](#channel-push-real-time-events)
- [Plugin Wake](#plugin-wake)
- [Shared State: Y.Doc](#shared-state-ydoc)
- [Coordinate Systems](#coordinate-systems)
- [Toast Notification Pipeline](#toast-notification-pipeline)
- [Tab Overflow and Reorder](#tab-overflow-and-reorder)
- [Onboarding Tutorial](#onboarding-tutorial)
- [Security](#security)
- [Tauri Desktop Layer](#tauri-desktop-layer)
- [Design Decisions](#design-decisions)
- [File Map](#file-map)

## Integration Compatibility

> Tandem's integration contract is **MCP**. The default integration is **Claude** (Claude Code + Claude Desktop) — it's what we recommend, what we test against, and it ships with the channel push, plugin wake, and auto-launcher features. Any MCP-capable client can connect to the same MCP HTTP endpoint and use the same MCP tools, but the Claude-specific transports don't apply. Other clients are **best-effort, MCP-contract-compatible, not validated** today. See [ADR-038](decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration).

Four terms — **MCP contract**, **default integration**, **Claude-specific extras**, and **best-effort, not validated** — are used throughout this document with the precise meanings defined in [ADR-038's term glossary](decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration) (the single source of truth).

Sections below labeled "Claude-default" describe features in the **Claude-specific extras** column. Generic MCP plumbing (the HTTP server, the SSE stream, the MCP tools) works for any MCP-capable client.

## System Context

Four rendered diagrams sit beside this file in `architecture-diagrams/`, each a JSON spec plus a pre-rendered page: [system architecture](architecture-diagrams/system-architecture.html), [Tauri desktop layer](architecture-diagrams/tauri-desktop.html), [annotation lifecycle](architecture-diagrams/annotation-lifecycle.html) and [coordinate systems](architecture-diagrams/coordinate-systems.html). No generator for them lives in this repo, so they are edited by hand and can lag the code; where one disagrees with this document, this document wins.

```mermaid
graph TB
    User["Bryan (Tandem Desktop / Browser)"]
    Claude["MCP client (Claude Code shown — default integration)"]
    Tandem["Tandem Server"]
    Shim["Channel Shim<br/>(stdio subprocess — Claude-specific)"]

    User <-->|WebSocket<br/>Tiptap + Yjs| Tandem
    Claude <-->|MCP HTTP :3479<br/>tool calls| Tandem
    Claude <-->|stdio<br/>channel notifications| Shim
    Shim <-->|SSE + HTTP<br/>events + replies| Tandem
    Tandem -->|fs read/write| Files["Local Files<br/>.md .markdown .txt .pmd<br/>.html .htm"]
```

Tandem is a single Node.js process that serves three roles simultaneously:
1. **MCP server** (HTTP on port 3479) — any MCP client connects here for tool discovery and execution via Streamable HTTP transport. Claude Code is the default and best-tested client.
2. **[Hocuspocus](glossary.md#hocuspocus) WebSocket server** (port 3478) — Editor connects here for real-time Yjs sync.
3. **Channel event source** (SSE on port 3479) — The [channel shim](glossary.md#channel-shim) connects here to receive real-time push events. Other MCP clients can subscribe to `/api/events` directly.
4. **Static file server** (HTTP on port 3479) — Serves the Vite-built client from `dist/client/` when present (global install mode).

When installed globally (`npm install -g tandem-editor`), the `tandem` CLI starts the server and serves the editor, printing the `http://127.0.0.1:3479` URL to open in a browser (it opens no window itself). Bare `tandem setup` prints wizard-driven setup guidance and writes nothing; `tandem setup --apply` writes MCP config to Claude Code and/or Claude Desktop (the auto-config-removal change that made bare setup a no-op printer shipped in v0.14.0 — #477 PR 3c-ii, ADR-038 §2b). In development, `npm run dev:standalone` starts the backend and the Vite dev server, and waits for the backend to become healthy. It deliberately starts no push consumer: an always-on consumer with no Claude behind it holds `subscribers >= 1` for the whole session, and `subscribers === 0` is the only sound negative the server has — so a standing fake consumer suppresses every feature keyed on it, for exactly the people building those features. Run `curl -N http://127.0.0.1:3479/api/events` by hand when testing push delivery.

A separate **channel shim** process (`dist/channel/index.js`) bridges the Tandem server and Claude Code's Channels API. **Claude-default — this is one of the six Claude-specific extras per ADR-038.** Claude Code spawns it as a stdio subprocess. The shim connects to the server's SSE endpoint and forwards events as `notifications/claude/channel` to Claude Code, enabling push-based communication instead of polling. Other MCP clients subscribe to `/api/events` directly without going through this shim.

Both the MCP server and editor share the same [`Y.Doc`](glossary.md#ydoc-and-crdt) instance. Edits from either side propagate to the other in real-time.

## Container Diagram

```mermaid
graph LR
    subgraph "Editor (WebView / Browser)"
        DocTabs["DocumentTabs<br/>(Svelte 5)"]
        Tiptap["Tiptap Editor<br/>(Svelte 5)"]
        AnnExt["AnnotationExtension<br/>(ProseMirror Plugin)"]
        AwExt["AwarenessExtension<br/>(ProseMirror Plugin)"]
        SidePanel["Side Panel<br/>(Svelte 5)"]
        StatusBar["Status Bar<br/>(Svelte 5)"]
        Toasts["ToastContainer<br/>(Svelte 5)"]
        Tutorial["OnboardingTutorial<br/>(Svelte 5)"]
    end

    subgraph "Tandem Server (Node.js)"
        HP["Hocuspocus<br/>WebSocket :3478"]
        MCP["MCP Server<br/>HTTP :3479"]
        API["REST API<br/>/api/open, /api/upload, /api/close"]
        ChannelAPI["Channel API<br/>/api/events, /api/channel-*"]
        EventQueue["Event Queue<br/>(Y.Map observers)"]
        Notify["notifications.ts<br/>(ring buffer + SSE)"]
        FO["documents/open.ts<br/>(open pipeline + named entries)"]
        YDoc["Y.Doc per room<br/>(one per open document)"]
        PushLiveness["push-liveness.ts<br/>(consumer heartbeat counters,<br/>diagnostics only)"]
        FileIO["File I/O<br/>Markdown, txt, pmd"]
    end

    subgraph "Channel Shim (subprocess)"
        Bridge["event-bridge.ts<br/>(SSE → notifications)"]
        Reply["tandem_reply tool"]
    end

    subgraph "Claude Code"
        Tools["MCP Tool Calls"]
        Channel["Channel Notifications"]
    end

    Tiptap <-->|"@hocuspocus/provider"| HP
    HP <--> YDoc
    MCP -->|tandem_open| FO
    API -->|/api/open, /api/upload, /api/close| FO
    FO <--> YDoc
    FO <--> FileIO
    Tools <-->|HTTP| MCP
    DocTabs -->|fetch| API
    AnnExt -.->|observes| YDoc
    AwExt -.->|observes| YDoc
    SidePanel -.->|observes| YDoc
    StatusBar -.->|observes| YDoc
    YDoc -.->|change events| EventQueue
    EventQueue -->|SSE| ChannelAPI
    ChannelAPI -->|SSE stream| Bridge
    Bridge -->|notifications/claude/channel| Channel
    Reply -->|POST /api/channel-reply| ChannelAPI
    Bridge -.->|POST /api/channel-awareness| ChannelAPI
    ChannelAPI -.->|record heartbeat, no Y.Doc write| PushLiveness
    Notify -->|SSE /api/notify-stream| Toasts
```

**Note:** Y.Map key strings (`'annotations'`, `'awareness'`, `'userAwareness'`, `'chat'`, `'documentMeta'`) are defined as named constants in `src/shared/constants.ts` (e.g., `Y_MAP_ANNOTATIONS`). All source code uses these constants — never raw strings.

## Data Flows

### Claude Edits the Document

```
Claude calls tandem_edit(from, to, "new text")
    → MCP server receives tool call
    → resolveToElement() maps flat text offset to Y.XmlElement + local offset
    → Y.Doc.transact() mutates the XmlFragment
    → Yjs generates update
    → Hocuspocus broadcasts update via WebSocket
    → Browser's @hocuspocus/provider receives update
    → Tiptap's Collaboration extension applies the change
    → User sees the edit appear live
```

### User Highlights Text for Claude

```
User selects text and clicks "Highlight" in toolbar
    → Tiptap creates annotation in Y.Map('annotations')
    → Yjs syncs Y.Map update to server via Hocuspocus
    → Claude calls tandem_getAnnotations({ author: "user" })
    → MCP server reads from Y.Map('annotations')
    → Claude sees the highlight with range, color, and note
```

### Claude's Presence

```
Claude calls tandem_status({ text: "Reviewing cost figures...", focusParagraph: 3 })
    → MCP server writes to Y.Map('awareness') key 'claude'
    → Yjs syncs to browser
    → AwarenessExtension observes change
    → Status bar shows "Claude -- Reviewing cost figures..."
    → Paragraph 3 gets soft blue tint with animated gutter bar
```

### User Activity Detection

```
User types in the editor
    → AwarenessExtension Plugin 2 fires on doc change
    → Writes { isTyping: true, cursor: pos } to Y.Map('userAwareness')
      (debounced: 200ms batch for the write, 3s to clear isTyping)
    → Yjs syncs to server
    → Claude calls tandem_getActivity()
    → Returns { active: true, isTyping: true, cursor: 142 }
```

### Claude Opens Multiple Documents

```
Claude calls tandem_open("report.md")
    → docIdFromPath("report.md") → "report-a1b2c3"
    → Y.Doc created for Hocuspocus room "report-a1b2c3"
    → registry.openDocument(...) tracks it, makes it active, and publishes
      the doc list to Y.Map('documentMeta') in ONE broadcast (ADR-033)
    → Browser receives list, creates tab + provider for room "report-a1b2c3"

Claude calls tandem_open("invoice.txt")
    → docIdFromPath("invoice.txt") → "invoice-d4e5f6"
    → New Y.Doc for room "invoice-d4e5f6"
    → activeDocId switches to "invoice-d4e5f6"
    → Browser receives updated list, adds second tab
    → DocumentTabs renders both tabs, second tab active

Claude calls tandem_comment({ from: 10, to: 20, text: "Review this section", documentId: "report-a1b2c3" })
    → Targets report.md even though invoice.txt is the active document
```

### Browser Opens a File (HTTP API)

```
User clicks "+" in DocumentTabs or drops a file on the editor
    → FileOpenDialog sends POST /api/open { filePath } or POST /api/upload { fileName, content }
    → Express route calls openFromDisk() or openFromUpload() — the ADR-034 named
      entry points in documents/open.ts, which IS the pipeline (Unit 7a)
    → Same logic as tandem_open: format detection, session restore, adapter load
    → registry.openDocumentWhenReady(...) tracks + activates, wires the doc
      meta / baseline / annotation store, THEN publishes to Y.Map
    → Browser's useYjsSync observes Y.Map change, creates new tab
    → For uploads: synthetic upload:// path, readOnly=true, no disk save
```

### Annotation Writes: Two Surfaces, One Guarded Seam

Annotations are not written through a single path, and the difference is a
privacy boundary rather than an accident of layering. ADR-027's guard exists to
restrict **Claude**, not the person who owns the document, so the owner's own
actions deliberately do not cross it.

```
1. Claude / MCP -- guarded
   tandem_comment, tandem_editAnnotation, accept, dismiss, remove, reply
       -> YDocStore (mcp/document-store.ts), doc + annotations map #private
       -> AnnotationLifecycle (annotations/lifecycle.ts)
       -> ADR-027 refusals, sanitization, tombstones
       -> withMcp(...) tagged write
   local-model/tools.ts calls createAnnotationLifecycle directly -- bypasses the
   store, NOT the lifecycle. Live from v0.32.0.

2. Browser -- deliberately outside the lifecycle
   POST /api/annotation-reply  -> addUserReply -> writeReply
   POST /api/remove-annotation -> removeAnnotationRecord
       (Archive; and the highlight toggle-off / eraser with highlightToggle: true,
       which re-checks the toggle's match on the server first, #2553)
       Same underlying mechanisms the lifecycle uses, reached directly, because
       a user replying in their own note thread must not hit Claude's guard.
```

**Do not "fix" surface 2 by routing it through `AnnotationLifecycle`.** That
reintroduces a note guard on a user's action in their own thread, which is the
bug the split exists to prevent. The reasoning, and the tests that pin it, live
in `annotations/lifecycle.ts`'s docblocks and ADR-035 — this section is the map,
not the argument, and is the one copy of it no test reads.

### E2E Test Architecture

```
Playwright (test runner)
    → Chromium browser: navigates to http://127.0.0.1:5173
    → McpTestClient (SDK Client + StreamableHTTPClientTransport)
        → Connects to http://127.0.0.1:3479/mcp
        → Calls tandem_open, tandem_comment, etc. to set up state
    → Browser assertions: locator queries for [data-testid], .ProseMirror content
    → Cleanup: tandem_close all docs, rm temp fixture dir
```

## Chat Data Flow

Chat is **session-scoped**, stored on the `__tandem_ctrl__` Y.Doc (not per-document). The `documentId` field on each message captures which document was active when the message was sent, providing context without fragmenting the conversation.

### Storage

`Y.Map('chat')` on the `__tandem_ctrl__` Y.Doc holds all chat messages keyed by message ID. Each message has `id`, `author` (user/claude), `text`, `timestamp`, and optionally `documentId` and `replyTo`.

**Streaming sidecar (#1340):** while a Claude reply is being token-streamed, its full text-so-far lives in one `Y.Text` per message in `Y.Map('chatStream')` (`Y_MAP_CHAT_STREAM`), keyed by message id — `updateClaudeChatMessage` diff-splices O(delta) appends into it instead of re-`set`ting the whole message value per flush (which was O(n²) on the wire). While the sidecar entry exists it is authoritative over the row's `text` (the client composes in `useChatState.refresh`); `finalizeClaudeChatMessage` folds the text back into the plain chat row and deletes the entry. Durable snapshots never carry a live sidecar entry: `persistCtrlSnapshot` folds on the snapshot clone, and `restoreCtrlDoc` sweeps (fold-or-delete) anything a restored snapshot carried. Both folds drop an entry that is not a non-empty `Y.Text` with a live chat row rather than writing it over the row. Nothing structural forces the terminal `finalize` call, so `foldChatStream` — the one path that enumerates live entries regardless of producer activity — reconciles the `chat-stream-staleness.ts` ledger on every persist and restore and warns once (stderr) for an entry still live after 10 minutes.

### User → Claude

```
User types message in ChatPanel
    → ChatPanel writes message to Y.Map('chat') on __tandem_ctrl__ Y.Doc
    → Yjs syncs update via Hocuspocus WebSocket
    → Server receives update on __tandem_ctrl__ room
    → Claude calls tandem_checkInbox
    → New chat messages returned in chatMessages array
```

### Claude → User

```
Claude calls tandem_reply({ text: "...", replyTo: "msg_..." })
    → MCP server writes message to Y.Map('chat') on __tandem_ctrl__ Y.Doc
    → Yjs syncs update via Hocuspocus WebSocket
    → Browser's @hocuspocus/provider on __tandem_ctrl__ receives update
    → ChatPanel observes Y.Map change and renders the new message
```

### Session Persistence

Chat state persists across server restarts via the same `saveCtrlSession` / `restoreCtrlSession` lifecycle used for the control channel. The `__tandem_ctrl__` Y.Doc (including `Y.Map('chat')`) is saved to the session directory — `<app-data>/sessions`, where `<app-data>` is `TANDEM_APP_DATA_DIR` when set and otherwise `env-paths("tandem", { suffix: "" }).data` (`%LOCALAPPDATA%\tandem\Data` on Windows, `~/.local/share/tandem` on Linux, `~/Library/Application Support/tandem` on macOS; `SESSION_DIR`, `src/server/platform.ts:42`) — and restored on next startup.

### Session Auto-Restore on Startup

On server startup, `listSessionFilePaths()` scans the session directory and `restoreOpenDocuments()` reopens all previously-open files via `openFromRestore()` (ADR-034's named restore entry — it carries the persisted `readOnly` flag back through, which a bare open call drops). `restoreCtrlSession()` returns the previous active document ID so the correct tab is selected. If a session's source file no longer exists (ENOENT), the stale session is cleaned up. After restore, the version check opens `CHANGELOG.md` on upgrade, or the `sample/welcome.md` fallback opens if zero documents are open. Both run **before** Hocuspocus and MCP start to prevent CRDT merge races with stale browser tabs.

### OS File-Association Open

When the Tauri desktop app is launched via the OS file-association handler (double-clicking a `.md` / `.markdown` / `.txt` / `.html` file in Finder, Explorer, or a Linux file manager), the file path reaches the editor via three platform-specific routes:

```
Cold start, Windows / Linux:
  OS double-click  ──▶  tandem.exe <path>  ──▶  open_candidate.rs:
                                                    extract_file_arg
                                              ──▶  spawn sidecar with
                                                    TANDEM_OPEN_FILE=<path>
                                              ──▶  Node startup-file.ts:
                                                    maybeOpenStartupFile()
                                              ──▶  openFromDisk()  [BEFORE bind]
                                              ──▶  HTTP / Hocuspocus bind
                                              ──▶  browser opens, sees the doc

Cold start, macOS:
  OS double-click  ──▶  Tandem.app launched  ──▶  setup() spawns sidecar
                                              ──▶  Apple Event kAEOpenDocuments
                                                    fires as RunEvent::Opened
                                              ──▶  lib.rs:handle_opened_urls
                                                    → classify_opened_url
                                                    (scheme/host/convert/
                                                     ADS/UNC/ext/is_file)
                                              ──▶  queues path in PendingOpens
                                              ──▶  wait_for_health() returns Ok
                                              ──▶  drain_pending_opens()
                                                    POSTs /api/open
                                              ──▶  SIDECAR_HEALTHY ← true

Warm start, Windows / Linux:
  OS double-click  ──▶  tandem.exe <path>  ──▶  tauri-plugin-single-instance
                                                    fires callback in the
                                                    running app
                                              ──▶  extract_file_arg(&args)
                                              ──▶  show_main_window() + spawn
                                                    POST /api/open

Warm start, macOS:
  OS double-click  ──▶  LaunchServices reactivates app
                                              ──▶  RunEvent::Opened
                                              ──▶  lib.rs:handle_opened_urls
                                                    → classify_opened_url
                                                    (scheme/host/convert/
                                                     ADS/UNC/ext/is_file)
                                              ──▶  SIDECAR_HEALTHY=true path:
                                                    POST /api/open directly
```

File associations are declared in `src-tauri/tauri.conf.json#bundle.fileAssociations`. Tauri's bundler writes the Windows NSIS registry keys (`HKCR\.<ext>\OpenWithProgids` + ProgID class), the macOS `Info.plist` `CFBundleDocumentTypes`, and the Linux `.desktop` `MimeType=` entries. Registering an extension makes Tandem *eligible* — the OS user opts in to "always open with Tandem" via Settings or "Open With → Always".

Known limitation: macOS cold-start may briefly show `welcome.md` before the requested file becomes active, because Apple Events arrive after `setup()` schedules the sidecar spawn. This window is typically 100–300 ms.

Both OS entry points share one path validator, `validate_open_candidate` (extension against `SUPPORTED_FILE_ASSOC_EXTS` + `is_file()`), so the extension and regular-file checks cannot diverge per platform (#1344). Since #1415 it and the rest of that cluster live in `src-tauri/src/open_candidate.rs` rather than `lib.rs`, and return a **`ScreenedOpenPath`** newtype whose tuple field is private to that module — so `PendingOpens`, `promote_healthy_and_drain`, `try_queue_or_post`, `post_drained_paths` and `cold_start_file` carry a type only the screener can mint. The module boundary *is* the mechanism: `lib.rs` was ~6,900 lines in one module when that landed, so a newtype declared there would be constructible on every one of them. Until that fix those two checks existed only inline in `extract_file_arg`, so the macOS `RunEvent::Opened` surface performed neither: a double-clicked `.pdf`, a folder, or a stale path reached `/api/open`, was refused server-side, and produced nothing but a `log::warn!` while the user sat on `welcome.md`.

`validate_open_candidate` owns **every** path-shaped check — the Windows NTFS alternate-data-stream colon scan, UNC rejection, the extension allowlist, and `is_file()` — and the first two run *before* `is_file()` deliberately: `is_file()` on `\\host\share\…` performs the SMB handshake, so a gate placed after it would leak an NTLM hash from the shell process on a path the server was always going to refuse. The ADS scan lives in the validator rather than in `extract_file_arg` for the same reason the extension check does: `classify_opened_url` is unconditionally compiled, so a future Windows or Linux Opened / deep-link handler would otherwise inherit the extension and `is_file()` checks with no ADS scan.

Sharing the validator also made the extension list a **shared contract**, so it must match the server's `SUPPORTED_EXTENSIONS` exactly — pinned by `tests/build/file-association-alignment.test.ts`, which asserts set equality rather than a subset. The first version of the shared validator omitted `.htm`, which the server accepts, and that silently made a `.htm` refusable via "Open With" or a Dock drop while the same file dropped on the *window* still opened (`useTauriFileDrop.svelte.ts` validates against the server list). A per-surface difference in what counts as an openable file is not a policy anyone chose; it is what an inline check drifting from a constant looks like. Note this is separate from what the OS *advertises*: `tauri.conf.json#bundle.fileAssociations` stays deliberately narrower (no `.htm`), and that asymmetry is a product choice.

**Rejections have exactly one delivery surface: the `STARTUP_REJECTION` buffer.** Every entry point that refuses a candidate — or, since #1416, accepts one and then fails to open it **over `/api/open`** — calls `surface_startup_rejection`, which buffers the stable, path-free reason code and *then* emits a **payload-free** `startup-file-rejected` event. The failure half adds one code, `open-failed`, covering a non-2xx from `/api/open`, a transport failure, and an open that arrived after the app stopped trying to start the server; the give-up is a latch (`SIDECAR_GAVE_UP`, set under the `PendingOpens` mutex and cleared by any new start attempt), never a deletion of the pending-open queue, because the retry path exists to deliver that queue. **The `/api/open` qualifier is load-bearing, not hedging: it covers the warm-start, drain and Apple-Event routes only.** The argv cold start never posts — it hands the path to the sidecar as `TANDEM_OPEN_FILE`, and when `startup-file.ts#maybeOpenStartupFile` cannot open it, the server itself says so with a startup notice naming the file (#630), since no client is connected yet. If the server attempt that carried the file does not come up, `file_open.rs#ColdStartFile` moves the file into `PendingOpens`, so a later attempt, the retry dialog or a restart opens it like any other waiting file. The client (`utils/startup-rejection.ts`, wired from `App.svelte`) treats that event purely as a nudge — "something is buffered, don't wait for the next init" — and both it and the init-time drain read through `get_startup_rejection`, which **takes**. So a nudge nobody hears costs one dropped event, not a lost toast, and a doubled nudge cannot double-toast.

The client's two paths are **ordered**, not raced: the init drain is chained onto the listener's resolution. Their completion order is otherwise unguaranteed, and the drain runs once per WebView load rather than on an interval — so a rejection landing after the drain resolved but before the listener was wired would be buffered with nobody left to read it. A macOS batch is likewise collapsed to a single code by `RejectionBatch` before it reaches the buffer, because per-URL surfacing raced the client's async drain: the same five-file drop could produce one toast or two, naming different reasons.

An earlier design gated the buffer on a `REJECTION_POLLED` flag, on the theory that a completed drain proves the listener is wired. It does not, and the decisive case needs no race: **the flag is process-global and the listener is not**, so a WebView reload left the flag set and the listener gone, and every rejection after the first reload took the emit-only path and was dropped permanently. (The two client chains are also independent, so a completed drain never implied a wired listener either — but that window is sub-millisecond and is not what the argument rests on.) Buffer-then-nudge needs no readiness signal at all, which is why it replaced the flag. The design itself lives only in PR #1414's history, not in issue #1344.

### Start-at-login (#1236, ADR-046)

Opt-in, off by default, desktop app only. When enabled, `tauri-plugin-autostart` writes an OS registration whose command line carries `--tandem-autostart`. That flag is the only thing distinguishing a login launch from a user-initiated one, and it changes two behaviors:

```
Login launch:
  OS login  ──▶  Tandem --tandem-autostart
                     ──▶  setup(): resolve_autostart_launch() = true
                     ──▶  LAUNCHER_DEFERRED ← true      [before anything can show]
                     ──▶  window stays hidden           [visible:false + no show call]
                     ──▶  spawn sidecar with TANDEM_DEFER_LAUNCHER=1
                     ──▶  Node: resolveInitialLauncherReason()
                            = "deferred-autostart"  ──▶  supervisor NOT started
                     ──▶  tray built; should_start_hidden(true, tray_available)
                            decides the final visibility

  user clicks tray  ──▶  show_main_window()
                     ──▶  note_user_presence(): LAUNCHER_DEFERRED.swap(false)
                     ──▶  GET /api/launcher/nonce  ──▶  POST /api/launcher/start
                     ──▶  startLauncherSupervisor()  ──▶  Claude Code spawns

Normal launch:
  user opens app  ──▶  setup(): show_main_window() as the FIRST statement
                     ──▶  LAUNCHER_DEFERRED stays false
                     ──▶  sidecar spawns without TANDEM_DEFER_LAUNCHER
                     ──▶  Node: resolveInitialLauncherReason()
                            = "server-starting"  [HTTP mode, #1823]
                     ──▶  supervisor starts inline, as before
                            (status reads the supervisor; a failed
                             creation reads "spawn-failed")
```

`resolveInitialLauncherReason(env, transport)` answers `stdio-mode` only for a stdio (or unknown) transport, which never starts a launcher. In HTTP mode the boot window reads `server-starting`, which the UI treats as transient (`booting`, no connect chip) and `POST /api/launcher/start` does not promote (ADR-046 §7's amendment).

Three details are load-bearing:

- **The normal-launch show is the first statement in `setup()`**, ahead of the log plugin, `build_http_client().expect(...)`, the sidecar spawn, and tray construction — so no fallible startup work can strand a user behind an invisible window. The autostart branch is the only one that waits, because it needs `tray_available`.
- **`LAUNCHER_DEFERRED` is re-read on every sidecar spawn attempt**, unlike `TANDEM_OPEN_FILE`, which only the first attempt gets. `restart_sidecar` re-enters `start_sidecar` from scratch, so a value captured at boot would re-defer forever after any crash-restart.
- **`StateFlags::VISIBLE` is masked out of `tauri-plugin-window-state`.** Its `restore_state` calls `show()` *and* `set_focus()` when the cached state says visible, which would override the hidden-boot decision and steal focus at login.

## Channel Push (Real-Time Events)

> A Codex the user opened is woken by a separate path of its own, `src/server/codex-wake/`, not by any of these four.
>
> **One of four push paths, and no longer the default one.** The others are the supervisor's stdin wake for auto-launched sessions (#1266, below), the plugin wake, and the self-armed `ws` watch ([ADR-049](decisions.md#adr-049-the-self-armed-wake--ws-transport-no-arbitration-payload-free-frames)). Since Track E the channel shim is registered only on explicit request. Nothing in this section is a claim about what a default install runs — it describes the transport, not the population using it.

> **OpenCode has its own.** `opencode-plugin/tandem-wake.js`, installed by `src/server/integrations/opencode-plugin-file.ts`, runs inside an OpenCode the user opened, listens on `/api/wake` once a session has used a Tandem tool, and starts a turn there with one fixed sentence (#2764, ADR-060).

The channel **supplements** polling for user actions: the shim pushes events to Claude Code as they happen, so Claude learns about a comment sooner than its next poll. It does not replace `tandem_checkInbox`, and nothing in the server treats a push as delivered.

That distinction is load-bearing. The server can observe that it handed an event to a subscribed consumer; it cannot observe that any model received it — an attached channel shim whose host never negotiated the channel accepts the frame and discards it, indistinguishably from a live one. So `checkInbox` never suppresses an item on the strength of a push (it stamps an advisory `alreadyPushed` hint instead), and `skills/tandem/SKILL.md` instructs the model to poll at a steady cadence regardless of channel state. Treating push as authoritative is what silently dropped user comments for every install without a working channel — do not re-derive it.

### Auto-launched sessions do not use the channel (#1266)

The channel is the push transport for **manually started** Claude Code sessions. Sessions started by the auto-launcher get their turns from the supervisor instead, because the channel does not deliver under the flags the launcher uses.

Measured 2026-08-04 against a real `claude` binary (`docs/spikes/channel-push-stream-json.md`): under `-p --input-format stream-json` a channel notification reaches the shim but never becomes a turn. The shim loads and subscribes (`/health` `push.subscribers` rises while the child runs) and the frame is visible on a raw `/api/events` read, so Tandem → shim works; the shim → Claude hop does not. An aliveness control — a second turn written by hand onto the same idle session, answered normally — rules out a dead process. This corrects a claim in [ADR-028](decisions.md#adr-028-plugin-monitor-url-and-auth-resolution--userconfig-over-hardcoded-default)'s 2026-07-19 update that auto-launched sessions "already receive channel push", which had been inferred rather than measured.

The launcher supervisor (`src/server/launcher/supervisor.ts` and the files under `src/server/launcher/supervisor/`) therefore subscribes to `src/server/events/queue.ts` in-process (`supervisor/events.ts`) and writes a user turn onto the child's stdin (`sendTurn` in `supervisor/turns.ts`, the only writer). Four properties are load-bearing:

- **It registers as an `"external"` subscriber.** The launched Claude is a consumer outside this process, so the WS-A2 Solo gate (`shouldForwardExternally`) must hold for it exactly as for the SSE consumers. `"internal"` would bypass that gate and push Solo-held annotations at a model. Pinned by `tests/server/event-queue.test.ts`.
- **The wake turn carries no event payload** — only "call `tandem_checkInbox`". A turn written on stdin reaches the model in the user's slot, so this path must not become a second content channel racing the pull path; `mode.ts#hideFromAI` stays authoritative over what the AI actually sees. Every supervisor turn carries a top-level `isSynthetic: true` (#2627, `buildUserTurn`), which Claude Code (measured on 2.1.352) shows to the model as `[MESSAGE FROM NON-USER SOURCE - NOT USER INPUT]`; it is a label the CLI may honour, not a content gate.
- **Only `annotation:*` and `chat:message` wake.** A channel notification is cheap to ignore, but a turn compels a response, so `document:*` lifecycle is excluded — otherwise tab switching would conscript the session.
- **Wakes coalesce while a turn is in flight**, keyed on the CLI's `result` envelope, with a 10-minute latch-breaker so a missed `result` cannot wedge wakes permanently.

The bootstrap turn is likewise written **on spawn**, not on the CLI's `init` line: under these flags the CLI emits nothing until it has received a turn, so waiting for `init` deadlocks both sides.

### Start mode and lifetime (#2195)

Whether Tandem runs its Claude is a setting of its own, separate from the claude-code connection record: `<app-data>/launcher-settings.json`, `{version, startMode: "auto" | "on-click" | "off", lifetime: "always" | "idle", idleMinutes}` (`src/server/launcher/settings.ts`). It is read per spawn plan, like `integrations.json`, never per status poll. No file means the defaults (auto, always, 30), which is the behaviour before the setting existed; any other unreadable file reads as `on-click`, never `auto`, so a held or corrupt file cannot start an agent against an explicit Off. A file from a newer Tandem is read field by field and never written over.

- **`off` holds every non-user start** — boot, a crash restart, a licence resume — and `on-click` holds boot only. User starts (Start, relaunch, start-fresh) all go through `respawn`; from `off` they save the mode as `on-click`.
- **Switching to `off` stops Claude whatever state the supervisor is in.** `stopByChoice` runs `stopInternal` even with no child, which bumps the stop epoch and clears the restart timer, so a scheduled or in-flight crash restart is cancelled rather than bringing Claude back.
- **Idle stop** runs from the end of the last turn (its `result`), or from the spawn when no turn was written; never while a turn is in flight. It is re-checked under the op lock with a generation counter, and it is a stop by choice, so it never counts toward the crash breaker.
- **Standby** (`off`, `awaiting-start`, `idle`) is reported on `GET /api/launcher/status` (loopback-only), never beside a `lastError`, so a failed stop still shows as a failure; beside `restartPending` it means a Start from standby is in progress ("Starting Claude…"). The client renders it as a Start control at tier 2 of the pill for its first minute — the window in which the stopped child's own MCP entry still counts as live — and after that a live session shows as connected, because it is someone else's.
- **What is owed across a standby:** `off` owes nothing, like a user stop (#1866). `idle` and `awaiting-start` keep the gap watch armed, so a chat sent while Claude is stopped is delivered by a wake turn on the spawn that brings it back.
- **Writes are partial patches** (`POST /api/launcher/settings`), serialized in one queue, so a stale view cannot put back a field another window changed.
- **`skipSafetyCheck`** (#2387, #2678; off by default) adds `TANDEM_CHECK_SKIPPED_TOOLS` to the spawn's allow rules. Turning it on needs Tandem's own window (`OwnWindowPolicy.classify`). A change restarts a running Claude in its folder under the op lock; turning it off stops the child first. A failed save answers 409 and leaves the check on, whatever the file says.

### When Claude Code refuses (#2339, #2727, #2387, #2678)

`src/server/launcher/cli-verdicts.ts` reads the child's `result` envelopes and stderr; what it matches was measured in [spikes/launcher-cli-refusals.md](spikes/launcher-cli-refusals.md).

- **A refused start** (`startup_failure_reason`) keeps the saved conversation and owes its turn to the next spawn. The crash breaker still counts it; tripped, `lastError` is `start-refused`, with a closed `startRefusal` group on the loopback-only status. The raw reason goes to the log only.
- **An account switch** trips the breaker at once with `account-changed`. `POST /api/launcher/relaunch` with `allowAccountSwitch: true` carries on, for that spawn only, from Tandem's own window and only in that state (else 409). Claude Code's own text about it can name an account, so it is withheld from the log.
- **An unchecked action** (`auto_mode_unchecked`) is not a failed turn. The status carries `actionsUnchecked`: `no-check` holds until the next spawn, `no-verdict` until a turn without one.

### A message starts a stopped Claude (#2196)

While any standby is set, the supervisor holds a **standby watch** — the same `"internal"` + `wasForwardedExternally` subscription as the gap watch, so Solo-held user content (dropped before fan-out) and licence-refused events never reach it. An event that is `isStartWorthy` (`src/shared/events/wake-scope.ts`) starts Claude through `respawn`, exactly like the user's Start: the licence check first, `off` saved as `on-click`, the saved session resumed.

- **Start-worthy is narrower than wake-worthy:** a chat message, or a user's reply whose parent annotation Claude created (`AnnotationReplyPayload.parentAuthor === "claude"`), or — with multi-session ownership on, as it is in a release since the flip (#2360 PR B, Bryan's Q6) — a user's follow-up in their own comment thread once a final Claude reply is there (`threadAnswered`), and then only when the waiting decision says it is work for Tandem's Claude (not on a document another session holds). New comments, replies on other threads and accept/dismiss wait for the next start.
- **Not while another AI is on** (Bryan, 2026-10-13). `otherAiAttached` — wired in `index.ts` to `isOtherMcpClientLive` — asks whether a live MCP entry exists from any Claude session but the supervisor's own children (every one it spawned, since a start-fresh changes the id), whose leftover entries stay live-looking for up to `LIVE_RECENT_MS`. An entry with no Claude session id counts as someone else. Checked in the watch callback and again under the op lock. **Claude Desktop does not count** (Bryan, 2026-10-14; #2199): an entry whose initialize reported `clientInfo.name === "claude-ai"` (`CLAUDE_DESKTOP_CLIENT_NAME`, captured by `readClientName` into the registry entry and printed on the "MCP session established" log line) is skipped, because Tandem cannot push to it and it answers the chat only when the user asks it something in Desktop. Any other or missing name still counts. The two then share one inbox when they poll without a cursor — chat `read` stamps and the surfaced-id set are process-wide — so whichever polls first takes a message; that race is the accepted cost. Since #2064 a caller passing `tandem_checkInbox`'s `cursor` keeps its own position instead, so both are handed the message unless one has already answered it with `tandem_reply` `replyTo`.
- **The owed wake is set synchronously in the callback**, before the start queues on the lock, so a message that arrives while the user's own Start holds the lock rides on that spawn. In `off`, this is the only thing that sets `wakeOwedAcrossSpawns` (#1866) — the message is owed because it is starting Claude to answer it. It is set again under the lock, just before the spawn, because a Turn off that took the lock in between cleared it. A declined message (another AI on) is owed nothing.
- **A burst makes one spawn:** one start is queued at a time (`messageStartQueued`); later messages only record their owed wake. The queued start counts toward `restartPending`, so the status reads "Starting" from the moment the message lands. With multi-session ownership on (dark, ADR-054), the supervisor's start-or-wake pass is a separate pass: a message never coalesces into one, so it is decided by its own start at the lock position it would have without it, and the status reads "Starting" until that start ends.
- **Failures stay visible:** a licence refusal records `unlicensed`; no integration reads as not-configured; a throw from the settings or plan read records `spawn-failed`, because nothing else would.
- **Shutdown:** the public `stop()` raises `shuttingDown` synchronously, before the lock, so a message start queued ahead of it or behind it starts nothing; `start()` lowers it.
- **Not beside a tripped breaker:** a message never starts a Claude whose crash breaker has tripped (a crash loop, a sign-in stop or any other trip, then Off). A chat is not a decision to retry a Claude that kept crashing; Start, which resets the breaker, is. The status then omits `startsOnMessage`, so the chat panel promises nothing. (Starting it without resetting the breaker, as #2196 first did, left the breaker tripped under a running child: its next crash got no restart and no diagnosis.)
- **`startsOnMessage`** rides beside `standby` on `GET /api/launcher/status` (loopback-only) when a message would start Claude: in standby, no lastError, not shutting down, no tripped breaker, no other AI attached, and the licence admitting the AI — stricter than the watch, which does not read `lastError` and gets the licence from the push's refusal, so the promise errs toward silence. The chat panel's "Claude is resuming…" row (`src/client/panels/chat-resume.ts`) is promised only then, and stops promising 20 s after a send that no start followed.

### After setup, and the one-time greeting (#2197)

- **`startAfterSetup`** replaces `refreshConfigured` as the wizard Apply's hook (`onClaudeCodeApplied`, wired in `mcp/server.ts`). Under the op lock it refreshes `configured` and decides: no plan → `not-configured`; shutdown or the user's Off → `held`; running or a restart under way → `running` (an Apply never relaunches a working Claude); start mode not automatic, or any standby → `held` (on-click holds boot, and a first Apply is boot for a Claude that has never run); a tripped breaker or `stop-failed` → `held` (a diagnosis for the user, which an Apply does not clear the way their Start does); the licence refuses → `refused`, recorded like the boot path's refusal so `resumeAfterLicence` starts it once activated; another AI attached → `other-ai` (Claude Desktop excepted, #2199); no startable Claude Code program → `cli-unusable` (#2199). Otherwise `starting`, resolved to the route before the spawn, which then runs `respawn` inside the same locked body. The route waits at most `TANDEM_CLAUDE_DECISION_MS` (2 s) and answers `unknown` past that; the decision rides the apply response as `tandemClaude`, the done screen's first view, which readiness then refines.
- **The greeting** is the one supervisor turn that asks for unasked work (`SUPERVISOR_GREETING_PROMPT`, still carrying `SUPERVISOR_NO_UNASKED_WORK_CLAUSE`). `first-run-greeting.json` (`launcher/greeting.ts`) holds `owed`/`done`: armed at HTTP boot on a first install (`checkVersionChange` → `first-install`) and, for everyone, on the first run of a v1.0 release (a prerelease does not count). The supervisor reads it synchronously at every spawn; the greeting replaces the bootstrap on a fresh spawn and the wake or sign-in re-check on a resumed one. **Never in Solo** (Bryan, 2026-10-14): while `readModeState()` is not `tandem` — Solo, or indeterminate, failing closed as the Solo hold does — the spawn sends its ordinary first turn and the greeting stays owed for the first spawn in Tandem mode.
- **Done means it reached the chat**: `onTandemReply` (`chat/writes.ts`, wired in `index.ts`) tells the supervisor a `tandem_reply` landed while the greeting was pending, with the caller's `X-Claude-Session-Id`. A reply from a session the supervisor did not spawn is not the greeting (ids compare case-folded, as the MCP registry compares them); one with no id counts, because the header is optional. The channel shim's `tandem_reply` (`/api/channel-reply`, with the shim's forwarded session id) notifies too: the shim ships in the plugin, so Tandem's own Claude may hold it. The local-model collaborator, which also appends Claude chat, never notifies: it is not Tandem's Claude. **"Once" does not hang on seeing the reply**: the greeting turn's first `result` spends it (`done` on disk, never again in this process) whether or not a chat reply was seen, because a hello posted in a comment thread or a reply whose session id cannot be matched would otherwise be re-sent on every later spawn. Only an errored turn (an `is_error` result or an `error_*` subtype) — the sign-in refusal among them — leaves it owed for the start after the fix. A child that **crashes** before the turn ends ends greeting for the process (the turn may be what crashed it, the same reasoning as the crash carry), and the next launch tries again; a stop the supervisor asked for — the note's own Restart — may try again at once. An in-process latch stops a failed marker write from greeting twice within one process; the next launch, finding the marker still `owed`, greets again — bounded by a write failing in the directory the arm just wrote to.
- **The hello is announced as "Tandem's Claude is ready", not "Claude replied" (#2227; Bryan, 2026-10-28).** It answers nothing the user sent, so its OS notification takes the fixed title `GREETING_NOTIFICATION_TITLE` (chime, flash and count unchanged; never naming a document). The client keys on the chat row's `greeting: true` and never on the text. Only the server sets it: the supervisor registers a classifier with `mcp/greeting-reply.ts` (`setGreetingReplyClassifier`, wired in `index.ts`), and `tandem_reply` / `/api/channel-reply` ask it synchronously right before they append — in the same stretch as the notify that ends `pending`, so at most the first reply is tagged. It answers true only while this process's greeting turn is `pending`, for a reply with the child's session id or none (the same rule as "done", because a direct-HTTP entry sends none; since #2358 PR 2b Tandem writes Claude Code's entry as the stdio bridge, which sends the id, so a migrated child's replies are classified exactly), with no `replyTo` and no `inProgress`, when no user chat was unread as the turn was written and no user message has arrived since (`snapshotUserChat`, compared by id). A real answer therefore still reads "Claude replied". In a mixed batch the hello is left out of the count, name and preview. The tag rides the existing `withMcp` append; it adds no write, no `appendClaudeChatMessage` caller and no subscriber.
- **`greetingLate`** (loopback-only, both status arms, so a sign-in stop still shows it) is set when the greeting turn ended unanswered or has been pending past `GREETING_REPLY_WINDOW_MS`, and never while a standby is set (Off or idle is the user's choice, not something to fix). A later reply from the child still clears it. The chat panel's note keys on it alone, never on the chat map.

### Claude Code for a Claude Desktop setup (#2199)

Bryan, 2026-10-12: "maybe we should add an option to have tandem install claude code?" — settled as an opt-in offer, never pre-selected.

- **The launcher spawns an absolute path or nothing** (`resolveClaudeLaunch`, `src/shared/integrations/detect-claude-cli.ts`). `TANDEM_CLAUDE_CMD` (else `claude`) as an absolute path, or looked up on PATH (absolute entries only; Windows `<name>.exe` only, the whole PATH walked), then — for the default name only — the native `~/.local/bin/claude[.exe]`, which the installer never puts on the PATH this process started with. On Windows a bare name would have searched the reaper's cwd (the user's working directory) ahead of PATH, so none reaches the reaper. Read per start, so an install made mid-session is found. `null` → `respawn` (before the stop, when a Claude is alive), `startInternal` and `startAfterSetup` (`cli-unusable`) record `lastError: "cli-unusable"` and spawn nothing, with no breaker, so the next Apply still starts it. Start fresh resolves before it drops the saved session. A `cli-unusable` with no breaker behind it lapses on the next status read that resolves a command (so the standby's Start shows again), and an Apply that found nothing keeps the walkthrough's hold for the Apply after the install. `isBareNameLaunchable`, the default `probeCliUsable`, doctor and the installer's idempotency guard all read the same resolver.
- **Claude's stdio is the reaper's own (#1869).** The supervisor spawns the reaper with three pipes and Claude reads and writes them unchanged: fork + execvp on Linux and macOS, std-handle duplication on Windows (no handle inheritance; see the stdio contract comment in `reaper/src/windows.rs`). The reaper writes nothing to stdout and only `tandem-reaper:` diagnostics to stderr. `reaper/tests/stdio_contract.rs` tests the std-handle delivery on every `reaper-build` leg, against the debug build of the same source (the release profile is not run); that no other handle reaches Claude on Windows is not tested and rests on `bInheritHandles = FALSE` by construction.
- **The wizard's offer** shows beside a detected Claude Desktop with no Claude Code card and the CLI `NOT_INSTALLED`: a secondary Install. Success re-reads detection with `refreshDetected({ pickNewOfKind: "claude-code" })` — the user's picks are kept, and only the newly detected Claude Code card is ticked, the click being the opt-in (Bryan, 2026-10-14). Both official installer scripts create `~/.claude/` (read from the scripts 2026-10-14; unverified on hardware), which is what detection keys on; if no card appears, the offer shows the run-it-once step and Check again re-reads without starting over. The same block offers Install when a Claude Code card is detected but no program is (`missing`), and shows the run-it-once step when Claude Code is installed but has no card yet. The done screen's `tandemClaudeDoneCopy` puts a `sign-in` remedy ahead of every Apply answer, with a Check sign-in through `AI_CTA["sign-in"]`.
- **The chat panel's offer** (`chat-claude-code-offer.ts`) keys on readiness `launcherNotConfigured`, read off the raw launcher status because a connected Desktop makes `state` read "ready" first, and hides while push is attached, in Solo, or with the AI refused. It shows on an empty chat or a message waiting past `DELIVERY_STALL_MS`; Not now holds until the next `launchId`.

### The v1.0 setup walkthrough (#2198)

Bryan, 2026-10-12: "on first launch after updating to v1.0, all users should have to walk through the setup/connection wizard, even if it is not their first launch". "Have to" is a one-click confirm.

- **The marker** is `v1-walkthrough.json` (`integrations/walkthrough.ts`). No record is pending — nothing is written at boot, and it is not keyed on `checkVersionChange`, which stamps the new version on the same run and so could not bring the wizard back next launch. Keep (`POST /api/integrations/walkthrough-confirm`) or a successful Apply (every result landed) writes it, once. An unreadable record reads as not pending. `isV1Release` (`version-check.ts`) is the one "v1.0" the greeting re-arm shares; a prerelease does not count, and `TANDEM_FORCE_V1_WALKTHROUGH=1` forces it on for a release-candidate smoke run (never off — `TANDEM_DISABLE_FIRST_RUN_WIZARD` wins). A record confirmed on a forced rc still owes the real 1.0.0.
- **The wizard opens** when `GET /api/integrations/first-run-needed` answers `walkthrough: true` (`needed` is then true too). The client's `resolveWizardAutoOpen` (`utils/wizard-auto-open.ts`) ignores the per-version localStorage dismissal for it — closing the walkthrough brings it back next launch — and honours a "closed this launch" flag for both the walkthrough and the first-run rule, keyed on the server's per-process `launchId` (random, deliberately not the Hocuspocus generation id, which is an auth token) and kept in localStorage — so "next launch" means a server start in the browser distribution too, and every tab agrees.
- **The "Review setup" nudge (#1610).** The same response carries `staleEntryClients`: the clients whose `tandem` or `tandem-channel` entry `existing-config.ts` read as valid and `stale` (`shared/integrations/entry-currency.ts`, evaluated on the raw entry, enum-only on the wire, rebuilt from literals for a LAN caller). A Claude Code `npx` entry is never counted (Tandem never wrote one), nor a channel entry unless the install's `tandem` entry is present and valid, nor a client whose saved record is `apply: "skip"` (each record claimed by one install, exactly as the wizard claims it: `shared/integrations/record-match.ts#claimRecords`); the rule is `shared/integrations/stale-entry.ts#isReapplyStale`, which the wizard card shares (its stale line shows only on a ticked card). It is empty with `staleEntryCheckPending: true` until this process's boot sweep has settled (`integrations/stale-entry-nudge.ts#runBootSweep`, which `index.ts` awaits), and `GET /api/integrations/existing` leaves the currency fields out until then too. Both routes read that state once, before reading any config, so a sweep that settles mid-read cannot let the old read through; while it is not ready, a user with something saved costs no client-config parse. `staleEntryCheckPending` is reported whenever the wizard is not `needed`, so a user with nothing saved but an older Tandem's entry on disk is re-checked too; each of those re-checks parses the client configs again (whether the wizard is `needed` depends on them). The cost is per tab, per server: up to nine re-checks, plus the full fetches the app already makes (mount, connect, each wizard open). The check turns `off` if it is still pending five minutes after the module loads (`PENDING_LIMIT_MS`). A read-only process (another instance holds the store lock) runs no sweep and names nothing. While it is pending `useFirstRunNeeded` re-asks for the list alone (not a full refetch, so the launch id, version and nonce are untouched; a re-check that meets another server, by launch id or version, stops; that server's list is read at the next full fetch: a page load, a wizard open or the next launch; the connect re-check (`useConnectRechecks`) stops after one successful answer per page, so it does not cover a mid-session restart), backing off to every 40 s for about 4.5 minutes per server. The list and its pending flag are applied by request start across both paths, so an older answer never overwrites a newer one. The client's rule (`utils/stale-entry-nudge.ts#planStaleEntryNudge`) is deliberately small: one info toast per server version, pushed only on a settled, non-empty list, for an unmarked version (localStorage `tandem:stale-entry-nudged`), while neither the walkthrough nor the first-run model window holds the screen, and only in a page where the wizard has not been opened at all. A version counts as marked if either the stored mark or the page's in-memory mark is it, and a storage-blocked browser falls back to the in-memory mark. Only the push marks the version. Opening the wizard marks and refetches nothing; it only means no toast in this page, and the next launch reads fresh data (empty after an Apply, still named and unmarked if closed without one). The toast's **Review setup** opens the wizard, and the toast is dismissed in this tab when the wizard opens; its tray row keeps the action (`activityActions.ts`) until the info TTL. An unticked card with a valid entry reads "Already connected — left as it is", since Apply rewrites only ticked cards.
- **Keep this setup** writes the marker and nothing else, then asks the supervisor what an Apply would (`startAfterSetup`). With nothing set up it reads "Continue without connecting"; Connect stays primary whenever something connectable was found. Keep is also offered on the done screen when an Apply errored, and on the error screen, so a target that keeps failing cannot trap the user.
- **The boot holds Tandem's Claude while the walkthrough is pending** (Bryan, 2026-10-14). The supervisor reads `walkthroughPending` at `start()`: an automatic start mode boots into the `awaiting-start` standby instead (a chat still starts it, #2196), and `walkthroughHold` marks that standby as the walkthrough's. The first `startAfterSetup` — Keep or Apply — releases it when the mode is automatic by then, including a mode the user just chose in the walkthrough's embedded start choice (`SettingsTandemClaudeSection startModeOnly`); on-click or Off keeps holding. The release happens once.
- **The pre-fill and save merge** (`hooks/integration-wizard-merge.ts`). Before #2198 an Apply rebuilt `integrations.json` from the picked cards alone and dropped `workingDirectory`, `tokenSecretRef`, `nodeBinary`, every other-mcp or undetected record and `defaultIntegrationId`. Now the wizard reads the saved file with detection (a failed read stops it rather than saving without it), builds matched cards from their records, keeps every record it does not own (one unchecked this session as `apply: "skip"`), re-reads the file at save time so a cwd changed meanwhile survives, keeps the original order (the launcher takes the first launchable claude-code record), and applies only the picked ids. A `tokenSecretRef` the saved file holds is never deleted by the wizard's own clean-ups (close, uncheck, a failed persist); one a newly entered token replaced is deleted only after the new file is persisted.

### Activation

The channel shim is registered **only on explicit request** — `tandem setup --apply --with-channel-shim`. There is deliberately **no wizard checkbox** — the CLI flag is the only opt-in, and three places claimed otherwise until 2026-08-09; the wizard's apply route calls `shouldRegisterChannelShim` with no override and so can only ever write the HTTP entry. It does not *remove* an existing shim either, because its `remove` list comes from the user's confirmed diff. It was default-on for the Claude Code target from #985 until Track E (see [Why `tandem-channel` Is Opt-In](#why-tandem-channel-is-opt-in) for why that default was doing harm). On the desktop bundle the wizard's apply path uses the channel-shim path injected into the sidecar via `TANDEM_CHANNEL_DIST` on spawn (resolved from the resource dir by `src-tauri/src/sidecar.rs`), since the server's own package-root derivation resolves outside the bundle.

**Registration is not activation.** Registering the shim gets the subprocess spawned; whether Claude Code then *honors* the channel is decided separately, inside Claude Code, and is never reported back. Activation requires a **hand-started interactive session** launched with the dev-channels flag:

```bash
claude --dangerously-load-development-channels server:tandem-channel
```

**Auto-launched sessions do not use this path at all** and never did — the launcher spawns with `-p`, where the flag is not parsed, and #1266 measured that no turn results even when the shim receives the frame. They are woken by the supervisor writing a turn onto the child's stdin (see [Auto-launched sessions do not use the channel](#auto-launched-sessions-do-not-use-the-channel-1266) above). The launcher stopped emitting the flag in 2026-08; `src/shared/launcher/contract.ts` records why.

**Requirements:** Claude Code v2.1.80+, `claude.ai` login (not API key — channels require OAuth authentication). The dev-channels flag both activates and loads the channel — no separate `--channels` flag is needed, and passing one would not help: a `server:` entry is rejected at the gate regardless of any allowlist (see below). Without activation, Claude learns about user actions only when it polls `tandem_checkInbox` — later, but never lost.

**The activation gate**, read statically from Claude Code 2.1.223 on one account. Each step must pass:

| Step | Rejects when |
|---|---|
| Capability | the session declares no `claude/channel` capability |
| Protocol era | the negotiated protocol predates channels |
| Provider | the auth provider is not `firstParty` (API-key and third-party logins fail here) |
| Feature availability | the remotely-served feature flag is off for the account |
| Org policy | policy blocks channels |
| Session registration | the channel was never registered for the session |
| Entry kind | **`plugin:` entries** must match a marketplace, then appear on the allowlist. **`server:` entries are rejected unconditionally unless `dev`** — and `dev` is set only on the interactive onboarding path |

Two consequences follow, and both are load-bearing. `tandem-channel` is a `server:` entry, so **there is no allowlist listing it could ever obtain** — the allowlist is keyed on `plugin@marketplace`. And because the availability step is a remotely-served, per-account, disk-cached payload, this table describes one account at one moment, not a permanent fact.

### Event Flow

```
User accepts annotation in browser
    → Browser writes { ...ann, status: "accepted" } to Y.Map('annotations')
    → Hocuspocus syncs update to server Y.Doc (origin names the client's connection)
    → Y.Map observer in event queue fires (origin !== 'mcp', so not filtered)
    → pushEvent() adds TandemEvent to circular buffer + notifies SSE subscribers
    → SSE endpoint writes event frame to connected channel shim
    → Channel shim parses SSE, calls mcp.notification({ method: "notifications/claude/channel" })
    → Claude Code receives <channel source="tandem-channel" event_type="annotation_accepted">
    → Shim posts a heartbeat to /api/channel-awareness (diagnostics only —
      recorded for /health + `tandem doctor`, never shown as Claude's status)
```

### Origin Tagging (Echo Prevention)

All MCP-initiated Y.Map writes go through **`withMcp(doc, () => { ... })`** from `src/shared/origins.ts` — never a hand-written `doc.transact(…, 'mcp')`. The event queue observers check `txn.origin === MCP_ORIGIN` and skip events from [MCP-tagged](glossary.md#origin-tags) transactions, which prevents Claude from seeing its own tool calls echoed back as channel notifications. The wrapper is the contract, not a convenience: `withMcp` is one of six helpers (`withMcp`, `withFileSync`, `withInternal`, `withReload`, `withModeRelease`, `withBrowser`), each of which selects a different row in the skip-set matrix at the top of `origins.ts`, and only `browser` writes generate channel events — except CTRL_ROOM `documentMeta`'s tab-list keys, which derive `document:*` for every origin but `mcp` (#2069). A raw `.transact(` anywhere in `src/` is a Critical Rule 2 violation — see ADR-031.

### Event Types

Payload shapes are declared in `src/shared/events/types.ts` and built by the five payload
builders in `src/server/annotations/projection.ts` — those builders take a `ChannelEligible`
brand, so the only way to construct an annotation-bearing payload is through
`narrowForChannel`. The table below is the wire, and it is what the shim parses.

| Event Type | Trigger | Payload |
|---|---|---|
| `annotation:created` | The user posts a **comment** — or promotes a note to one via "Send to Claude". Not highlights and not notes: `observers/annotations.ts:113` returns early for any user-authored type other than `comment`, and `narrowForChannel` refuses notes outright (ADR-027) | `annotationId`, `annotationType`, `content`, `textSnippet`, `hasSuggestedText?` (present, and always `true`, only when the annotation carries `suggestedText`) |
| `annotation:accepted` | User accepts Claude's annotation | `annotationId`, `textSnippet` |
| `annotation:dismissed` | User dismisses Claude's annotation | `annotationId`, `textSnippet` |
| `chat:message` | User sends chat message | `messageId`, `text`, `replyTo`, `anchor`, `selection?` |
| `document:opened` | New document opened in browser | `fileName`, `format` |
| `document:closed` | Document closed | `fileName` |
| `document:switched` | User switches tabs | `fileName` |
| `annotation:reply` | Reply added to an annotation thread, by either author | `annotationId`, `replyId`, `replyText`, `replyAuthor`, `textSnippet` (the *parent's* snapshot), `parentAuthor` (#2196), and `threadAnswered: true` on a user reply in a thread holding a final Claude reply (ownership on only, #2360) |
| `annotation:edited` | User edits their own comment's body and `editedAt` advances | `annotationId`, `content`, `textSnippet`, `editedAt` |

Two fields carry more weight than they look. `replyAuthor` is what `isUserPrivacyHeld`
(`events/queue.ts:205-214`) reads to decide whether a reply is held in [Solo mode](glossary.md#solo-mode), and `editedAt`
is half the channel de-duplication key for edits (`getAnnotationEditedChannelKey`), so an edit
payload without it would collapse every edit of one annotation onto a single trackable id.
`parentAuthor` is what decides whether a user's reply starts a stopped Tandem's Claude (#2196):
only a reply on a thread Claude started does — and, with ownership on (#2360 PR B),
one carrying `threadAnswered`, a follow-up in a thread where Claude has already answered.

### Channel Shim Architecture

The shim is a separate Node.js process (`src/channel/index.ts`) spawned by Claude Code as a stdio subprocess. It uses the low-level MCP `Server` class (not `McpServer`) as required by the Channels API. It declares the `claude/channel` capability only; `claude/channel/permission` was withdrawn in #1885 (see Permission Relay below).

Components:
- **`index.ts`** — the standalone binary entry; it installs the crash handlers and calls `runChannel` from `run.ts`
- **`event-bridge.ts`** — a thin adapter over `src/shared/sse-consumer.ts`, which owns the SSE client and its reconnection policy (exponential 2/4/8/16s, capped at 30s). Awareness posts are debounced here; there is **no** selection debouncing on this path at all — selections are buffered server-side in `events/queue.ts` and there is no selection event type on the wire.
- **`run.ts`** — the runtime the CLI imports: MCP server setup and capability declaration, the `tandem_reply` tool and its HTTP call, outbound timeouts

The shim coexists with the HTTP MCP server — Claude Code connects to both simultaneously. This is not a split of the tool surface: every Tandem tool is registered on the HTTP server, `tandem_reply` included. The shim exists to carry channel push, and it re-exposes `tandem_reply` so a reply can be sent on the same transport that delivered the event.

### Startup

`runEventConsumer` warms the mode cache with a blocking `getCachedMode()` call before entering the reconnect loop. On a true cold start (no successful fetch ever), this call falls back to the documented cold-start default `TANDEM_MODE_DEFAULT` (`"tandem"`). The mode cache is otherwise **stale-preserving** (#822): once a real mode has been observed, no subsequent failure — including a later warm-up failure — ever changes it. If the Tandem server is not yet running, the warm-up uses the cold-start default and the reconnect loop begins immediately.

### Event Loop

`connectAndStreamOnce` opens SSE with `Last-Event-ID` for resume, decodes frames, and processes each one:

1. A frame that is not JSON, that fails schema validation, or that outgrows the buffer cap is logged and skipped, and `lastEventId` advances past it: re-delivering it on every reconnect would fail the same way each time.
2. A valid event that passes the Solo gate below goes to the shim, which forwards it as one `notifications/claude/channel`.

### Mode Check: Stale-Preserving Policy

**The server is authoritative for Solo suppression** (WS-A2 Phase 7): `shouldForwardExternally` in `src/server/events/queue.ts` withholds non-chat events from external subscribers unless mode reads `"tandem"`, at both delivery points (the `pushEvent` fan-out and `replaySince`). It tests for `"tandem"` rather than "not Solo" so an **indeterminate** mode (the CTRL_ROOM mode key absent after a lost or corrupt session) fails CLOSED; the same rule governs the pre-buffer `isUserPrivacyHeld` hold. Note this is strictly *stricter* than `hideFromAI` on the pull surfaces, which in indeterminate withholds only records carrying the persisted `heldInSolo` marker — the push gate forgoes only the notification, so over-withholding costs nothing and the pull path still delivers on the next `checkInbox`. The consumer-side gate described below is a **compatibility layer**, not the enforcement mechanism — it exists because the channel shim is version-pinned per release in `.claude-plugin/plugin.json` while the desktop server updates on the Tauri updater's own track, so a new consumer can run against an older, un-gated server. Against a current server the consumer gate catches nothing extra in Solo, but it is **not inert**: because its mode cache is stale-preserving, it keeps dropping events after a Solo→Tandem release until a successful `/api/mode` refresh lands (unbounded if those keep failing), and the drops are permanent because `lastEventId` advances past them. The release wake is exempted by id for exactly that reason. The stale-preserving policy below is unchanged and still accurate.

The mode cache (`getCachedMode()` warm-up + `getModeSync()` / `refreshMode()` hot path) is **stale-preserving** (#822). The user directive is that Solo/Tandem mode must NOT change unless the user explicitly changes it, so a transient `/api/mode` failure must never flip the mode:

| Path | Function | On error |
|------|----------|----------|
| Startup warm-up | `getCachedMode()` | Returns the last successfully-fetched mode; falls back to the cold-start default `TANDEM_MODE_DEFAULT` (`"tandem"`) ONLY when no fetch has ever succeeded |
| Hot path (per-event) | `getModeSync()` + fire-and-forget `refreshMode()` | Leaves `cachedMode` unchanged (stale-preserved) |

**Rationale:** Flipping the mode on a hiccup — to either a "solo" or a "tandem" default — would change the user's collaboration mode without the user asking. The only legitimate mode change is the server reporting a new value (the user toggled Solo/Tandem). `cachedModeAt === 0` is the cold-start sentinel: it is the one and only state in which a failure may fall back to the hardcoded default; after the first success `cachedModeAt` is non-zero forever, so failures can never revert a known mode.

**Cold-start default convergence:** both the server-side `/api/mode` handler and the channel shim's `getCachedMode()` now default to the same value, `TANDEM_MODE_DEFAULT` (`"tandem"`). The server applies it via `TandemModeSchema.catch(TANDEM_MODE_DEFAULT)` for missing/malformed durable state; the consumer applies it only on a genuine cold-start fetch failure. Tests in `tests/shared/sse-consumer/integration.test.ts` fence the shared default; `tests/shared/sse-consumer/mode-cache.test.ts` covers both the cold-start default paths (non-JSON, unrecognized value, missing field, non-string) and the stale-preserving guarantee (an observed mode survives a later failure).

### Retry Semantics

Reconnect uses exponential backoff: 2s / 4s / 8s / 16s / 30s (cap). The retry counter resets **only after `STABLE_CONNECTION_MS` (60s) of continuous uptime** — resetting per event would let a connect-then-die flap re-arm the once-per-outage report on every cycle.

**The consumer never exits and never stops retrying (#1804).** The shim is not respawned — Claude Code launches it once per session — so a process that gave up killed the push path for the rest of that session. After `CHANNEL_MAX_RETRIES` consecutive failures the consumer reports **once per outage**, by a POST to `/api/channel-error` with `CHANNEL_CONNECT_FAILED`, and keeps retrying at the 30s cap with the per-failure stderr lines suppressed until the connection is restored. A later outage, after a recovery that survived `STABLE_CONNECTION_MS`, reports again.

### Awareness Lifecycle

Each wake-worthy event (`isWakeWorthy`; never `document:*`) schedules a debounced (500ms) POST to `/api/channel-awareness` (`active: true, status: "processing: <type>"`), followed by an auto-clear POST 3s later (`active: false, status: "idle"`).

This is a **push-consumer heartbeat, not Claude's presence** — it fires when the shim receives such an event, which happens whether or not a model is attached. The server records it in `events/push-liveness.ts` for diagnostics (`/health`'s loopback-only `push` field, surfaced by `tandem doctor`) and does not write it to any document. It is the only positive evidence that the server→consumer leg of the push path works, and it is **not** evidence of delivery to a model: an inert channel shim receives every event and discards it. The `StatusBar` renders Claude's status from `ClaudeAwareness`, which only `tandem_status` and typing-presence write.

### Fetch Timeouts

The channel shim bounds its outbound HTTP calls so a half-open Tandem server cannot wedge the push bridge silently. The shared timeout helper lives in `src/shared/fetch-with-timeout.ts`. Its callers are `src/shared/sse-consumer.ts`, which the shim delegates to, and `src/channel/run.ts`.

1. **`fetchWithTimeout(url, init, ms)`** — delegates through `authFetch`, applies `AbortSignal.timeout(ms)`, and composes it with any caller-provided abort signal. Used for all request-response routes.
2. **Split handshake + inactivity watchdog** — used for the streaming `/api/events` route. A local `AbortController` bounds the handshake; once the response headers arrive the controller's timer is cleared, and a separate inactivity watchdog cancels the body stream if no bytes arrive for `SSE_INACTIVITY_TIMEOUT_MS`. See [lesson #42](./lessons-learned.md#42-abortsignal-passed-to-fetch-governs-the-response-body-too).
3. **SSE frame buffer cap** — the channel shim caps unframed SSE data at 1 MB so a malformed upstream cannot grow memory without a `\n\n` frame boundary.

| Route | Mechanism | Budget |
|-------|-----------|--------|
| SSE handshake (`/api/events`) | Local `AbortController` | 10s (handshake only) |
| SSE body (`/api/events`) | Inactivity watchdog | 60s per-read |
| SSE parse buffer (`/api/events`) | Frame buffer cap | 1 MB |
| Mode check (`/api/mode`) | `AbortSignal.timeout` | 2s |
| Awareness POST (`/api/channel-awareness`) | `AbortSignal.timeout` | 5s |
| Error report (`/api/channel-error`) | `AbortSignal.timeout` | 3s |
| Reply POST (`/api/channel-reply`) | `AbortSignal.timeout` | 5s |

`tandem_reply` deliberately re-throws `AbortError` / `TimeoutError` while parsing the response body. If the server returns headers but never finishes JSON, Claude receives a structured `isError: true` response such as `/api/channel-reply timed out after 5000ms` instead of a fake-success "Non-JSON response" payload.

### Why `tandem-channel` Is Opt-In

**This section's heading and body contradicted each other from 2026-07 until 2026-08-07** — the heading said "Now Opt-In" while the body said "registered by default", two lines apart. The body was the accurate half at the time, and the contradiction is plausibly why the consequence below went unnoticed for a month. Both halves are now true, because the default actually changed.

Two independent reasons the shim is not registered unless asked for:

1. **Double delivery.** Running the plugin's wake, or an older plugin's monitor, alongside the channel shim subscribes `/api/events` twice, producing duplicate notifications for every event.
2. **An inert consumer is worse than none (Track E, 2026-08-07).** `runChannel` calls `startEventBridge` unconditionally, without asking whether the host negotiated `claude/channel` — and the SDK has no case for `notifications/claude/channel` in `assertNotificationCapability`, so delivery to a host that ignores the notification never throws and the stream never tears down. A shim registered by default therefore sat **attached and non-delivering** for every user who had run setup, holding the subscriber slot forever. Since `subscribers === 0` is the only *sound* negative Tandem has — a positive count never proves delivery, a zero does prove its absence — that permanently-attached consumer suppressed every signal keyed on the count, including the notice built to warn exactly the users it was silently failing.

So: on a Claude Desktop target only the HTTP `tandem` MCP entry is written, and on Claude Code the shim is written **only** on explicit request — `tandem setup --apply --with-channel-shim`. `shouldRegisterChannelShim` is the single source of truth, and there is deliberately **no wizard checkbox**: the wizard's apply route calls it with no override, so the CLI flag is the only opt-in. (Three places claimed a checkbox until 2026-08-09.) The wizard does not *remove* an existing shim either — its `remove` list comes from the user's confirmed diff — so an entry you opted into survives a wizard apply.

**Existing installs keep their entry, deliberately.** This changes the default for setups run from here on; it does not reach back. A boot-time prune was written and then dropped, and the reason is worth keeping: an entry written by the old default is **byte-identical** to one written by `--with-channel-shim`, because the same code produced both. Nothing on disk distinguishes a legacy artifact from a deliberate opt-in, so a prune cannot delete the first without sometimes deleting the second — and for a hand-launched interactive session the shim plus `--dangerously-load-development-channels` is still the only channel mechanism that exists. Silently removing that from a user who is relying on it is a worse failure than leaving an inert consumer attached for the users who are not. Running `tandem setup --apply --without-channel-shim` removes the entry, and that is the honest way to get it gone. Absent that flag, every `tandem setup` and `tandem rotate-token` path preserves what is registered, on every target kind (#1760): a `targetPushSupport` of `none` is a ceiling on creation, never a licence to remove. Two other routes still delete it, and both are explicit user acts elsewhere — `tandem --uninstall-scrub` (which removes every Tandem entry) and confirming a wizard diff that lists it. What #1760 removed is the *implicit* deletion, not every deletion.

The two paths that actually deliver are unaffected: launcher-spawned sessions are woken by the supervisor writing to the child's stdin (#1266), and hand-launched sessions can arm their own watch ([ADR-049](decisions.md#adr-049-the-self-armed-wake--ws-transport-no-arbitration-payload-free-frames)).

### Permission Relay (withdrawn, #1885)

The shim used to declare `claude/channel/permission`, which tells Claude Code to forward each tool-approval prompt to it as a `notifications/claude/channel/permission_request` notification. The shim posted the prompt to `POST /api/channel-permission`, and the server held it in a map that `GET /api/channel-permission` served.

**There was never a return leg.** Nothing in `src/client/` displayed a prompt, a notification cannot be answered, and `POST /api/channel-permission-verdict` only deleted the pending entry. The capability had been declared ahead of an implementation that never landed (#1794 corrected the docs that described it as shipped). The stored `description` lines were readable by any local caller (#1884).

As of #1885 the capability is withdrawn, the shim registers no notification handler (the MCP SDK drops an unhandled notification), and the three routes and their two `NON_LOOPBACK_ALLOWED` entries are deleted. The withdrawal also removed rationale (1) for keeping the channel canonical, which [ADR-047](decisions.md#adr-047-claude-code-push-transport-activation) §3 had already voided. Re-declaring the capability is a security change; ADR-047's 2026-10-28 update states what it would need.

## Plugin Wake

`hooks/tandem-wake.js` is a Claude Code hooks module ("mod"): Claude Code loads it from the installed plugin (`hooks/hooks.json`) and runs it in its own worker, with no Node, no DOM and no timers but `$.clock`. It replaced the plugin's monitor (`tandem monitor`, deleted in 1.5) in 1.3 ([ADR-049](decisions.md#adr-049-the-self-armed-wake--ws-transport-no-arbitration-payload-free-frames), amendment of 2026-12-24).

- **When it listens.** After a Tandem tool has succeeded in the session. It then holds one `GET /api/events?filter=wake` to `http://127.0.0.1:3479`, the address in the plugin's own server entry, with the session id of the process as `X-Claude-Session-Id`. That is the id the plugin's stdio bridge sends too, and it does not change at `/clear`, so ownership treats both as one session.
- **What it does with an event.** Nothing in it is used. One second later, and not during a turn, it calls `$.prompt.submit` with one fixed sentence. A main-session `tandem_checkInbox` that succeeds clears what was waiting.
- **Its limits.** 60 wakes an hour, five seconds apart; a wake no poll answers holds the next one for five minutes and is repeated once; it lets go at `/clear`, after an hour without Tandem, 12 hours after the user last wrote, and on a 403 (a licence refusal). They bound an accepted risk, and `tests/plugin/tandem-wake.test.ts` runs the shipped file against a fake `$` to hold them.
- **Connection.** Claude Code ends a stream at ten minutes, so the next one opens at nine and a half and takes over at Tandem's `: connected` greeting. After a drop it reconnects with `Last-Event-ID`; a gap longer than the server's replay is treated as something new.
- **Reloads.** Its state is kept in `$.state`, so `/reload-plugins` or a plugin update keeps the limits.
- **What it does not run in.** A session nobody can see (`claude -p`), and a Claude Code without `$.http.stream` (before 2.1.333), where it stays idle.

The plugin is installed as one zip on the GitHub Release, made by `scripts/plugin-archive.mjs` from the published npm package. Its servers start `dist/stdio-bridge/index.js` and `dist/channel/index.js` with `node`. The committed `.claude-plugin/plugin.json` keeps the `npx` form, for an install from a git tag, which has no `dist/`.

A plugin from before 1.3 runs a monitor from its own pinned npm version against whatever server is installed, so the server still accepts what that one sends: the full `/api/events` stream, `/api/channel-awareness`, and `MONITOR_CONNECT_FAILED` on `/api/channel-error`.

---

## Shared State: Y.Doc

Each open document has its own Y.Doc (one per Hocuspocus room). Each Y.Doc contains:

| Structure | Type | Purpose |
|-----------|------|---------|
| `Y.XmlFragment('default')` | Document content | Paragraphs, headings as Y.XmlElement nodes with Y.XmlText children |
| `Y.Map('annotations')` | Annotation metadata | Highlights, comments, notes keyed by annotation ID |
| `Y.Map('awareness')` | Claude's presence | Status text, focus paragraph, active flag |
| `Y.Map('userAwareness')` | User's presence | Selection range, typing state, cursor position. In `CTRL_ROOM` also the mode, the dwell setting and, flag on in HTTP mode with a launcher, the ownership composer summary (`ownershipSummary`, #2358 PR 5a-3) |
| `Y.Map('documentMeta')` | Document metadata | `openDocuments` array, `activeDocumentId`, `activeDocumentEpoch` (monotonic activation counter), readOnly flag, format. With multi-session ownership on (ADR-054; on in a release since the flip), each `openDocuments` entry also carries `owner`, `stale`, `hint` and `waitingSince` (#2358 PR 5a-3) |

### Y.Doc Identity and Multi-Document Rooms

Each open document gets its own Hocuspocus room. The room name is a stable document ID generated by `docIdFromPath(filePath)` -- a basename slug + path hash (e.g., `report-a1b2c3`). Both MCP tools and the browser reference the same Y.Doc per room:

1. `tandem_open` generates a `documentId` and calls `getOrCreateDocument(documentId)` to get or create a Y.Doc
2. When the browser connects to that room, Hocuspocus fires `onLoadDocument`
3. If a pre-existing MCP doc exists, its state is merged into the Hocuspocus doc via `Y.encodeStateAsUpdate` / `Y.applyUpdate`
4. The Hocuspocus doc replaces the map entry -- both sides now reference the same instance

A bootstrap room (`__tandem_ctrl__`) provides the coordination channel for the browser to discover which documents are open. The server writes the `openDocuments` list to `Y.Map('documentMeta')` on the active document whenever docs are opened, closed, or switched.

**Published ownership state (#2358 PR 5a-3).** With ownership on, `broadcastOpenDocs` adds each entry's owner fields (`toPublishedEntry`; the tool shape `toDocListEntry` is unchanged), and `src/server/ownership-publish.ts` republishes them where they changed (step 4 of `setDocOwner`, the launcher's facts, a 60-second stale tick) through the registry's `writePublishedOpenDocs`, which rebuilds the list from the docs the last broadcast published and writes only `openDocuments`, under `withInternal`. The same module writes `CTRL_ROOM`'s composer summary and guards both: an observer on `documentMeta` in `CTRL_ROOM` and each open document's room, and on the summary key, restores the server's value after any transaction not made by a server helper, once per event-loop turn, re-attached from `onDocSwapped`. A restore that undoes a forged tab id emits `document:*` like any `withInternal` tab-list write (#2069). See ADR-054's 5a-3 amendment.

This is documented in [ADR decisions](decisions.md) and [lessons learned](lessons-learned.md).

### Y.Map Observer Ownership

Each Y.Map has observers attached by different subsystems. Understanding who owns which observer is critical for debugging "data exists but UI doesn't update" issues.

| Y.Map Key | Observer Owner | Location | Purpose |
|---|---|---|---|
| `annotations` | Server event queue | `events/observers/annotations.ts`, attached via `observers/factory.ts` → `queue.ts` `attachObservers()` | Emit channel events (annotation:created/accepted/dismissed) |
| `annotations` | Client Svelte hook | `src/client/hooks/yjsSync.svelte.ts` → `setupTabObservers()` | Drive sidebar annotation list via `setAnnotations()` |
| `annotations` | Client ProseMirror | `src/client/editor/extensions/annotation.ts` → `buildDecorations()` | Render inline highlights/underlines |
| `awareness` | Client Svelte hook | `yjsSync.svelte.ts` → `setupTabObservers()` | Drive "Claude -- typing" status indicator |
| `userAwareness` | Server event queue | `events/observers/awareness.ts`, via `observers/factory.ts` | Buffer selection for chat messages |
| `chat` (CTRL_ROOM) | Server event queue | `events/observers/ctrl-chat.ts`, attached via `attachCtrlObservers()` | Emit `chat:message` |
| `chatStream` (CTRL_ROOM) | Client Svelte hook | `useChatState.svelte.ts` `$effect` — **deep** observe (`observeDeep`), since nested `Y.Text` edits don't fire a plain `observe` | Live-compose in-flight streamed reply text (#1340). **No server-side observer** — server write-only. |
| `documentMeta` (CTRL_ROOM) | Server event queue | `events/observers/ctrl-meta.ts`, via `attachCtrlObservers()` | Emit `document:opened` / `closed` / `switched` (the latter from `activeDocumentId`) |
| `annotationReplies` | Server event queue | `events/observers/replies.ts`, via `observers/factory.ts` | Emit reply events |
| `documentMeta` (CTRL_ROOM) | Client Svelte hook | `yjsSync.svelte.ts` | Sync tab list from server broadcasts (CTRL_ROOM) |
| `documentMeta` (per-doc) | Client Svelte hook | `yjsSync.svelte.ts` → `setupTabObservers()` | Sync readOnly flag per tab |

**Force-reload (`force: true`)** clears the awareness maps, repopulates content and remaps every annotation onto the new content (`documents/reload-remap.ts`, #2269) in a single `doc.transact()` (see `clearAndReload` in `documents/populate.ts`). The annotation maps are never cleared. The Y.Doc instance, Hocuspocus room, and client connections survive. Client-side observers survive because they reference the same Y.Doc/Y.Map instances. Server event queue observers are defensively re-attached via `attachObservers()` (idempotent -- detaches existing first).

**Server restarts (generation gate).** Every server run mints a `generationId` (UUID). Clients fetch it from `GET /api/info` (loopback-only field) and pin it as the Hocuspocus auth token on every provider at construction. The server's `onAuthenticate` hook (`src/server/yjs/provider.ts`) rejects token mismatches for all rooms **including `CTRL_ROOM`** — Hocuspocus queues sync messages until auth passes, so a tab that survived a restart can never merge its disjoint-history Y.Docs back into freshly-loaded server documents. On `authenticationFailed` the client re-fetches the generation and syncs a fresh control room and a fresh Y.Doc for the document on screen while the old editor stays usable (`hooks/prepared-rooms.ts`). Then, in one task, it replaces the ctrl provider and all tabs (`scheduleRebuild` in `yjsSync.svelte.ts`) and carries the caret and focus over (`editor/swap-caret.ts`), so nobody types into an editor whose content has not arrived. Before the old rooms are destroyed, their state is kept, so that text and comments only they hold can be sent to `POST /api/document/window-copy` (`hooks/window-copy.ts`, `documents/window-copy.ts`, #2837). The id lives in module state (`getGenerationId()` in `document-service.ts`) and is distributed over HTTP only — deliberately never broadcast via the ctrl Y.Map, where a stale merge could clobber it. The rebuild orchestration (single-flight, microtask deferral, server-down poll loop) is extracted to `rebuild-scheduler.ts` for unit testing. In stdio mode no HTTP route serves the id, so browser clients are fully locked out of Hocuspocus — they were already non-functional there (the editor needs the :3479 API).

## Coordinate Systems

Three coordinate systems, unified in dedicated position modules:

1. **[Flat text offsets](glossary.md#flat-offsets)** (server) — includes heading prefixes (`## `) and `\n` separators
2. **[ProseMirror positions](glossary.md#prosemirror-positions)** (client) — structural node boundaries, no prefixes
3. **Yjs [RelativePositions](glossary.md#relativeposition)** (CRDT-anchored) — survive concurrent edits

**Two properties of the flat system that nothing else states, and that both fail silently.**

- **The unit is a UTF-16 code unit, not a character.** The flat text is an ordinary JavaScript string (`extractText` joins delta inserts) and every offset is an index into it, so one astral character — an emoji, most CJK extension B — is *two* units wide. That is why `validateRange`'s check order ends in a surrogate-safe test, and why an offset landing between the two halves of a pair is a rejection (`reason: "surrogate"`) rather than something to round off. See Critical Rule 4 for the three stored/derived-offset callers exempted from it and the one that snaps outward instead.
- **Only a heading that is a direct child of the fragment root carries its `#` prefix.** `extractTextWithBreaks` (`src/server/mcp/document-model.ts`) special-cases `nodeName === "heading"` in its heading branch, inside its loop over the root fragment; a heading nested inside a blockquote, list item or any other container is reached through `collectElementFlat`, which has no heading branch at all and emits the text bare. So "flat offsets include heading prefixes" is true of top-level headings and false of nested ones — do not compute a prefix width from the heading level alone.
- **A range's INTERIOR is checked against heading prefixes by every caller that eventually rewrites the span; only the plain-comment arms keep the endpoint-only rule.** `validateRange`'s `rejectHeadingOverlap` resolves the two endpoints and rejects either one landing inside a prefix; that alone let a range step straight over `"## "` and delete the heading (#1766), so `tandem_edit` additionally passes `rejectHeadingInterior`, which ORs in `rangeOverlapsHeadingPrefix` (`src/shared/positions/ydoc.ts`) — a top-level walk, complete because a nested heading contributes no prefix. The two annotation-creating callers, `YDocStore.anchorRange` (`tandem_comment`) and `src/server/local-model/tools.ts`, pass it on their **suggestion** arm only — a stored `suggestedText` is a rewrite of the same flat span deferred to Accept, and its consumer (the editor's `deleteRange` + insert) takes that span verbatim, so a suggestion stepping over a prefix deletes the heading exactly as `tandem_edit` used to. #1766's original rationale — "annotation creation writes no text" — held only for the plain-comment half, which still keeps the endpoint-only rule: a comment spanning a section is legal, and "target the text content only" is not advice its author can follow. Both creators take the arm as a **required** discriminant (`purpose` / `kind`), so a new one cannot default into the wrong half. Since #1626 the reply seam's `{kind: "replacement"}` arm (`replyForClaude`) and the edit path (`editPendingAnnotation`, reached by `tandem_editAnnotation`'s `newText`) screen it too, through one shared `screenSuggestionSpan` over the record's live span (the `refreshRange` result, or the stored range when that refresh answers `degraded` or `failed`), and its refusal names a `cause` (`"heading" | "unresolvable"`).
- **The exclusive end is not exclusive for the heading check, and that is deliberate.** `to` equal to the *first* character of a heading prefix is rejected as `HEADING_OVERLAP` even though `[from, to)` does not include it, because `resolveToElement(to)` lands at offset 0 of the heading block and reports `clampedFromPrefix`. It is what stops `tandem_edit` swallowing the `\n` that separates a paragraph from the heading below it. On `"para\n## Head\nnext"` the heading block starts at 5, so `[0, 5)` is refused while `[0, 4)` is accepted.

All conversions go through `src/server/positions.ts` (server) and `src/client/positions.ts` (client). Shared types live in `src/shared/positions/`.

### Example

Given a document with one heading and one paragraph:

```markdown
## Title
Some text here
```

**Flat text offsets** (what MCP tools use):
```
## Title\nSome text here
0123456789...
```
- `## ` = offsets 0-2 (heading prefix)
- `Title` = offsets 3-7
- `\n` = offset 8
- `Some text here` = offsets 9-22

**ProseMirror positions** (internal to browser):
```
[heading: [Title]]  [paragraph: [Some text here]]
0  1-----5  6       7  8-----------------21  22
```
- Position 0: before heading node
- Position 1: start of heading text
- Position 5: end of "Title"
- Position 6: after heading node
- Position 7: before paragraph node
- Position 8: start of "Some text here"

**Key differences:**
- Flat offsets include heading prefixes (`## `) -- PM doesn't
- Flat offsets use `\n` between elements -- PM uses structural node boundaries (+1 per open/close tag)
- Flat offset 3 ("T" in Title) = PM position 1

### Server position module (`src/server/positions.ts`)

- `validateRange(doc, from, to)` — validates a flat offset range against the document, returns `RangeValidation`
- `anchoredRange(doc, from, to)` — creates both flat range + Yjs RelativePosition range in one call
- `resolveToElement(doc, offset)` — maps flat offset to Y.XmlElement + local offset (replaces the old `resolveOffset`)
- `refreshRange(ann, ydoc, map?, getText?, getIndex?)` — resolves relRange → flat offsets on read; lazily attaches a relRange when the stored range still matches its `textSnapshot`; returns a tagged result (`ok` / `updated` / `attached` / `repaired` / `degraded` / `failed`)
- `rangeReader(ydoc, text)` — `refreshRange` for many records against one unchanged document, writing nothing; the reload remap and the `.pmd` comment sync use it
- `flatOffsetToRelPos(doc, offset, assoc)` — flat offset → serialized RelativePosition JSON
- `relPosToFlatOffset(doc, relPosJson, getIndex?)` — serialized RelativePosition → flat offset (or null if deleted). Alone it walks the body from the top. A loop over many anchors on one unchanged body passes one `flatStartIndexGetter(doc)` (both in `src/server/rel-pos-flat.ts`), which walks the body once on first use; `refreshAllRanges`, `rangeReader` (the read-only form the reload remap and the `.pmd` comment readers and writers use), `captureDeletionCandidates` and `edit-reanchor.ts`'s two passes do. `tests/docs/anchor-lookup-callers.test.ts` lists every call that passes none, with the reason it is bounded. The index describes the body as it was when built, so a loop that writes the body between lookups must not share one

### Client position module (`src/client/positions.ts`)

- `annotationToPmRange(view, annotation)` — resolves annotation to ProseMirror `from`/`to` with a `method` diagnostic (`'rel'` | `'flat'`). A loop over many annotations passes one `pmAnchorLookup(ydoc, pmDoc)` as the last argument, made where the loop starts: it walks for the first two lookups and reads an index after that. Nothing invalidates it, so it must not outlive the pass
- `pmSelectionToFlat(view)` — current PM selection → flat offset range
- `flatOffsetToPmPos(view, offset)` / `pmPosToFlatOffset(view, pos)` — individual position conversion

### Yjs RelativePosition (CRDT-anchored ranges)

Flat offsets go stale when the document is edited — an annotation at offset 10 stays at offset 10 even if text was inserted before it. **Yjs RelativePosition** solves this by encoding positions as references to CRDT Item IDs, which automatically track through concurrent edits.

Annotations store an optional `relRange` field alongside the flat `range`:

```typescript
interface Annotation {
  range: { from: number; to: number };      // flat offsets (fallback)
  relRange?: { fromRel: unknown; toRel: unknown }; // CRDT-anchored (preferred)
}
```

**Creation:** `anchoredRange()` computes both flat range and `relRange` in one call. The `assoc` parameter controls boundary behavior: `0` for range start (associates with the first annotated character, so text inserted at the start lands outside), `-1` for range end (associates with the last annotated character, so text inserted at the end lands outside). Neither boundary grows.

**Reading:** `refreshRange()` resolves `relRange` back to flat offsets. It also lazily attaches `relRange` to annotations that lack it (user-created or legacy). Since #1764 three of its arms are gated on `storedRangeStillMatches`, with two polarities. The lazy-attach and repair arms mint an anchor only when the stored range still holds its `textSnapshot`; otherwise they answer `degraded` rather than silently re-pin (repair still strips and persists the dead `relRange`). The collapse arm is the opposite: a collapse to `{n, n}` over a non-empty stored range that still holds a present snapshot answers `degraded` and writes nothing, while any other collapse is a real deletion and writes `{n, n}`. CLAUDE.md's "Strip dead `relRange`" gotcha states the same rule. All server-side read paths (`tandem_getAnnotations`, `tandem_exportAnnotations`, `tandem_checkInbox`) call `refreshRange` before returning data.

**Client rendering:** `annotationToPmRange()` prefers relRange resolution (bypassing flat-offset-to-PM conversion and its heading-prefix math). Falls back to `flatOffsetToPmPos()` when `relRange` is absent or can't resolve. The `method` field in the result indicates which path was used — useful for debugging annotation placement issues. When an annotation *has* `relRange` but still resolves via flat offsets, `buildDecorations()` emits a `console.warn` to surface the CRDT degradation in the browser devtools.

## Toast Notification Pipeline

Toast notifications are ephemeral, browser-only messages (annotation range failures, save errors). They use a dedicated SSE endpoint separate from the channel event stream because they don't need CRDT persistence or delivery to Claude.

```
Server detects error (e.g., annotation range resolution failure)
    → pushNotification({ type: 'error', title: '...', message: '...' })
    → Ring buffer stores notification (max 50, no persistence)
    → SSE subscriber receives data frame on GET /api/notify-stream
    → Browser's useNotifications hook parses the event
    → ToastContainer renders toast with type-appropriate styling
    → Auto-dismiss after timeout (error 8s, warning 6s, info 4s)
    → Duplicate messages within the window get a count badge instead of new toasts
```

This is intentionally separate from `GET /api/events` (channel push) which delivers Y.Map changes to Claude Code via the channel shim. The two SSE endpoints serve different consumers (the browser here vs. the channel shim and the plugin wake on `/api/events`) with different data models.

## Tab Overflow and Reorder

When many documents are open, the tab bar overflows horizontally. Arrow buttons appear at the edges to scroll through tabs. Tabs support **pointer-event** drag reorder and Alt+Left/Right keyboard reorder.

Reorder is deliberately **not** HTML5 drag-and-drop: the Tauri WebView runs with `dragDropEnabled: true` and swallows `dragstart`/`dragover`/`drop` before they reach the page, so the desktop app — the primary distribution — could never see them. `pointerdown` / `pointermove` / `pointerup` with `setPointerCapture` is the only mechanism available to both distributions. (See lessons-learned #46: a Playwright `dragTo()` spec written against the old HTML5 handlers passed on a branch where reorder was broken, because Chromium's `dragTo()` synthesizes mouse events, not drag events.)

```
User presses on a tab and moves past a 5px threshold, or holds a finger still on it
    → the pressed tab lifts and tracks the pointer (A30 drag motion)
    → geometry snapshot taken once at threshold-crossing:
      per-tab lefts, widths, and the inter-tab gap
    → pointer x is compared against the snapshot's STATIC midpoints
      to pick a destination slot; siblings translate to open that slot
    → on release, useTabOrder recomputes the order array, and
      `animate:flip` settles the lifted tab into the gap
    → Order persists for the session (not saved to disk)

User presses Alt+Right on active tab
    → useTabOrder hook swaps tab with its right neighbor
    → Tab bar re-renders
```

The midpoints are read from the drag-start snapshot rather than from live hit-testing, because parting a sibling opens a void directly under the pointer: `document.elementFromPoint` would return the scroller, the drop target would evaluate to null, and the siblings would shimmy in and out on every pixel — with the drop itself doing nothing if the pointer came to rest inside the gap. Live hit-testing survives only as a fallback for a single "no usable geometry" flag, which also re-shows the edge wedge as the drop signal. Geometry helpers live in `src/client/tabs/tabDragMotion.ts` (pure, no DOM); duration tokens in `src/client/tabs/tabDragMotion.css`.

The `useTabOrder` hook manages the tab ordering state. Tab overflow scroll uses `scrollIntoView` to keep the active tab visible when switching.

## Onboarding Tutorial

First-time users get **four** seeded annotations and a three-item checklist strip on
`sample/welcome.md`. The two counts are independent — the annotations are server-side seeds, the
items are a client component — and they have drifted apart before, so read them separately:

```
Server opens sample/welcome.md (first run, no restored sessions)
    → injectTutorialAnnotations() creates 4 pre-placed annotations
      (TUTORIAL_ANNOTATIONS, src/server/mcp/tutorial-annotations.ts):
        1. highlight — "highlight text and your AI sees it"      (author: user)
        2. comment   — "edit this document at the same time"     (author: claude)
        3. comment with suggestedText — "simplify onboarding"    (author: claude)
        4. note      — "accept or dismiss"                       (author: user)
    → Each seed states its author and audience. The highlight and the note
      are the user's own marks (ADR-027 for notes, #1725 for highlights) and
      are stamped audience: "private", so they are no review target and carry
      no Accept/Dismiss. The two comments are Claude-authored AND stamped
      audience: "outbound", because a seed the user is invited to accept or
      dismiss is a review target, and one that read as private would silently
      withhold that accept/dismiss from Claude.
    → Injection is idempotent (skips any id already in the Y.Map) and each
      anchor goes through anchoredRange(), so a target string that has moved
      is skipped with a log line rather than mis-anchored.

Browser renders OnboardingTutorial as a strip in the top-of-shell banner stack (#1711)
    → Three items, ticked independently and in any order — no Next button:
        "Accept or dismiss a comment from Claude" — the user resolved an annotation
          (useAnnotationReview's recentlyResolved; Claude's MCP resolves never count, nor does
          the user resolving their own comment in the active document, #2360),
          or every Claude seed is already resolved, one by the user (a replay resets them to
          pending first, #2605, so this needs a fresh resolve)
        "Ask Claude something" — a Claude-visible user comment or a user chat
          message newer than the arm time (#1965)
        "Make an edit" — a focused local edit; ySync-tagged (remote/Claude) and
          AUTHORSHIP_ORIGIN_META "claude" (accepted suggestion) transactions skipped,
          and the $state write deferred through createCoalescingTick
    → allDone → "You're ready!" + Done, auto-complete after 3 s
    → ticks saved under tandem:tutorialProgress (reload-safe); cleared on
      completion, dismiss and replay
    → useTutorial (src/client/hooks/useTutorial.svelte.ts) owns the ticks
    → Completion flag persisted to localStorage (try-catch guarded)
```

## Security

- Binds to `127.0.0.1`. **A non-loopback bind ships dark** ([ADR-056](decisions.md#adr-056-the-non-loopback-bind-ships-dark)): `resolveBindHostEnv` (`src/server/bind-check.ts`) refuses one at the top of `main()` in HTTP mode and ignores it in stdio mode, and `startMcpServerHttp` refuses one too, while `LAN_BIND_ENABLED` is false. The gated LAN path stays merged for the re-enable: non-loopback callers need a Bearer token and, since #1320, may only *read* `/api` -- see [security.md](security.md#network-posture).
- WebSocket origin validation rejects non-localhost connections (prevents DNS rebinding)
- UNC paths rejected (prevents NTLM credential hash leakage via SMB) -- **and the rejection is order-dependent, which is the part that regresses silently.** The screen is worthless unless it runs *before* the `stat`/`realpath`/`readdir`/`existsSync`/`canonicalize` it protects, because on Windows those perform the SMB handshake themselves. [#1417](https://github.com/bloknayrb/tandem/issues/1417) fixed seven sites where they ran in the wrong order. A new site needs a new ordering test -- the static duplication detector cannot see ordering, and a return-value assertion passes against the broken code. See [security.md](security.md#open-findings).
- Symlinks resolved before path validation -- and, where a reparse point could be planted mid-descent, `lstat` before `readdir` rather than after (`readdirNoFollow` in `src/cli/uninstall-scrub.ts`).
- File size limit: 16 MB (`MAX_FILE_SIZE`), and a document whose whole Yjs state would exceed `MAX_DOCUMENT_STATE_BYTES` (60 MiB, `src/server/yjs/provider.ts`) is refused at every open path and every reload path (#1982, `src/server/documents/sync-state-cap.ts` and `open-state-cap.ts`). A document that grows while it is open is watched too (#2618): the browser warns at 48 MiB (`WARN_DOCUMENT_STATE_BYTES`) and refuses one large change that would pass 60 MiB (`src/client/editor/extensions/size-guard.ts`), and the AI's writing tools refuse the same (`src/server/mcp/content-room.ts`). Typing, undo and remote changes are never refused, so slow growth can still pass it. A save that leaves the file over 16 MB says that it cannot be opened again (`src/server/documents/file-size-notice.ts`).
- Atomic file saves: write to temp file, then rename
- **A per-frame WebSocket payload cap, and no connection cap.** The editor's WebSocket server (`src/server/yjs/sync-socket.ts`) refuses an inbound frame over `MAX_SYNC_PAYLOAD_BYTES` (64 MiB, `MAX_FILE_SIZE * 4`, `src/server/yjs/provider.ts`, #1822) at its header, with close 1009; the `/api/wake` upgrade has its own 1 KiB limit (`src/server/events/wake-socket.ts`). Nothing bounds the number of connections. The bound on WS exposure is the loopback bind plus origin validation and that per-frame cap, not a quota -- do not read a quota into this list.

---

## Tauri Desktop Layer

Tandem ships primarily as a Tauri desktop app. The WebView renders the same Tiptap/Svelte 5 editor used in development; in production builds it loads from `tauri://localhost` (bundled `dist/client/`), while dev mode points to `http://127.0.0.1:5173` (Vite hot-reload, bound to loopback only). The Node.js server runs on `:3478`/`:3479` in both modes. When installed via npm instead of the desktop app, the same editor opens in the default browser — the underlying web stack is identical.

```mermaid
graph TB
    subgraph "Tauri Desktop"
        WebView["WebView\n(tauri://localhost in prod)"]
        TauriCore["Rust Core\nsrc-tauri/src/lib.rs"]
        Tray["System Tray\n(background operation)"]
        Updater["Auto-Updater\n(tauri-plugin-updater)"]
    end

    subgraph "Sidecar (bundled Node.js)"
        Server["Tandem Server\n127.0.0.1:3478 / :3479"]
    end

    WebView <-->|HTTP/WebSocket localhost| Server
    TauriCore -->|spawn + health-poll| Server
    TauriCore --> Tray
    TauriCore --> Updater
    Updater -->|GitHub Releases latest.json| GHR["GitHub Releases"]
```

### Sidecar Lifecycle

On launch, the Rust core:

1. Copies `sample/` files to the writable app-data dir (first run only — skips if destination exists)
2. In **debug builds only** (`cfg!(debug_assertions)`), checks whether a server is already healthy (`GET /health`) and skips spawn if so — supports the `cargo tauri dev` + `npm run dev:standalone` workflow. Release builds always spawn their own sidecar (the early-return was gated after a stale `tsx watch` dev session was found answering `/health` for the installed app, producing a silent "Disconnected" state with mismatched auth/session). The sidecar's `reclaimPorts` (`src/server/port-reclaim.ts`) deals with a port conflict.
3. Spawns `node-sidecar` with `dist/server/index.js` as the entry point and `TANDEM_DATA_DIR` set to the platform app-data dir. **The triple is a build-time convention, not the installed name**: `src-tauri/binaries/` holds `node-sidecar-<target-triple>[.exe]`, tauri-build strips the `-<triple>` when it copies the file into the bundle, and the runtime asks for the bare `.sidecar("node-sidecar")`. Anything that reconstructs the path by hand has to use the stripped name, which is why both the spawn site and `sidecar_exe_path` take it from one shared const, `SIDECAR_BIN_NAME` in `sidecar.rs` (#1762).
4. Polls `GET http://127.0.0.1:3479/health` every 200ms with a 30s timeout (`HEALTH_TIMEOUT`). It is 30s rather than 15s because it times a wait that happens *inside* the sidecar: `reclaimPorts` in `src/server/port-reclaim.ts` waits up to 15s for the TCP port to release before the server can bind and answer. Lowering either without the other resurrects the post-update failure described under "Install flow" below. An answer counts only when it names the pid of the child just spawned, or, after 5s, when it is the body of a Tandem older than that field; any other program answering on the port is waited out, so the boot loop below ends in the dialog that names the port.
5. On crash **during boot**, retries up to `MAX_RESTARTS = 3` times with exponential backoff (1s, 2s, 4s). A sidecar that stops because another program holds a port ends the loop at once: it prints a `PORT_HELD` line on stderr, which `port_holder.rs` keeps for the dialog. **That loop still covers the boot window only** — `start_sidecar`'s `for attempt in 0..=MAX_RESTARTS` (`sidecar.rs:1812`) `return`s the moment `wait_for_health` first succeeds (`:2040`) — but since #1809 a crash **after** boot is no longer a dead end. The `CommandEvent::Terminated` arm runs `crash_restart_decision`, a pure function with three guards and a breaker: a `Terminated` from a **superseded child** is ignored (drain tasks are never cancelled, so child A's event can land after child B is healthy — respawning there would gracefully stop and kill the live one); a crash **before the first healthy poll** is ignored and left to the boot loop; and a crash while a spawn is **disallowed** — `EXITING` on Quit, or `SIDECAR_SHUTTING_DOWN`, held across an update's download *and* install since #1808 — is **deferred**, not ignored: no child may land in the slot an installer is about to overwrite, but `Terminated` is one-shot per spawn and nothing in the crate polls the sidecar's health, so dropping the event left the app backend-less for the rest of the session. The verdict latches `DEFERRED_CRASH` instead, and whoever releases the suppression calls `recover_deferred_crash` — today the update download's failure arm, which pays it; the deliberate pre-install stop writes it off instead, because from there the sidecar being down is intentional. Anything past those three is respawned through `restart_sidecar`, up to `MAX_CRASH_RESTARTS = 3` inside a sliding `CRASH_RESTART_WINDOW` of 5 minutes. A crash-restart that **succeeds** emits the payload-free `sidecar-restarted` event, toasted once by `src/client/utils/sidecar-restart-toast.ts` (#1959) — without it the user's tabs went Disconnected and silently reconnected, correct recovery that reads as a glitch. A fourth crash in that window **trips the breaker**: no further respawn, and a `sidecar-restart-failed` event — the same toast a failed manual restart shows. The window is sliding rather than a lifetime counter so a day-long session is not permanently unrecoverable after three unrelated crashes; it is never reset by a successful manual restart, because that path has no idea whether the fault is fixed. Recovery after a trip is Settings → Server → Restart server.
6. On all retries exhausted, or a held port: shows a "Server Error" dialog offering **Retry Server Start** (all platforms), which re-runs `start_sidecar`. The offer is one-shot, except while a program holds a port, when it stays; a Settings restart that meets a held port shows the same dialog. No retry ends another program: `reclaimPorts` ends only the desktop app's own leftover server (its executable is `node-sidecar`), and only when the desktop app starts, or a Tandem stuck while closing (its `/health` answer carries `app: "tandem"`, the listener's own pid and `shutting-down`). A healthy Tandem from a terminal is reported as "another Tandem". The dialog names every holder the sidecar reported. When the sidecar did not get that far, the shell looks for itself: on macOS and Linux it learns only which port is taken, from a bind attempt; on **Windows** it also says *what* is holding the port, via `describe_port_holder` (read-only `netstat -ano` + `tasklist`, resolved out of `%SystemRoot%\System32`). It distinguishes two populations, because they need different sentences: a **live listener** (the user has to close it) and a **lingering TIME_WAIT connection** left by the previous run (no process to kill, PID 0, no LISTENING row — the retry works only because the state expires). Declining leaves the app running with no sidecar; Settings → Server → Restart server is the remaining recovery.
7. On clean exit (`RunEvent::Exit`): runs the bounded **graceful** sidecar stop first — POST `/api/shutdown`, wait for the port to release — and hard-kills only as the fallback. It has not been a bare kill since #1756; see [Shutdown](#shutdown) for the budget, the verdict line and why windows are hidden before any of it.

The sidecar child handle is stored in `SidecarState` (a `Mutex<Option<CommandChild>>`) in Tauri managed state. Stdout/stderr from the sidecar are forwarded to the Tauri log system for diagnostics.

### MCP Setup (wizard-driven)

Silent auto-configuration on startup was removed in #477 PR 3c-ii-c (ADR-038 §2b). The Rust core no longer POSTs to a setup endpoint on launch; instead it injects the resolved channel-shim path into the sidecar as `TANDEM_CHANNEL_DIST` so the channel shim still registers correctly on the desktop bundle.

First-run setup is driven by the in-app integration wizard, which auto-opens when `integrations.json` is empty (transport-agnostic — covers both the desktop bundle and the npm-browser path), and — once, for everyone — on the first v1.0 launch (#2198, below). The wizard persists intent via `POST /api/integrations` and applies it via `POST /api/integrations/apply`. The CLI equivalent is `tandem setup --apply` (non-interactive; honors `--force`, `--target=<kind>`, `--with-channel-shim`, `--without-channel-shim`).

The wizard's connect step's empty state (no target config has ever been written) headlines on detected Claude CLI presence (#1814), not just on whether a target was found: "We couldn't find an AI app that's ready to connect" when the CLI itself is absent (or presence is still probing), or "Claude Code is installed, but hasn't connected to Tandem yet." when it is on or off PATH — both paired with an **Install Claude Code** action in the not-found case (#1084, replacing the former native dialog and the earlier download-link nudge). The tray "Setup AI Assistant" item focuses the window and re-opens the wizard.

### System Tray

When a tray icon exists, the window hides (rather than closes) when the user clicks the OS close button — the server keeps running in the background. Without one (Linux only, see below), the close button quits. The tray menu provides the actual exit path:

| Item | Action |
|------|--------|
| Open Editor | Show + focus the main window |
| Setup AI Assistant | Show the window and open the integration wizard (wizard-driven since #477) |
| Check for Updates | Manual update check |
| About Tandem | Version dialog |
| Quit | Graceful sidecar stop, then hard kill (see Shutdown below) |

Left-clicking the tray icon shows the main window. On Linux the tray needs an appindicator library at runtime (`libayatana-appindicator3` or `libappindicator3`, which `libappindicator-sys` `dlopen`s rather than links; the AppImage bundles it and the `.deb`/`.rpm` require it). If none loads, `src-tauri/src/tray_probe.rs` notices before the tray is built, the app logs `System tray unavailable` and continues without a tray icon, and closing the window quits (#2359; before that fix the missing library panicked at startup). The `-dev` package is only for building.

### Shutdown

On `RunEvent::Exit` the shell hides every window, then runs a bounded graceful
sidecar stop (POST `/api/shutdown`, wait for the port to release, ≈17 s ceiling),
then the hard kill as the fallback. Windows are hidden first because Tauri's own
`cleanup_before_exit` — which hides them on Windows — runs *after* this callback,
so otherwise a live unresponsive window sits on screen for the whole budget.

One line records the result, at `warn` so it survives the release log floor:
`Exit: sidecar shutdown complete (elapsed=…ms, verdict=…, attempted=…,
timed_out=…, owned_child=…, already_in_progress=…, panicked=…)`. `verdict` is one
of `Flushed`, `PostUnconfirmed`, `TimedOut`, `PostFailed`, `Skipped`, or `none`
when no verdict came back (the budget fired, the body panicked, or there was no
HTTP client). `already_in_progress` has a third value, `unknown`, and it is the
*normal* one: `false` means the 2xx body was read **and said false**, and every
other outcome prints `unknown` — no POST, a POST that did not succeed, or a 2xx
whose body was truncated or carried no such field. That last case is not
hypothetical: the handler's `res.once("close", …)` calls `requestShutdown`, which
exits the process, so a 202 head arriving without its body is the success path
racing itself. Getting this wrong printed "the server said no" for "we never
found out". `panicked` now covers a panic in the *prepare* half
too, which used to degrade to a clientless attempt reporting `panicked=false`.
The line is emitted **before** the hard kill, not after: the kill carries no
`catch_unwind` of its own and on macOS this runs inside an ObjC frame where an
unwind aborts, so a line logged afterwards would be lost on the run that most
needs it. It is what `docs/release-smoke-checklist.md` greps.

**`PostUnconfirmed` exists so the fix cannot eat its own flush, and `PostFailed`
is an allowlist rather than a catch-all.** `src/server/mcp/routes/shutdown.ts:74`
registers `res.once("close", () => requestShutdown(...))`, and its own comment
notes that close fires "also when the connection terminates prematurely" — so
*any* failure after the request was delivered leaves `autoSaveAllToDisk` running:
a client timeout, a connection reset, an incomplete message, a protocol error, an
idle keep-alive socket the server closed as the POST landed. All of those are
`PostUnconfirmed`, and the port wait runs before the hard kill.

Exactly two things prove the sequence never started, and only they are
`PostFailed`: a connect-level failure (reqwest's `is_connect()` — nothing was
delivered), and a non-2xx, because both 403 returns (`shutdown.ts:44,62`) precede
the registration at :74. Note that `is_timeout()` is *not* the discriminator —
it is true for a connect-phase stall and false for every post-delivery break, so
keying the safe arm on it reproduced the original defect one error class over,
skipping the wait and killing the flush for a reset or a protocol error.

**The hidden-window limbo is the cost.** For up to 17 s the app has no visible
window but still holds the single-instance lock, so a relaunch in that window is
swallowed: the second process hands off to the first, whose event loop is already
being destroyed, and the `run_on_main_thread` that would show a window goes
nowhere. The user sees a double-click do nothing until the first process exits.
The design is unchanged — a truncated flush is worse — but this is the caveat.

**The POST targets a hardcoded `127.0.0.1:3479` the shell does not verify it
owns.** `owns_child` says only that we hold a child handle; nothing checks that
the child is what is answering. A foreign Tandem on :3479 (a `tandem start`, a
second app-data instance) receives the shutdown, flushes and exits, while the log
still says the stop was graceful — though `on_child_terminated_in` clears the
stored handle pid-keyed, so a sidecar that already died reads as `owns_child =
false` and skips the POST altogether, which is what makes this case rare rather
than routine. **One window needs no misconfiguration at all:** `start_sidecar`
stores the child into `SidecarState` *before* `wait_for_health` (up to 30 s), so
for that whole window `owns_child` is true while a different process may still be
the one answering :3479 — a Quit there POSTs at, waits on and reports a flush of
someone else's server. This is not new, but it used to be reachable
only from two explicit user actions — Settings → Server → Restart server, and
Install update — and #1756 widened it to **every Quit**. The spawn site now pins
`TANDEM_PORT` / `TANDEM_MCP_PORT` / `TANDEM_BIND_HOST` on the child (the shell
plugin inherits the parent environment, so an ambient value used to move the
sidecar off :3479 under a shell still polling it), which removes the ambient-env
half, and since #1825 every sidecar URL and the pinned `MCP_PORT` /
`SIDECAR_BIND_HOST` expand from one macro pair (`sidecar_url!`, `lib.rs`), so the
address the child is told to bind and the one the shell POSTs to cannot drift.
The rest is #1812 (give the health poll and the POST an identity check), which
is only half fixed: the identity check is positive-only.

`RunEvent::Exit` rather than `ExitRequested` because it is the one event every
quit gesture reaches: tray Quit, macOS ⌘Q (`quit_guard.rs`), Dock Quit (which goes through
`applicationWillTerminate:` and never raises `ExitRequested`), and the window
close on a Linux desktop with no tray.

What it does **not** cover:

- **macOS logout / restart / shutdown.** The system's own quit timeout can
  force-terminate the app before the flush finishes.
- **Windows logoff / shutdown.** `WM_ENDSESSION` is handled inside the wndproc,
  so the flush is best-effort and likely truncated near `HungAppTimeout` (≈5 s).
- **Forced termination** — Task Manager "End task", `kill -9`, power loss. On
  Windows the job object (#987) still reaps the sidecar; there is no flush. On
  Linux the sidecar was started through `tandem-reaper --exec-with-pdeathsig`
  (`src-tauri/src/sidecar_anchor.rs`, #1988), so the shell's death sends it
  SIGTERM and it runs its own shutdown, flush included; its broken log pipes are
  handled by `src/server/sidecar-pipe-guard.ts` so that shutdown can finish. On
  macOS the sidecar survives until the next launch's `reclaimPorts` ends it — an accepted gap whose bound is relaunch recovery.

### Auto-Updater

Updates are checked against the GitHub Releases `latest.json` endpoint. Checks run:
- Once on launch (after health check)
- Periodically every 8 hours (background task)
- On demand via the tray "Check for Updates" item

Updates are Ed25519-signed. The public key lives in `tauri.conf.json` (`plugins.updater.pubkey`); the private key is stored as a GitHub Actions secret (`TAURI_SIGNING_PRIVATE_KEY`). `bundle.createUpdaterArtifacts: true` in `tauri.conf.json` tells CI to generate `.sig` files alongside installer artifacts.

Install flow:

```
Auto-check → tandem://update-available banner → "Restart to install"
  (the version is kept in available_update.rs as well, because Tauri drops an event
   nobody listens to: the window asks for it with get_available_update once it listens)
  (manual/tray check instead shows a native Ok/Cancel dialog)
  (Linux, a package manager looks after this copy: the banner and the dialog give the
   command, and claim_install refuses. Its files were replaced while it runs: both offer
   update_window::restart_to_finish, which locks the window as below, then restarts)
    → ShuttingDownGuard::try_acquire() — a second concurrent install is refused
      with a native "Update In Progress" dialog, never a bare return: the
      banner's 30s watchdog re-arms the CTA, and useUpdaterBanner's catch only
      console.warns, so a silent Err has no user-visible surface either
    → update.download() — WITH THE SIDECAR STILL RUNNING (#1808). The download is
      the long, failure-prone step (offline, a proxy, a 403, a signature
      mismatch), and nothing on its failure arm respawns a sidecar. The guard is
      held across it, so a spawn cannot race the install onto the binary
        → on download finish: write update-pending.json to the app-data dir (#1118)
        → on download error: clear the marker, RELEASE THE GUARD, recover a
          deferred crash, then show a native error dialog. The sidecar was never
          stopped, so in the ordinary case the app still has its backend and the
          user can retry (#1808) — but "never stopped" is not "still alive": the
          guard made the crash handler DEFER a sidecar that died on its own
          mid-download, and this arm is the only thing that ever pays that debt.
          Release before recovering — restart_sidecar re-checks spawn_allowed()
    → stop_sidecar_gracefully() — POST /api/shutdown, hard kill on timeout
      (its verdict is NOT dropped, and BOTH outcomes log at warn: anything but
       Flushed joins pre_install_warnings and reaches the failure dialog, and
       Flushed logs "Pre-install: graceful sidecar shutdown complete" so
       the smoke checklist's §1 updater row has a line to read. On Windows this is the ONLY
       flush on the update path, because install_inner ends in
       std::process::exit(0) and RunEvent::Exit never fires — so there is no
       verdict line here at all)
    → Poll /health until server stops responding (POST_KILL_PORT_RELEASE_SECS = 15s)
      + on Windows, concurrently poll until the sidecar exe unlocks (15s)
    → update.install(bytes)
        → macOS / Linux: install, then app.restart()
        → Windows: install_inner() ends in std::process::exit(0) — app.restart()
          is NEVER reached there
    → on install error: clear the marker, then show a native error dialog. The
      sidecar stays stopped here, deliberately: a failure at this point means the
      installer could not even be launched, and spawning a child while an
      installer may be mid-write over the binary is what SIDECAR_SHUTTING_DOWN
      exists to prevent. Recovery is the dialog plus Settings → Server →
      Restart server
```

Next boot, in `setup()` and before the sidecar spawn: read `update-pending.json`, compare its
`target_version` against `app.package_info().version`, and clear it either way. On a mismatch,
buffer a version-free reason code and emit a payload-free `pending-update-hint` nudge, which the
WebView drains into a one-shot banner carrying a "Check for updates" CTA. Evaluation deliberately
sits in `setup()` rather than after `wait_for_health()`: a half-installed update is precisely a boot
where the sidecar does *not* come up healthy, so the later position would suppress the hint on
exactly the boots it exists for. ADR-043 and #1118.

The sidecar kill before install is required to prevent a port conflict when the new process starts
up — and on Windows the NSIS installer must be able to replace `node-sidecar.exe` on disk, which a
running process locks.

Both deadlines were 5s until 2026-08-12, when a beta user's v0.21.1 → v0.22.0 update failed against this class of assumption. Note what each actually observes: the first polls `/health`, so it detects "the old server is gone", not "the OS released the port" — a socket in TIME_WAIT is invisible to it. The second polls a real file write-lock on the name tauri-build actually ships. Until #1762 it did not: `sidecar_exe_path` (`sidecar.rs:2316-2329`) rebuilt `node-sidecar-<TARGET_TRIPLE>.exe`, which exists nowhere outside `src-tauri/binaries/`, so the `Ok(p) if p.exists()` guard always missed and the wait returned `true` having checked nothing. It now takes the stripped name from `SIDECAR_BIN_NAME`, the same const the spawn site uses, and a *missing* exe reports **still-locked** in a release build (`unlock_verdict_when_absent`) so a packaging bug surfaces as a warning on the failure dialog instead of passing as "unlocked"; a dev build, which legitimately has no bundled sidecar in some layouts, still proceeds. The verdict is three-valued (`UnlockOutcome`: `Released` / `TimedOut` / `Missing`) rather than a bool, and `unlock_warning` is what turns it into the dialog line: the missing-exe arm returns *before* the polling loop, so it gets its own text naming the packaging bug — a shared "not confirmed released within 15s" string would report a timeout that never ran and point diagnosis at a lock instead of at the absent file. The second Windows layer between an update and a running `node-sidecar.exe` is the NSIS `NSIS_HOOK_PREINSTALL` kill (`src-tauri/windows/installer-hook.nsi:27-31`), whose ordering against Tauri's own `CheckIfAppIsRunning` prompt has not been verified. Both are polling loops that return the moment the resource frees, so the wider ceiling costs a healthy machine nothing. The TIME_WAIT half of the problem is handled on the other side of the restart, by `reclaimPorts` in `src/server/port-reclaim.ts` (15s).

### Origin Handling

Production WebView requests use the `tauri://localhost` origin on Linux (Windows: `http://tauri.localhost`). The Tandem server's CORS and DNS-rebinding middleware accept these origins alongside `http://127.0.0.1:*` only — bare `http://localhost:*` was narrowed out in PR #637 to harden against DNS-rebinding. This is handled in `sdkRequestGateFor` (`src/server/mcp/sdk-request-gate.ts`) and `apiMiddleware`.

### Windows Path Prefix

Tauri's `resource_dir()` and `app_data_dir()` return `\\?\`-prefixed extended-length paths on Windows. Node.js cannot resolve these. `strip_win_prefix()` in `lib.rs` strips the prefix before passing paths to the sidecar or the setup endpoint.

### Capabilities

Tauri v2 uses a capabilities model to grant permissions:

- `capabilities/default.json` -- core window permissions, shell (sidecar), fs, dialog
- `capabilities/desktop.json` -- desktop-only plugins: single-instance, window-state. The updater has no grant: every update is installed by Rust (#2687)

`single-instance` must be the **first** plugin registered in `lib.rs` — later registration breaks instance detection. When a second instance is launched, it brings the existing window to the front **and opens any file path passed on its command line** — `extract_file_arg` in `open_candidate.rs` feeds the shared `validate_open_candidate` (#1344, the same validator the cold-start path uses), then `file_open.rs#open_from_os` POSTs `/api/open`, or queues the file if the sidecar is still starting (#630).

## Design Decisions

See [docs/decisions.md](decisions.md) for the full list of Architecture Decision Records (ADR-001 through ADR-056; 054 is reserved for the multi-session ownership design), covering:

- Tiptap over ProseMirror direct
- Hocuspocus for Yjs WebSocket
- MCP over REST for Claude integration
- .docx handling — review-only in ADR-004, editable since #576, dropped in ADR-061
- Node-anchored ranges for overlays
- console.error for server logs
- Y.Map for annotations
- Shared MCP response helpers
- Two-pass Y.Doc loading for correct inline mark ordering
- docIdFromPath for multi-document room names
- Optional documentId on all MCP tools

## File Map

Detailed file-level listing for navigating the codebase. For architectural context and data flows, see the sections above.

### Server (`src/server/`)

- `index.ts` -- Entry point, starts MCP HTTP on :3479 and Hocuspocus WebSocket on :3478 (stdio fallback via `TANDEM_TRANSPORT=stdio`)
- `positions.ts` -- Unified position/coordinate module: `validateRange`, `anchoredRange`, `resolveToElement`, `refreshRange`, `flatOffsetToRelPos`
- `rel-pos-flat.ts` -- `relPosToFlatOffset` (serialized RelativePosition → flat offset) and the per-batch index that lets a loop over many anchors walk the body once (`flatStartIndexGetter`)
- `notifications.ts` -- Toast notification system: ring buffer of `TandemNotification` objects, `pushNotification()` + `subscribe()`/`unsubscribe()` for SSE consumers
- `mcp/` -- MCP tool definitions (document, annotations, navigation, and the inbox tools in `inbox-tools.ts`), `document-store.ts` (`YDocStore` -- the per-document handle MCP annotation handlers work through; its Y.Doc and annotations Y.Map are `#private`, so every operation is a named method), `document-service.ts` (shared document lifecycle helpers: `closeDocumentById`, `broadcastStoreReadOnly()`), `server.ts` (MCP transport + Express composition + static file serving from `dist/client/`, `snapshotToolCount()` for diagnostic tool census, `findRepoFile()` for locating bundled docs), `transport-registry.ts` (live MCP sessions keyed by `Mcp-Session-Id` — one `McpServer` per session, LRU cap + idle reaper; ADR-045), `../sessions/context.ts` (`AsyncLocalStorage` carrying the calling Claude session id and, with ownership on, the transport's owner record into each request), `../sessions/caller.ts` (the caller resolver `withErrorBoundary` calls once per tool call — the only reader of the context getters), `../ownership/` (multi-session ownership; its own entry below), `../sessions/log-id.ts` (session ids in log lines, hashed while ownership is on), `../ownership-flag.ts` (`ownershipEnabled()`, the `__OWNERSHIP_ENABLED__` define), `api-routes.ts` (REST API: `GET /api/info`, `/api/open`, `/api/upload`, `/api/close`, `POST /api/scratchpad`, `GET /api/notify-stream`), `origin-checks.ts` (`isHostAllowed` and `isLocalhostOrigin`, the `/api` Host and Origin allowlists; a leaf that imports constants only, so the wake socket and the integration routes can use it without importing every route), `routes/info.ts` (`makeInfoHandler()` factory for `GET /api/info` — loopback-gated fields, token mtime, `changelogPath`, `workflowsPath`, `welcomePath`, `licensePath`), `routes/diagnostics.ts` (`makeDiagnosticsHandler()` factory for `GET /api/diagnostics` — embedded `runDoctor()` report for the Help & about page's Copy diagnostics button; loopback-only, cwd-dependent checks filtered, single-flight), `routes/scratchpad.ts` (handler for `POST /api/scratchpad`), `channel-routes.ts` (channel endpoints: `/api/channel-*`, `/api/events`), `restore-backup.ts` (`tandem_restoreBackup`)
- `events/` -- Channel event infrastructure: `types.ts` (TandemEvent definitions), `queue.ts` (Y.Map observers + circular buffer + subscriber-gated payload tracking), `sse.ts` (SSE endpoint handler), `push-liveness.ts` (consumer heartbeat counters — diagnostics only, never Claude's presence), `observers/` (per-map event derivation), `file-sync-registry.ts` (durable-annotation file-watcher binding), `wake-socket.ts` (the self-armed `ws://…/api/wake` transport — ADR-049), `delivery-state.ts` (per-item surfaced/pushed bookkeeping)
- `yjs/` -- Y.Doc management, the authoritative document state. `lifecycle.ts` is the named `HocuspocusLifecycle` seam (ADR-033) — a leaf module, so `provider.ts` can depend on it with no cycle — assembled and installed by `bootstrap/hocuspocus-lifecycle.ts` before every bind. `sync-socket.ts` is the WebSocket listener the editor connects to (Hocuspocus 4's own `Server` is not used), and `client-origin.ts` the one reader of a client write's transaction origin.
- `mode.ts` -- Solo/Tandem authority (CTRL_ROOM `Y_MAP_MODE`), read by `shouldForwardExternally`
- `chat/writes.ts` -- Every write of an AI-authored row to CTRL_ROOM's chat map: `appendClaudeChatMessage` (the licence admission point for chat), the token stream (`updateClaudeChatMessage`) and its fold (`finalizeClaudeChatMessage`), `removeClaudeChatMessage` for a local-model row, and the `onTandemReply` seam the supervisor's greeting listens on. It reads nothing of the inbox; stamping a user message read stays with the inbox (`inbox/chat.ts`). Moved out of the old `mcp/awareness.ts` on 2026-12-27 (the tech-debt plan's step D1, step 1).
- `inbox/` -- What `tandem_checkInbox`, `tandem_reply` and `tandem_getActivity` work from, one 4,200-line file (`mcp/awareness.ts`) until the tech-debt plan's step D1.2. Ten files that import each other in one direction only, lowest first: `types.ts` (the shapes), `state.ts` (every module-level ledger and map, `resetInbox`, and `handOverDocumentInbox`, the inbox's half of an ownership handover), `annotations.ts` (which annotations a poll hands out), `ledgers.ts` (the surfaced, handled and notice ledgers, and `undoPassOn`), `waiting.ts` (`documentWaiting` and its inputs, read by the ownership module, OpenCode's end-of-turn check and Codex's wake), `collect-document.ts` and `collect.ts` (one document's inbox, then all open documents', with `admit`, the output check on every item), `chat.ts` (user chat rows and their read stamp), `chat-settle.ts` (`ownershipChatSide`, the cursor acknowledgement) and `response-text.ts` (summary and status lines). The tools themselves are registered in `mcp/inbox-tools.ts`. No file here reads the ownership switch: each ownership question goes through `inboxOwnership` (`ownership/gates.ts`). `tests/server/inbox-module-layers.test.ts` pins the import direction and lists every file outside the directory that imports each of these.
- `chat-stream-staleness.ts` -- Abandoned-`chatStream`-entry tripwire (#1340): the ledger + warn-once sweep shared by `chat/writes.ts` (seeds) and `session/manager.ts`'s `foldChatStream` (checks). A leaf module with no project imports, so neither side imports the other for it.
- `listen-failure.ts` -- What a failed start-up says and does (`exitOnStartupFailure`): for a failed port bind one plain message naming the port, then exit 1; any other error is printed and, unless it is the build's own `OwnershipWiringError`, counted against the files start-up reopened
- `startup-file.ts` -- `maybeOpenStartupFile()`; consumes `TANDEM_OPEN_FILE` before HTTP bind; a failure becomes a startup notice
- `bind-check.ts` -- Bind-host policy: `resolveBindHostEnv` (the ADR-056 dark refusal, decided before anything else in `main()`), then `TANDEM_BIND_HOST`, `TANDEM_LAN_IP`, wildcard handling, the token-provisioned refusal
- `documents/` -- Per-document state helpers. `registry.ts` owns `openDocs`, `activeDocId`, the activation epoch and `broadcastOpenDocs` (ADR-033); its whole mutating surface is `openDocument` / `openDocumentWhenReady` / `activateDocument` / `updateDocumentWhenReady` / `closeDocument`, each ending in exactly one `documentMeta` broadcast, with the primitives private. `registry-testing.ts` is the test-only seam onto those primitives and is banned from `src/`. **Since ADR-034 Unit 7a this directory also holds the file-open pipeline**, split out of `mcp/file-opener.ts`: `open.ts` (the pipeline plus the four named entries `openFromDisk` / `openFromUpload` / `openScratchpad` / `openFromRestore`, the `OpenSuccess` union Unit 7b promoted the result to, and the `toWireResult` / `kindOfOpenResult` pair that encodes it onto the wire and reads it back), `populate.ts` (content into and out of a Y.Doc — `prepareContent`, `applyPreparedContent`, `clearDocMaps`, `clearAndReload`), `watcher.ts` (the reload lifecycle — `reloadFromDisk`, `wireFileWatcher`, and the per-document concurrent-reload guard exposed as `acquireReloadGuard` / `releaseReloadGuard` / `isReloadInProgress`), `reload-remap.ts` (#2269: carrying annotations across every content-replacing reload by line diff, inside the transaction that swaps the content), `conflict.ts` (`readPendingConflict` + `flagExternalConflict` — the read and write halves of `Y_MAP_EXTERNAL_CONFLICT`, which used to live in different files), `annotation-wiring.ts` (`wireAnnotationStore`), `autosave.ts` (`ensureAutoSave`, its own module because both the open pipeline and the reload family arm it), `scratchpad-session.ts` (#2361: reopening scratchpads at startup) and `scratchpad-saves.ts` (saving a changed one every couple of seconds, since no file holds its text), `crash-saves.ts` (the first session of a newly opened file, and the tab list and chat, within seconds, so a crash doesn't lose them), `restore-window.ts` (which saved sessions startup reopens), and — **since ADR-034 Unit 7c** — `reload-family.ts` (`reloadDocumentFromMarkdown`, `restoreDocumentFromBackup`, `resolveExternalConflict`, each replacing the content of an ALREADY-open document; this is all `mcp/file-opener.ts` had left before it was deleted). `reload-family.ts` stays separate from `watcher.ts` on purpose: the watcher owns the watch loop and `reloadFromDisk`, while these three are caller-initiated replacements that *use* its guard, and merging them would stop that acquire/release contract being a published interface with named external callers. `tests/docs/documents-boundary.test.ts` pins every import edge into and out of this directory as an exact set, and `tests/server/documents-open.test.ts` pins which four modules may import the reload family and which symbols each may take.
- `integrations/` -- `IntegrationConfig` schema, atomic storage, keychain, `apply.ts` (writes the MCP entries), HTTP routes, the Claude CLI installer
- `launcher/` -- Auto-launcher and its supervisor, `supervisor.ts` plus `supervisor/` (writes wake turns on the child's stdin)
- `ownership/` -- Multi-session ownership (ADR-054, on since the flip): which session owns each open document and each user chat message, one 6,000-line file (`sessions/ownership.ts`) until the tech-debt plan's step D2. Thirteen files that import each other in one direction only, lowest first: `types.ts` and `decision-types.ts` (the shapes), `seams.ts` (the sources and sinks `index.ts` wires at boot and `assertOwnershipSeamsWired`, which stops start-up naming any of the 15 left unset; the test hooks, the chat look's memo, the rate-limited log), `state.ts` (the maps: records, entries, loss records, answerers, message owners; the transport mode; making a record with its label; the attachment reads and `handOver`), `standing.ts` (where a session stands on a document or a message, change notices, opening a write's claim, `mapSessionHeader`), `records.ts` (resolving a transport's record, clearing timers, answerers, carried-over chat, labels and the owners list), `start-or-wake.ts` (step 5 of a change: start or wake Tandem's Claude, the ownership frame, owed delivery rounds), `changes.ts` (`setDocOwner`, lapse and deletion, the user-open default, presence and mode notes), `published.ts` (the published owner fields, the composer summary, the chat look), `lifecycle.ts` (transports and spawns coming and going, grace, a tab's close), `decisions.ts` (`checkWrite`, `decideTake`, `takeDocument`, a write's claim settling, the user's Release and Assign), `gates.ts` (`inboxOwnership`, the inbox's one door: a poll's scope and claims, the reply and post gates) and `test-seams.ts` (the snapshot and the reset). Each `ownershipEnabled()` check sits in the function that makes it, in whichever file holds the function; there is no separate "off" module. A module-level variable is assigned only in the file that declares it, and only `seams.ts` and `state.ts` export one that is reassigned. `tests/server/ownership-module-layers.test.ts` pins the import direction and lists every name a file outside the directory imports from it; a test that mocks one of these files uses `tests/helpers/forwarding-mock.ts`, because a spread copy of the module freezes those variables.
- `codex-wake/` -- Wakes a Codex the user opened when work is waiting for it (ADR-054's 2026-12-22 amendment). `session.ts` (which MCP sessions are a user's Codex, and which Codex thread each is), `waiting.ts` (what the ownership scope says is waiting for one session), `waker.ts` (when to wake, pure of I/O), `index.ts` (the wiring: the licence, mode, local-model and setting checks, and the `codex queue` command), `setting.ts` (`codex-wake.json`), `api-routes.ts`
- `license/` -- on from v1.0; `local-model/` -- on from v0.32.0; see CLAUDE.md
- `file-watcher.ts` -- File change detection: `fs.watch` wrapper with 500ms debounce, self-write suppression (`suppressNextChange`), per-path watcher lifecycle (`watchFile`/`unwatchFile`/`unwatchAll`)
- `file-io/` -- FormatAdapter interface + registry (`getAdapter`), format converters (Markdown, plain text, HTML, `pmd/`), `atomicWrite` helper
- `file-io/md-math.ts`, `file-io/math-save.ts` -- `$...$` and `$$` math in Markdown: the micromark extension that reads it, and the escaping that writes it back byte for byte (a `$$` block's own indent of up to three spaces is dropped, as a code fence's is). Both use `src/shared/math/scan.ts`, the one definition of what a formula is
- `client/editor/extensions/math-view.ts`, `math-items.ts`, `math-input.ts`, `client/editor/utils/math-render.ts` -- draw those formulas over their source with KaTeX (loaded on first use), as decorations only; the shortcuts for typing one; and the limits on what KaTeX is given. `client/editor/utils/math-copy.ts` -- gives a copied math block the `$$` that its text leaves out
- `client/editor/extensions/drawn-source.ts` -- the plugin that shows a drawing over its source, shared by formulas, diagrams, and pictures: the source comes back where the caret is, comments on it mark the drawing, and what is being read keeps its place on screen
- `client/editor/extensions/mermaid-view.ts`, `client/editor/diagram/` -- Mermaid diagrams in Markdown. `diagram.worker.ts` draws them off the window's thread (`draw-diagram.ts` sets Mermaid up, `gate-svg.ts` refuses what would be slow to paint, `no-network.ts` takes away the worker's network), `diagrams.ts` is the queue with its time limit and cache, and `look.ts` reads the theme. Shown as an `<img>` only ([security.md](security.md#a-diagram-drawn-from-a-document))
- `client/editor/extensions/picture-view.ts`, `picture-items.ts`, `client/editor/pictures/` -- the pictures a Markdown document names. `picture-items.ts` finds them in the document (picture nodes, and the text forms), `note-pictures.ts` asks the server what each one is, and `picture-shelf.ts` loads the bytes of those near what is on screen and lets go of the rest. A text form is drawn over its source by `drawn-source.ts`; a picture node has a view of its own, told what to show by the same plugin
- `client/editor/extensions/hidden-ends.ts` -- draws text without the signs around it until the caret is there, as decorations only: `[[links]]`, `==marked==` words (`highlight-view.ts`), and a callout's `[!kind]`. What counts as one is `shared/highlight-mark.ts` and `shared/callout.ts`, and `text-spans.ts` keeps what was found for each block. `callout-view.ts` also draws the box, and takes out spaces the user left after a bare marker
- `shared/wikilink.ts`, `client/editor/extensions/wikilink-items.ts`, `wikilink-view.ts`, `client/utils/follow-note.ts` -- a Markdown document's `[[links]]`: what counts as one, drawing it over its source, and following it. `file-io/find-by-name.ts` and `mcp/routes/find-note.ts` look the name up, from the folder's listings alone
- `file-io/note-pictures.ts`, `mcp/routes/note-pictures.ts` -- the pictures a Markdown document names: what each one is, and its bytes, for the editor to show ([security.md](security.md#a-picture-a-markdown-document-names)). Shared with the note lookup: `file-io/notes-folder.ts` (which folder a document may look in, and the walk through it), `note-names.ts` (reading a name or an address, and choosing among files), `disk-slots.ts` (how many threads the two may hold), and `plain-file.ts` (opening a file that was checked first)
- `documents/direct-edits.ts`, `mcp/direct-edit-recording.ts`, `shared/direct-edits/` -- "Review the AI's direct edits": while the setting is on (CTRL_ROOM `userAwareness.reviewDirectEdits`), `tandem_edit`, `tandem_editList` and `tandem_appendContent` record what they replaced in `Y.Map('directEdits')`, one record per region, overlapping edits merged. `shared/direct-edits/locate.ts` finds a record again, and finds it only where the content still equals what the AI left: **a live Yjs anchor is never taken as proof of that**. No tool, event or channel reads the map. `documents/review-choice.ts` saves the setting when it changes
- `client/editor/direct-edits/` -- the other half: `review.ts` (stepping, keep, put back, undo; the records ride on the Yjs undo step), `put-back.ts` (the one ProseMirror transaction), `colors.ts`, `DirectEditsBar.svelte`; the marks are `client/editor/extensions/direct-edit-marks.ts`
- `documents/attribution.ts`, `documents/closed-attribution.ts` -- carry the AI's colors and waiting edits over a content swap, and over closing a tab (#1517, `sessions/closed/<docHash>.json`: per-line hashes, never the file's text, plus the waiting edits)
- `client/editor/text-undo-manager.ts` -- the editor's undo and redo: Yjs's undo manager with its two steps rewritten, because Yjs loses text when something an undo brought back is edited again. One per Y.Doc (`undoHistoryOf`), so it outlives the editors of a tab. `client/editor/extensions/collaboration.ts` -- the one place the editor is bound to its Y.Doc, with that manager; it also keeps y-tiptap from writing a paragraph into an empty document before the user has edited it
- `client/editor/extensions/frontmatter-guard.ts` -- keeps front matter valid, first and whole through every edit; `frontmatter-view.ts` -- hides its source while the properties list shows. `client/editor/properties/` -- that list, above the editor: `PropertiesPanel.svelte` and its rows, and `properties-source.ts`, which reads the YAML and edits it in place (the `yaml` package, loaded on first use)
- `documents/closed-file-anchors.ts` -- puts the comments of a file that was closed back on their words when it is opened again, by the reload remap's line diff; `annotations/anchor-text.ts` -- the text and places the annotation file keeps for that (`anchors`)
- `documents/stale-session-anchors.ts` -- finds the older text to move them by when an outdated session is dropped, or its file was last read by an older version (model revision bump)
- `file-io/annotation-report.ts` -- The Markdown review report behind `tandem_exportAnnotations` (`exportAnnotations`)
- `file-io/pmd-new-file.ts`, `file-io/pmd/new-file/` -- a Markdown document as a new `.pmd`: the converter (what a `.pmd` cannot hold is changed to the nearest thing it can, and counted), the fonts and look the file starts with (`vendor/pmd-starter-fonts/`), and the one-shot pages worker that writes it and lays it out
- `mcp/pmd-copy.ts`, `mcp/routes/pmd-copy.ts` -- "Save a copy as Portable Markdown": makes the `.pmd` and holds it for five minutes, then writes those same bytes beside the original (`mcp/new-file-tab.ts` over `file-io/new-file-beside.ts`, both shared with `mcp/convert.ts`) and opens them. A document with no folder to save in (a scratchpad, an upload, a file in Tandem's own folder) has its copy handed to the window instead, which saves it where the user says and has it opened from there. A document changed since (`yjs/content-changes.ts`) is refused. `file-io/document-pictures.ts` reads the pictures from the document's own folder (`file-io/path-below.ts`), `file-io/pmd/picture-bytes.ts` takes the tags out of them
- `file-io/doc-backup.ts` -- Pre-overwrite snapshots of user documents (`.md`/`.txt`/`.pmd`): first write per path per run copies the on-disk bytes verbatim to `{APP_DATA}/doc-backups/<path-hash>/` (3 per path, 30-day boot sweep, 500 MB cap)
- `file-io/publish-file.ts` -- `publishFile` / `publishFileSync`: write a caller-named temp file new (`wx`, `0600`), flush it, rename it over the destination, remove the temp on failure (a name that was already taken is left alone). The five writers with nothing else to say about the write use it (licence grace record, chat-answerer setting, kept-edits list, AppImage bridge copy, `tandem rotate-token`); `atomicWrite` and the writers of other programs' config keep their own code
- `platform.ts` -- Cross-platform helpers: `SESSION_DIR`, `LAST_SEEN_VERSION_FILE`, the start-up instance probe, port-lookup parsers
- `port-reclaim.ts` -- `reclaimPorts()`: ends a leftover Tandem on the ports, reports any other program (never ends it)
- `version-check.ts` -- `checkVersionChange()`: compares running version to stored last-seen version, returns `"first-install" | "upgraded" | "current"`
- `app-data-owner.ts` -- The `owner.json` ownership stamp on the app-data root (#1787): desktop and npm installs use separate roots, and the stamp makes any leftover sharing loud instead of silent; the one-time legacy migration records itself separately in `npm-migration-complete`
- `shutdown-state.ts` -- `isShuttingDown()` / `markShuttingDown()`, a leaf flag `/health` reads so a server that is shutting down says so in its `status` field (not its HTTP code), and a replacement process is not refused as a duplicate (#1758)
- `startup-notices.ts` -- Notices raised before any client can connect (the `.docx` session drop of ADR-053 and ADR-061, and a file watch that failed during boot-time session restore, #1662); `routes/notify-stream.ts` replays them to every notify stream that connects for the rest of the process, deduplicated by `dedupKey`. A watch-lost notice is withdrawn when a later watch of that path succeeds or the document is closed
- `log-filter.ts` -- The desktop sidecar's console filter (`SUPPRESSED_PATTERNS`, `formatLogLine`) as a pure module, kept out of `index.ts` because importing that file runs the server
- `log-sanitize.ts` -- `sanitizeForLog()`: strips control characters and bidi overrides from an untrusted string and clamps it to `LOG_FIELD_MAX` before it reaches an operator log line
- `error-filter.ts` -- `isKnownHocuspocusError()`: the narrow set of ws/Hocuspocus errors that are safe to swallow; anything else still exits the process
- `sentry.ts` -- Opt-in sidecar crash reporting, off unless `TANDEM_SENTRY_DSN` is set; events are PII-scrubbed and `@sentry/node` is loaded only when a DSN is present
- `session/` -- Session persistence to `<app-data>/sessions` (`SESSION_DIR`; see Session Persistence above for how `<app-data>` resolves per OS); `listSessionFilePaths()` for startup auto-restore. `save-skip.ts` lets the 60-second pass leave a document whose session on disk is provably current (it counts the Y.Doc's `update` events, forgets a destroyed Y.Doc, and checks the file); every other caller of `saveSession` always writes, and an unchanged document is still rewritten every fifth pass, which is what keeps one run's sessions inside the restore window. Every other writer of a session file in `session/` tells it first (`noteSessionRewritten`), and the stored `lastAccessed` of a document that sits open and untouched can therefore be up to about five minutes old. A corrupt session is quarantined to `<name>.json.corrupt.<ts>` (never unlinked) with a `session-corrupt` toast, and the pre-#1750 migration-loser record is tried once before falling back to disk (#1800).
- `models/` -- Server-authoritative Models registry (`models.json`, #1123 M1a/M2). `store.ts` (atomic read/write, backup-on-malformed, canonical `serializeModelsFile`, referential-integrity on read AND write), `registry.ts` (process-singleton cache + content-hash ETag via `getModelsEtag`/`hashModelsFile` + optimistic-concurrency single-flight `persistModelsFileIfMatch`), `api-routes.ts` (`GET /api/models` loopback-full / LAN-allowlist-scrubbed with a scrubbed-file ETag, and readable only from Tandem's own window by the chat switch's read test, #1123 item 31; `POST /api/models` own-window+loopback-gated `.strict()` If-Match write), `schema.ts` (Zod `.strict()` versioned wrapper). Read by the local-model resolver (`local-model/config-source.ts`), which resolves on every chat event; `registry.ts`'s `onModelsFileChanged` tells the collaborator when the saved registry changed. `local-model-settings.ts` holds the opt-in that lets a local model comment and suggest (`local-model-settings.json`, read fail-closed, Off immediate and sticky per run), served by `GET`/`POST /api/models/local-settings` (loopback only; the POST from Tandem's own window only, 403 otherwise; the GET readable only from Tandem's own window). It lives here rather than in `local-model/` so the route can import it without tripping the import audit (`local-model/` has one sanctioned importer). `chat-answerer.ts` holds who answers chat, Claude or the local model (`chat-answerer.json`, #1123; default Claude, read fail-toward-Claude, a switch to Claude immediate and written synchronously as a file that says Claude), served by `GET`/`POST /api/models/chat-answerer` (both from Tandem's own window only; the GET also says whether a local model would answer now and gives the run id `local-run-generation.ts` mints for judging a chat row's `localRun`); it is read only after `primeChatAnswerer` runs at boot. `own-window.ts` decides who may write through the three settings POSTs (#2404): only Tandem's own window, by the exact browser-set `Origin` (the page this server serves at the bound port, or the desktop WebView when the server is the desktop sidecar), plus the one origin `TANDEM_MODELS_DEV_ORIGIN` names for development, honoured only by a server run from source or a release build the E2E harness's launcher started (`dev-allowance-build.ts`, a dependency-free leaf that tells the three runs apart by the `__TANDEM_VERSION__` define and the `--tandem-e2e-harness` argument; a release build otherwise ignores the variable and logs one line, #2410). `model-keys.ts` keeps local models' API keys (`model-keys.json`, #2778), each with the origin it was saved for; `config-source.ts` adds a key to the resolved model only when the entry's endpoint has that origin, and `POST`/`DELETE /api/models/secrets/:ref` change it from Tandem's own window only. `local-model-announced.ts` (`local-model-announced.json`) records what the user set from Tandem's own window or was told: an own-window change is recorded at once with no notice, a mismatch found at start-up raises one notice held for the first of Tandem's own windows, and the first start of a build with local models takes the answering model as the baseline (marker `local-model-baseline.json`).

- `launcher/` -- The auto-launcher that starts and supervises a Claude Code session (#477 PR 4, #1266, #1268). The supervisor subscribes to the event queue in-process and writes wake turns directly to the child's stdin, because a channel notification never becomes a turn under the launcher's `-p --input-format stream-json` flags; it registers as an **`"external"`** subscriber so the Solo gate applies. The child runs with `--permission-mode auto` and Tandem's read, annotate and chat tools pre-approved (`--allowedTools` built from `TANDEM_PREAPPROVED_TOOLS`, #2286; file-reaching and destructive tools stay with the classifier), because a supervised session has no approval surface ([ADR-047](decisions.md#adr-047-claude-code-push-transport-activation) §4). Also holds the crash-loop breaker, the trip-time CLI probe that distinguishes "missing" from "unstartable", and `api-routes.ts` for the `/api/launcher/*` surface. What sits around `createSupervisor` is in sibling files (tech-debt plan D4 step 0): `supervisor-options.ts` (its options and the seams it is handed) and `supervisor-types.ts` (the `Supervisor` it returns, its status and results, the two refusal errors), both declarations only (apart from one constant set and the two error classes) and pinned so by `tests/server/ownership-source-pins.test.ts`; `supervisor-timing.ts` (its timings, limits and other constants); `cli-results.ts` (reading what the CLI said: not signed in, access refused, no such conversation, whether to clear the saved session); `child-streams.ts` (error handlers on the child's pipes); `spawn-args.ts` (the argument list, the home working directory, the owner handle, the test for an event that starts Tandem's Claude under ownership, the launchable-entry test, and the error-name helper for log lines). The supervisor itself was one 4,700-line file, most of it one closure, until the tech-debt plan's step D4.1. `supervisor.ts` now holds only `createSupervisor`: it makes the state object, wires three subscriptions and returns the public object, each member forwarding to a function under `supervisor/`. What were the closure's variables are fields of one `SupervisorState` per supervisor (always named `sup`), and what one spawn's nested functions shared are fields of one `SpawnState` per `spawnOnce` call (`sp`). Eighteen files that import each other in one direction only, lowest first: `events.ts` (the default subscriptions: the `"external"` push and the gap and standby watches), `spawn-state.ts` and `state.ts` (the two state classes, and the `up` table), `holds.ts` (what keeps Claude down or a start waiting: a local-model period, the managed agent, another AI), `saved.ts` (the integration, the saved session file, the working directory), `presence.ts` (Tandem's Claude's presence and launcher facts for ownership), `flags.ts` (the setters of the fields presence reads, the lifecycle lock, how a failed or refused start is recorded), `greeting-state.ts` (the first-run greeting, and which sessions and replies are this child's), `settings-io.ts` (the launcher's settings and the CLI check), `turns.ts` (`sendTurn`, owed wakes, the idle timer), `plan.ts` (a spawn's plan and run files), `output.ts` (reading a spawn's stdout), `exit.ts` (`onSpawnError`, `onSpawnExit`), `spawn.ts` (`spawnOnce`), `run.ts` (the restart schedule, `startInternal`, and `planAndSpawn` with a start's licence admission), `stop.ts` (`relaunch`, `respawn`, `stopInternal`, the user's Stop and Start), `standby.ts` (the standby watch, start-or-wake and `requestWake`, the local-period and managed-agent switches) and `api.ts` (the rest of the public surface). Three calls run upward (`scheduleRestart`, `stopByChoice`, `setStandby`) and go through `sup.up`, which `createSupervisor` fills, so no file imports a later one. `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order, the `up` table and its callers, what `supervisor.ts` imports, and how the two state objects may be used (no alias, no destructuring, a spawn's once-set fields written only in `spawnOnce`); it reads the TypeScript checker. A state object may only be read through or passed to a parameter typed as its class, so a cast or `Object.assign` is refused; what it cannot see is a write through `this` in a method added to a state class, or a field that holds an object being handed on (`sup.opts`). Each `ownershipEnabled()` check moved with its function.
- `license/` -- The licensing gate, **on from v1.0** (ADR-040, #1116; dark in every earlier release). `license-state.ts` re-reads `trial.json` + `license.json` on every call (no cache) and owns `deactivateLicense` (#1943), `grace.ts` keeps the grace-period record `license-grace.json` for a licence that fails its check (#2231, imported by `license-state.ts` alone), `gate-flag.ts` reads the build define, and `ai-refusal.ts` is the one decision every AI admission point consults (#1521): the `/mcp` handshake, Claude's chat writes, push/wake, the launcher's spawn and the local-model loop. The editor is never refused.
- `local-model/` -- The local-model collaborator loop (ADR-039, #1123, #2778), on from v0.32.0. `ollama-client.ts` (loopback or private LAN IP literals, validate-at-use, proxy-free via `localOrLanFetch`), `tools.ts`, `loop.ts`, `prompts.ts`, `config.ts` (re-exports the endpoint rule, `validateEndpoint`, which lives in `src/shared/models/local-endpoint.ts`), and `collaborator.ts` — the only server importer of the engine, whose `subscribe()` call is made once at start-up (`startLocalModelCollaborator`).
- `annotations/` -- `lifecycle.ts` (`AnnotationLifecycle` -- the guarded write seam for annotation mutations, ADR-035; `mintAnnotation` stamps `author`/`audience` on Claude-created records), `projection.ts` (the `ChannelEligible` narrow), and the durable annotation store: atomic per-document JSON, the `store.lock` cross-process guard, tombstone ledgers, and GC.
- `auth/` -- `middleware.ts` (loopback bypass by socket address only, never the `Host` header; rate-limited, hash-then-`timingSafeEqual` token compare) and token file handling.
- `documents/` / `sessions/` -- Document registry and session persistence entry points.

### CLI (`src/cli/`)

- `index.ts` -- CLI entrypoint for the `tandem` global command. Dispatches `setup`, `doctor`, `rotate-token`, `activate`, `license`, `mcp-stdio`, `channel`, `--uninstall-scrub`, `--help`, `--version`, and bare/`start`. Top-level error handler with reinstall guidance. See [docs/cli.md](cli.md) for the user-facing reference.
- `setup.ts` -- `tandem setup` command. Bare invocation prints wizard-driven guidance; `tandem setup --apply [--force] [--target=<kind>] [--with-channel-shim] [--without-channel-shim]` writes MCP config non-interactively. The config-writing helpers (`buildMcpEntries`, `detectTargets`, `applyConfig`, `applyConfigWithToken`, `installSkill`) live in `src/server/integrations/apply.ts` (#477 PR 3c-ii-a).
- `start.ts` -- `tandem start` (default command). Spawns `node dist/server/index.js` with the user environment, forwards signals, pre-validates server entry point exists.
- `doctor.ts` -- The `tandem doctor` check collector, bundled into `dist/cli` rather than spawned: `scripts/` is not shipped in the npm package. Shared with `GET /api/diagnostics` and the `tandem_diagnostics` MCP tool.
- `license.ts` -- `tandem activate` and `tandem license`.
- `rotate-token.ts`, `uninstall-scrub.ts`, `mcp-stdio.ts`, `channel.ts` -- one file per remaining subcommand.
- `preflight.ts`, `node-version.ts`, `win-path-guard.ts`, `skill-content.ts` -- startup checks, the Windows path guard, and the bundled skill text.

### Channel Shim (`src/channel/`)

- `index.ts` -- Standalone binary entry spawned by Claude Code as a channel subprocess; it calls `runChannel` from `run.ts`, which builds the stdio MCP server: low-level `Server` class (not `McpServer`), the `claude/channel` capability only (`claude/channel/permission` was withdrawn in #1885), and the `tandem_reply` tool.
- `event-bridge.ts` -- Thin adapter over `src/shared/sse-consumer.ts`: connects to `GET /api/events`, parses events, pushes `notifications/claude/channel` to Claude Code, and posts awareness updates back. The reconnection policy lives in the shared consumer (exponential 2/4/8/16s, capped at 30s), not here.
- `run.ts` -- The runtime the CLI's `channel` branch imports; owns the `tandem_reply` HTTP calls and the outbound `fetchWithTimeout` usage.

### Client (`src/client/`)

- `shell/` -- Window chrome: `TitleBar.svelte` (Solo/Tandem toggle) and siblings
- `shell/BannerStack.svelte` -- the top-of-shell banner stack `App.svelte` mounts right after the title bar: the one measured wrapper (`use:bannerStackHeight`, whose bottom edge the formatting bar clears) holding the server-restart strip, the pending-update, updater, connection and licence banners and the getting-started strip. Any new top-of-shell banner goes inside it. No state; stores passed whole. Pinned by `tests/client/banner-stack-wiring.test.ts`
- `shell/AppDialogs.svelte` -- every window and overlay `App.svelte` mounts after the shell, in layer order: Settings, the context menu, Help, Compare, Export comments, Save a copy as Portable Markdown, Version history, the setup wizard, the first-run model window, the file-open dialog, the command palette, the toasts and the activity tray. No wrapper element, no state, no effect: `App.svelte` owns the five plain open flags (Settings, Help, file-open, palette, tray) and passes each with a required callback; the document modals and the wizard open from the stores, which are passed whole. Pinned by `tests/client/app-dialogs-wiring.test.ts`; the closes are driven in `tests/client/app-mount.svelte.test.ts`
- `layout/`, `status/`, `annotations/`, `keychain/`, `tauri/` -- layout model, status surfaces, annotation UI, keychain bridge, Tauri IPC wrappers
- `layout/ChatUnreadPeek.svelte` -- the unread badge on the collapsed right rail (unread chat messages plus waiting agent permission requests, capped at "9+"; a click focuses Chat). `App.svelte` decides when it shows and mounts it in `RailShell`'s peek snippet; the Console theme restyles it by its class `chat-unread-peek`. Tested in `tests/client/chat-unread-peek.svelte.test.ts`
- `layout/RailShell.svelte` -- one side rail's frame: the width-animated shell, the floating shadow, the full layer with its edge-collapse strip, and the drag strip beside it, with every style rule for those classes. Stateless: `App.svelte` owns the pin and resize state, `layout/rail-float.svelte.ts` the hover-float state, and the panel content and the peek layer arrive as snippets.
- `layout/rail-float.svelte.ts` -- `createRailFloat`: the hover-float lifecycle of both rails (idle, floating, sliding back out, plus the one-frame snap when a floated rail is pinned), its hover and close timers, and what holds a float open (pointer, focus, an open menu). `App.svelte` creates it once and passes its flags and handlers to `RailShell`; the reveal is OR-ed in by the right shell, never folded into `floating`
- `layout/model.svelte.ts` -- `createLayoutModel`: both rails' **persisted** visibility, and the right rail's tab selection + pending badge (ADR-037 + Unit 10b). `rightVisible` is not "on screen" -- the float terms live in `layout/rail-float.svelte.ts` and the reveal in `layout/rail-content.svelte.ts`
- `positions.ts` -- Unified client position module: `annotationToPmRange` (with `method` diagnostic), `pmSelectionToFlat`, `flatOffsetToPmPos`/`pmPosToFlatOffset`
- Tiptap editor with collaboration extensions, connects to Hocuspocus via WebSocket (@hocuspocus/provider)
- `App.svelte` -- Layout + UI state only; `useYjsSync` hook (`src/client/hooks/`) manages `OpenTab` objects (one per open document), each with its own Y.Doc + provider
- `input-mode.ts` -- Whether a finger was used last. A surface reads it as it opens and keeps that size (`.is-touch`), so nothing grows under a press
- `panel-layout.ts` -- Panel width constants (`PANEL_DEFAULT_WIDTH`, `PANEL_MIN_WIDTH`, `PANEL_MAX_WIDTH`) and `loadPanelWidth()`. `PanelLayout` type and `getRightWidth` were removed with the layout-mode refactor
- `DocListEntry`, `OpenTab`, and `AppInfoData` types live in `src/client/types.ts`
- `DocumentTabs` -- Tab bar + "+" button (opens `NewTabMenu` with recent files, New Scratchpad, and Browse). In the desktop app, "Browse files…" (and the Ctrl+O `open-file` shortcut / palette command) opens the native OS file picker directly via `browseNativeFile` (`src/client/utils/browse-file.ts`); the `FileOpenDialog` modal only appears in the browser distribution, which has no native picker; besides its upload Browse it takes a typed absolute path (`utils/typed-path.ts`, #1895) and opens it through `/api/open`. Tab switching passes different ydoc/provider to Editor (key-based remount). Overflow tabs scroll horizontally with arrow buttons. Tabs support pointer-event drag reorder (lift-and-part motion, see [Tab Overflow and Reorder](#tab-overflow-and-reorder)) and Alt+Left/Right keyboard reorder. Long filenames are ellipsized with a tooltip showing the full name. `useTabOrder` hook manages persistent tab ordering.
- `hooks/useAppInfo.svelte.ts` -- Fetches `/api/info` with module-level cache, timeout, and AbortController cleanup. Used by the Settings dialog's Server, License and Help & about pages
- `hooks/useModels.svelte.ts` -- Server-authoritative Models registry store (#1123 M2): module-level `$state` singleton loaded from `GET /api/models` (`loadFromServer`), optimistic-then-reconcile write-through (`createModels()` facade + mutators, keychain deletes gated on the `WriteOutcome`), and a sync snapshot that only tests read (`getModelsSnapshot`). `initializeStore()` owns boot: reconcile → settle CRUD gate → load. Replaces the settings-backed `createModels`. Claude-side work reads "Claude" and does not consult the store, and a local model's name comes only from a record's own `agentIdentity` (ADR-039 amendment 2026-11-17 (agent labels)).
- `actions/reconcile-models-registry.ts` -- One-shot localStorage→server reconcile (#1123 M2, replaces the M1a seeder). GETs the ETag, POSTs the projected registry as `{file, ifMatch}`, returns a `ReconcileOutcome` that `initializeStore` maps to the CRUD gate (settle on success/skip, stay closed on failure).
- `models/project.ts` -- Projects the client registry to the `.strict()` server wire contract (`projectEntry`/`projectModelsFile`, drops the transient `_legacyApiKey`). Shared by the store write-through and the reconcile.
- `hooks/useAppShortcutDispatch.svelte.ts` -- `createAppShortcutDispatch`: what each app-level keyboard shortcut does (the table keyed by shortcut id, with each handler's form-field and open-popup guards) and the one window `keydown` listener that runs it, F2 rename included. Which chord means which shortcut is `hooks/useAppShortcuts.ts` (`matchShortcut`, pure). `App.svelte` passes its state in as getters and one-line intent callbacks and calls it where the listener's effect belongs in creation order
- `hooks/useAddressedAiNotice.svelte.ts` -- `createAddressedAiNotice`: the `tandem:addressed-ai` listener. After a chat send or a comment sent to Claude it probes `/health` once (unless Solo is on or the polled state already shows an agent being notified; outside Solo, a comment sent in the local period probes even then, see `polledStateProvesSilence`) and says, in one toast, when the saved message will not reach an agent yet (the decision itself is `status/addressed-ai-notice.ts`). `App.svelte` passes what it reads.
- `hooks/useWizardLifecycle.svelte.ts` -- `createWizardLifecycle`: when the setup wizard is mounted in the app window (first run, the v1.0 walkthrough, the reopen event), what closing it remembers, the `storage` listener that keeps tabs in step, the chat panel's offer to set up Tandem's own Claude, the one "Review setup" nudge, and the first-run local-model window that a close may offer. The wizard modal's own state is `useIntegrationWizard.svelte.ts`. `App.svelte` passes its dialog flags as getters and reads the result through `wizardLifecycle`.
- `hooks/useChatStaleClock.svelte.ts` -- `createChatStaleClock`: how long the oldest published chat message that reads stale has waited, on a 30 s tick that runs only while one is; feeds `useAiReadiness`'s `chatStaleMs` (the stall banner). Called once by `App.svelte` (tech-debt D3 step 7).
- `hooks/useConnectRechecks.svelte.ts` -- `createConnectRechecks`: once the server is reachable, asks `first-run-needed` again (a cold-start race can leave a false negative; never while the wizard is needed) and reloads a model list whose boot load failed, once per connection. Called once by `App.svelte`.
- `hooks/useClaudeControls.svelte.ts` -- `createClaudeControls`: the app window's controls for Tandem's Claude: the in-memory dismissal of the "isn't running" button, the click handlers (connect, restart, start fresh, retry, carry on, start, turn off, open its settings), the 2 s and 5 s re-reads after a launcher action, the chat panel's resume row (`createChatResume`) and Start / Turn off control, the palette's take-back sentence, the late-greeting note's action, and `aiCtaHandler`, the one dispatcher every AI call-to-action goes through. Called once by `App.svelte` (tech-debt D3 step 8).
- `hooks/useChatAnswererView.svelte.ts` -- `createChatAnswererView`: the app window's view over `useChatAnswerer` (who answers chat): the local period, the status pill's local label, the line above the composer, the pickup row's inputs, the notice rows' live-region text, and the `noteCtrlSynced` / `noteHeld` triggers. Called once by `App.svelte`, which keeps the third trigger (`observeChatForAnswerer`) beside `chatState`.
- `hooks/useCwdDriftNudge.svelte.ts` -- `createCwdDriftNudge`: the working-folder drift nudge (#1282). Owns the probe (`useCwdDrift`), what the status bar's folder pill may show, the one-time explainer and the pill's relaunch, dismiss and opt-out actions.
- `hooks/useDocumentWorkspace.svelte.ts` -- The open-document domain App.svelte still held (ADR-035 Unit 10a): per-tab markdown **source view** (`sourceViewTabs` / `sourceDrafts` / `sourceDirtyTabs` / `sourceViewCommands` plus the `beforeunload` unsaved-draft guard), the single **close funnel** `closeTabAndRecord` (scratchpad confirm -> source-dirty confirm -> closed-tab stack -> source cleanup -> `onTabClosed` -> `yjsSync.handleTabClose`) with the three bulk closes and `reopenClosedTab`, and the **save entry points** (`saveDocumentTarget` over `tabs/target-save.ts`). It deliberately does NOT own `tabs` or `activeTabId` -- `yjsSync` does, and taking them back would be a regression rather than an extraction. `confirm` is injected so the close funnel is testable without a dialog, and the four collections are copy-on-write: `$state` boxes the Set/Map *reference*, so every mutator builds a new one and assigns it
- `hooks/useDragResize.svelte.ts` -- Drag-resize handler for the panel divider: pointer event listeners, layout state updates, cleanup. Explicit arm-per-kind handling for all three layout variants
- `hooks/useTandemModeBroadcast.svelte.ts` -- Solo/Tandem mode toggle: localStorage persistence of dwell-ms setting + Y.Map broadcast on `CTRL_ROOM`
- `hooks/useConnectionBanner.svelte.ts` -- Disconnect banner state: tracks prolonged disconnect (>30s), auto-clears on reconnect
- `ToastContainer` (`src/client/components/`) -- Renders toast notifications from `GET /api/notify-stream` SSE endpoint. Type-differentiated auto-dismiss (error 8s, warning 6s, info 4s), dedup with count badge, max 5 visible. `useNotifications` hook manages EventSource connection.
- `OnboardingTutorial` (`src/client/components/`) -- Getting-started checklist strip in the top banner stack: three self-ticking items (review, ask, edit), any order, no Next (#1711). `useTutorial` owns the ticks (a user resolve, an outbound comment or chat after arming, a focused local user edit). localStorage persistence, suppressed after completion.
- `FileOpenDialog` (`src/client/components/`) -- Browser-distribution modal for opening files without Claude (HTML file-upload + recent list). In the desktop app the native picker is used directly instead (see `DocumentTabs` above)
- `HelpModal` (`src/client/components/`) -- Keyboard shortcuts reference, toggled by `?` (suppressed in text inputs)
- `components/EmptyState.svelte` -- "No document open" placeholder rendered when no tab is active
- `components/ConnectionBanner.svelte` -- Prolonged-disconnect banner (>30s); auto-clears on reconnect
- `components/PanelSlot.svelte` -- the one render site for the side panels App.svelte places: a `kind` prop picks the chat, annotations (`side`) or outline panel, and `visible` hides it without unmounting it
- `settings/` -- Where each setting lives and how to reach it: `destinations.ts` (every section, its page and heading), `tabs.ts` (the twelve pages and their three groups), `nav.ts` (jumping to a section from inside the dialog), `ids.ts` (page ids, which never change even when a label does) and `help-actions.svelte.ts` (changelog, documentation, tutorial and license-text actions shared by two pages)
- `components/SettingsModal.svelte` / `components/SettingsTopBar.svelte` / `components/SettingsSidebar.svelte` -- The Settings dialog: page host and focus; its top bar with search; and its list of pages, which becomes a drawer below 860px
- `settings/search.ts` / `components/settings-tabs/SettingsSearch.svelte` -- "Find a setting": a fixed-text index with a row for every section in `settings/destinations.ts` (a new section fails to compile without one), and the field with its results
- `components/AppearanceSettings.svelte` -- Appearance: theme, accent color, spacing, document tab width
- `components/EditorSettings.svelte` -- Editor: document text (size, font, line width, font by file type), toolbars, spellcheck and smart typography, Markdown display, scrollbar
- `components/AccessibilitySettings.svelte` -- Accessibility preference controls (shared Settings-modal tab body)
- `components/settings-tabs/` -- The remaining Settings pages, one file each: `SettingsGeneralTab` (display name, default folder, start at login), `SettingsCollaborationTab` (the Panels & annotations page: side panels, margin cards, marks in the text), `SettingsNotificationsTab` (chat-reply notifications and sound), `SettingsClaudeCodeTab` (the AI Assistant page: setup, selection delay, real-time updates), `SettingsClaudeFolder` (inside that page: the Claude working folder, and the question asked before leaving the page with an unsaved path), `SettingsTandemClaudeSection` (inside that page: how Tandem's own Claude starts and how long it runs, #2195), `SettingsShortcutsTab` (wraps the shortcut editor), `SettingsLicenseTab` (status, activation, license terms, removal), `SettingsAboutTab` (the Help & about page: changelog, documentation, tutorial, diagnostics, app details) and `SettingsModelsTab` (the Models & chat page) with `SettingsChatAnswerer` (its "Who answers your chat" section)
- `components/ExternalConflictBanner.svelte` -- The keep-or-reload prompt shown while the document's `Y_MAP_EXTERNAL_CONFLICT` entry is set (an open file changed on disk with unsaved edits, #1069/#1238); it is server-authoritative, sticky inside the editor scroll area, and disappears when the server clears the conflict
- `AnnotationExtension` -- Renders highlights, comments, and notes as ProseMirror Decorations from Y.Map('annotations')
- `AwarenessExtension` -- Renders Claude's focus paragraph + broadcasts user selection to Y.Map('userAwareness')
- `editor/toolbar/Toolbar.svelte` -- The floating selection popup only (AR3, A8 two-pill): on a text selection it shows a format capsule (`FormattingToolbar` in its `popup` variant plus the mirrored Decorations and Display menus) over an annotate capsule (highlight swatches + Annotate), which morphs into the note/comment composer. The persistent formatting bar is `shell/FormattingBar.svelte`; the Solo/Tandem `ModeToggle` and the brand/theme menu live in `shell/TitleBar.svelte`
- `editor/toolbar/HighlightColorPicker.svelte` -- Color swatch picker for highlight annotations in FormattingBar (extracted from Toolbar)
- `editor/toolbar/ModeToggle.svelte` -- Solo/Tandem mode toggle button (extracted from Toolbar)
- `editor/toolbar/FormattingToolbar.svelte` -- The mark/block control set, shared by the formatting bar (`bar` variant, with Undo/Redo) and the selection popup (`popup` variant, without)
- `editor/toolbar/ToolbarButton.svelte` -- Shared button primitive used by the formatting controls, the highlight picker and the find bar
- `editor/toolbar/selection-toolbar.ts` -- Positioning logic for the floating selection popup (`computeSelectionToolbarPosition`, `attachSelectionToolbarListener`)
- `editor/toolbar/popup-menu-pair.svelte.ts` -- The popup's side of standing above the right-click menu: when it shows with nothing selected, when it lets go of its place, and where it goes when the system draws the menu. The menu's side is `context-menu/menu-popup-pair.svelte.ts` (what the two share) and `pairPosition` in `context-menu/menu-position.ts`
- `editor/toolbar/highlight-toggle.ts` -- Toggle-highlight logic: creates a new highlight, recolors a matching one in place, or asks the server (`POST /api/remove-annotation`, `highlightToggle: true`) to remove one that already has that color; the browser never deletes from the annotations map (#2553)
- `actions/clickOutside.svelte.ts` -- Svelte action: fires a handler when a mousedown occurs outside the attached element; used by FormattingToolbar heading dropdown and link input popover
- `SidePanel` -- Annotation filtering (type/author/status; the "Imported" author chip matches comments that came in with a file), bulk accept/dismiss (with confirmation, respects active filters), 3-second undo window on accept/dismiss (`scheduleRemoval`'s 3000 ms timer in `src/client/panels/useAnnotationReview.svelte.ts`), inline annotation editing (pencil button on pending annotations). Moving between annotations from the keyboard is the Alt+] / Alt+[ command pair; there is no separate review mode
- `panels/AnnotationsHeader.svelte` -- The panel's top row: pending count, sort, filter toggle, Export (extracted from SidePanel)
- `components/CommentsExportModal.svelte` -- Export comments: options, exact preview, copy, save. Rendered from a snapshot frozen when it opens (`panels/comments-export-capture.ts`); the Markdown is `panels/comments-export.ts`, and `panels/comments-export-quote.ts` decides which text an item may quote (a dead anchor's flat fallback is not trusted). All client-side on purpose: notes and Solo-held items must not pass through a route or an open document an AI could read. `utils/save-comments-export.ts` downloads in a browser and calls `save_comments_export` on the desktop
- `components/PmdCopyModal.svelte` -- Save a copy as Portable Markdown: page size, pictures, what the copy leaves out, save (beside the original, or where the user says). The requests are `utils/pmd-copy.ts`, the sentences `utils/pmd-copy-words.ts`
- `hooks/useDocumentModals.svelte.ts` -- The windows fixed to one document (Version history, Compare, Export comments, Save a copy as Portable Markdown): one at a time, closed when that document's tab goes
- `panels/FilterBar.svelte` -- Filter controls row: type/author/status chip groups (ChipGroup.svelte, A15) + Clear button (extracted from SidePanel)
- `panels/BulkActions.svelte` -- Bulk accept/dismiss confirmation UI (extracted from SidePanel)
- `panels/useAnnotationReview.svelte.ts` -- Annotation review state (the `.svelte.ts` suffix is load-bearing; it is a rune-based hook): the auto-advance of the active annotation, accept/dismiss, undo timers, bulk action handlers (extracted from SidePanel)
- `panels/AnnotationCardActions.svelte` -- An annotation card's action row: Accept/Dismiss on pending review items, Archive and Send to the AI on pending notes, Resolve plus Remove on a pending user comment (Resolve writes `dismissed`, labelled "resolved", and is silent to Claude; #2360), Remove on other pending items, Undo once resolved (extracted from AnnotationCard; Edit sits outside this row)
- `panels/AnnotationEditForm.svelte` -- Inline edit form for pending annotations (extracted from AnnotationCard)
- `panels/ReplyThread.svelte` -- Reply thread display and reply input for an annotation (extracted from AnnotationCard)
- `panels/MarginColumn.svelte` -- One margin column of annotation cards beside the editor (left or right), with collision resolution, crowding by track width (`full` / `narrow` / `stub`) and Bézier leader lines from each card to the end of the first row it is about, just under that row's underlines (`rowYById` and `rowEndById` in `hooks/useMarginPositions.svelte.ts`, for drawing only; cards are placed by `byId`); mounted only when its side is visible
- `ChatPanel` + `SidePanel` are both always mounted (CSS display toggle, not conditional rendering) so local state (filters, scroll position) persists across panel switches
- `ChatPanel` -- Shows a pickup row under the user's latest message (`panels/chat-pickup.ts`): "waiting" until `tandem_checkInbox` hands it out (a cursor poll stamps `delivered`, a cursor-less one `read`; acknowledgement-time `read` alone would say "still waiting" while Claude works), "has your message" after, animated "working on it" after a `tandem_reply` with `inProgress: true`, gone once answered or after 10 min. Derived from the chat map only; it deliberately does not read `claudeActive` (set by `tandem_status`, true for up to 5 min after Claude's last presence-wrapped tool call) or `claudeWorking` (set only around a few wrapped tool calls, 30 s cap)
- `notifications/` -- Chat-reply attention (#2168). `reply-detector.ts` picks out the Claude replies that arrived live: nothing before the ctrl doc's `synced`, a known-id set seeded from `yjsSync`'s synchronously captured `ctrlInitialClaudeMessageIds` and re-seeded per ctrl `Y.Doc` (a server restart re-syncs full history on a new doc), `inProgress` acks skipped, a row first seen with its `Y_MAP_CHAT_STREAM` sidecar already present held until the stream finishes, a local model's row held until its run ends (`unfinished-replies.ts`, #2499: the row is minted at the first flush, before any sidecar exists; until then it is also neither unread nor seen), a 60 s staleness backstop applied only on the pass that seeds a new ctrl doc, so a live reply reaching an already-seeded doc late (after a long reconnect) still announces. `useChatState`'s `onClaudeReplies` feeds `chat-attention.ts`, which coalesces bursts (750 ms) and decides. An active window plays the chime once per batch, at most once every 2 s (`MIN_ACTIVE_CHIME_GAP_MS`; `chimes.ts`: nine blends of recorded CC0 clips in `public/chimes/`, fetched and decoded on first use; a sound waiting on a suspended audio context or on loading gets one pending slot, dropped unless both settle within 2 s, 10 s for a Settings preview), and nothing else. The away announcement always chimes and restarts that 2 s clock, so a reply is never both silent and un-notified. An away window drops ids already in the shared `chatSeen` map, counts the rest into the flash / title count and holds them; at most once per 30 s it announces everything held (one chime, one notification), and a trailing timer announces what landed inside the interval when it ends, re-checking `chatSeen` and skipping it if the window became active meanwhile. A click opens chat on the document of the newest reply a notification posted: a post arms that target, the first `windowActivated()` after the post starts a 5 s grace that later returns never extend, and a click consumes it (see gotchas). `backend.ts` owns platform selection: `createNotifierBackend()` picks `tauri-notifier.ts` (app commands in `src-tauri/src/notifications.rs`, including `clear_attention` to withdraw the flash) by `isTauriRuntime()` first, else `web-notifier.ts` (Web Notifications API with `renotify`, `(N)` tab-title count, last notification closed on `clearAttention`); `notification-text.ts` cleans and caps the title and body for both backends (mirroring Rust `clean()`, pinned by a parity test) and holds the test notification's text; `sendTestNotification()` posts the Settings test toast (desktop `notify_test`, browser tag `tandem-chat-test`) whose click only focuses. "Active" comes from `hooks/useWindowAttention.svelte.ts`: visible AND focused, or merely visible when `chatSeenWhenVisible` is on (then several windows can be active and each chimes). Focus is tracked from events, a false seed corrected by trusted capture-phase `pointerdown`/`keydown`, and on desktop the native `isFocused()` seed applies only if no focus event arrived meanwhile. On desktop, visible also requires the native `isVisible()` and not `isMinimized()` (WebView2 never reports a minimised or tray-hidden window as hidden), read on focus, resize, `visibilitychange` and a 2 s poll while hidden or, with `chatSeenWhenVisible` on, while unfocused. The same signal gates chat acknowledgement: a reply counts as seen only when chat is visible in an active window. Settings: `chatNotifications`, `chatNotificationContent`, `chatAttentionFlash`, `chatSound`, `chatSoundVolume`, `chatSeenWhenVisible` (schema v21), on the Notifications settings tab. **Comment answers (#2360)** — a Claude reply on the user's own Claude-facing comment — get the same attention through a second `createChatAttention` instance: `thread-answer-detector.ts` picks them out per open document (every tab, not just the active one), with a baseline `yjsSync` captures in each document provider's first `synced` callback (`hooks/reply-baseline.ts`) plus a rule that a reply stamped before that capture is history, and an `inProgress` acknowledgement made known but never announced (nor given a card marker, even if the field is later stripped); a local model's answer (it carries `agentIdentity`) is worded "your local model", never by name; `hooks/useThreadAnswers.svelte.ts` feeds it and owns CTRL's `replySeen` map (reply id → timestamp, a watermark, capped at 500); `comment-attention.ts` holds the wording, `combineAttention` (one flash / title count over both instances), the click routing by the event's kind and the card reveal. `ReplyThread` reads the state through context (`panels/thread-answers-context.ts`): it opens for a new unseen answer, shows "N new" on its toggle, and marks the answer seen once it is on screen with the thread open in an active window
- `shell/console-sound*.ts`, `shell/console-clicks.ts` -- The Console theme's sounds. `console-sound-events.svelte.ts` watches app state through getters from `App.svelte` (each watcher's first value is a silent baseline), `console-clicks.ts` turns clicks into key beeps from one capture-phase listener, and `console-sounds.ts` plays them: one sound per action, the higher rank winning within 150 ms. While they are on, `playReply` plays a Console sound in place of the reply chime. Clips are synthesized by `scripts/chimes/console-synth.py` into `public/chimes/console/`, and all are fetched up front, because the red alert plays once the server that has them is gone. Switch and volume: `console-sound-settings.svelte.ts` (localStorage, on by default)
- `StatusBar` -- Connection status (three-state: connected/connecting/disconnected with reconnect attempt count + elapsed time) and Claude activity indicator. Prolonged disconnect (>30s) shows a dismissible banner that auto-clears on reconnect. The Solo/Tandem mode toggle lives in the title bar (`src/client/shell/TitleBar.svelte`), not the StatusBar or the Toolbar; client broadcasts `mode` via `Y_MAP_MODE` key to `Y_MAP_USER_AWARENESS` on `CTRL_ROOM`.

### Tauri Desktop (`src-tauri/`)

- `Cargo.toml` -- Rust dependencies: tauri v2, tauri-plugin-shell, tauri-plugin-fs, tauri-plugin-dialog, tauri-plugin-single-instance, tauri-plugin-window-state, tauri-plugin-process, tauri-plugin-updater, tauri-plugin-log, tauri-plugin-prevent-default, tauri-plugin-decorum (custom window chrome — preserves Aero Snap and macOS traffic lights), tauri-plugin-autostart (the basis of start-at-login), tauri-plugin-sentry (opt-in crash reporting), tauri-plugin-devtools (optional, mutually exclusive with tauri-plugin-log), reqwest, tokio, serde_json
- `tauri.conf.json` -- App config: identifier (`com.tandem.editor`), window dimensions (1200×800, min 800×600), `bundle.externalBin` (**two**: `binaries/node-sidecar` and `binaries/tandem-reaper` — both must exist or `cargo tauri dev/build` fails its existence check), `bundle.resources` (`dist/server/`, `dist/channel/`, `dist/stdio-bridge/`, `dist/codex-acp/`, `dist/client/`, `sample/`, `skills/`, `CHANGELOG.md`, `docs/workflows.md`, and `dist/desktop/THIRD_PARTY_NOTICES.txt` shipped as `THIRD_PARTY_NOTICES.txt` — `tauri_build::build()` checks this list at build time, so keep it in sync here; `scripts/third-party-notices/generate.mjs` refuses a resource it does not know), `build.beforeBuildCommand` (`npm run build` then the notices generator's `desktop` mode), CSP, updater endpoint (GitHub Releases `latest.json`), `bundle.createUpdaterArtifacts: true`
- `capabilities/default.json` -- Core permissions: window events, shell sidecar, fs read/write, dialog
- `capabilities/desktop.json` -- Desktop-only permissions: single-instance, window-state save/restore, and `notification:allow-is-permission-granted` (needed only by the notification plugin's injected init script — see gotchas)
- `src/lib.rs` -- The Tauri entry logic (not all of it — the sibling modules below carry a growing share, and Unit 11 of the maintainability programme is still moving clusters out, so this list is authoritative and any count you add to it will not be): plugin registration (single-instance **first**), system tray build + event handlers (tray "Setup AI Assistant" emits `open-integration-wizard`), window hide-on-close, auto-updater (launch + periodic 8h), `strip_win_prefix()` for Windows `\\?\` paths, `copy_sample_files()` (first-run copy to app-data dir)
- `src/main.rs` -- Entry point, delegates to `lib::run()`
- `src/autostart.rs` -- Start-at-login: the registration commands (ADR-046, #1236) and, since Unit 11f, the launch-mode detection that reads the `--tandem-autostart` flag those commands write (`is_autostart_launch`, `should_start_hidden`, the Linux first-launch marker)
- `src/notifications.rs` -- Chat-reply notifications (#2168): `notify_chat_reply` (fixed id `CHAT_REPLY_ID`, posted without a sound; never logs title/body; on Linux/BSD the body is markup-escaped and `title_for_platform` maps the title's `<` `>` to `‹` `›`; on macOS the first notification of an absence carries the `open-chat` action of `CHAT_REPLY_ACTION_TYPE`, guarded by a one-outstanding claim per kind (`MAC_ACTION_OUTSTANDING_CHAT` / `_COMMENT`), because macOS reports a click only for a notification with an action button), `notify_test` (the Settings test toast: fixed text, fixed id `TEST_NOTIFICATION_ID`), `request_attention` (Critical flash/bounce), `clear_attention` (`request_user_attention(None)`, which clears the Linux urgency hint some window managers leave set), `on_main_window_focused` (called from `lib.rs`'s `on_window_event` on the main window's `Focused(true)`: releases both claims and, if it was set, calls `removeAllDeliveredNotifications()` on macOS, which releases the plugin thread waiting on an unclicked actionable notification; a claim under 2.5 s old gets one more sweep 2.5 s later, decided by the pure `sweeps_for_focus`, for a notification delivered after the first sweep), and the click handler registered once in `setup()` (which also registers both action types, inert where never attached). The handler accepts `tap`, `open-chat` or `show-comment` (`is_open_action`); when a click is reported it calls `show_main_window_for_user` (a presence signal that releases a deferred launcher) and, unless the click came from the test toast, emits `notification-activated` with the kind as its only payload (`click_kind`: the `COMMENT_ANSWER_ID` notification or a `show-comment` click is `"comment"`, anything else `"chat"`). Since #2360 `notify_comment_answer` posts "Claude replied to your comment" under `COMMENT_ANSWER_ID` through the same path, with its own `tandem-comment-answer` action type and its own macOS claim (`MAC_ACTION_OUTSTANDING_COMMENT`); focus releases both claims
- `src/bounded_command.rs` -- Deadline-bounded external process spawns (#1371)
- `src/context_menu.rs` -- Editor context-menu specifications and their id space (Unit 11b). The specs feed both the native menus (`show_*`) and, since #1370, the ones `src/client/context-menu/` draws in Tandem's theme (`*_context_menu_items`); `usesThemedMenu` picks: native in High Contrast, and for the editor's menu off Windows
- `src/cowork_cleanup.rs`, `cowork_workspace_scan.rs`, `cowork_meta.rs`, `cowork_atomic_json.rs` -- What the uninstall scrub needs to undo the Cowork setup of v0.28.0 and earlier: find each workspace behind the path guard (ADR-044), take Tandem's entries out of its three registry files, delete `cowork-meta.json`. They only remove; the setup itself is gone ([ADR-062](decisions.md#adr-062-tandems-cowork-setup-is-removed), pinned by `tests/build/no-cowork-setup.test.ts`)
- `src/native_theme.rs` -- Native theme application and the app-mode decisions behind it (Unit 11c)
- `src/open_candidate.rs` -- `ScreenedOpenPath` and the shared validator for argv and macOS `RunEvent::Opened` (#1415)
- `src/available_update.rs` -- The update the last check found, kept so that a window that missed `tandem://update-available`, or was reloaded since, can ask for it (`get_available_update`). Forgotten when a check finds nothing for this device, not when a check fails. "Restart to install" for an update that is gone says so in a dialog, and the window asks again and drops its bar
- `src/available_update/replaced.rs` -- Whether a package manager replaced Tandem's files while it runs (Linux: `/proc/self/exe` names a deleted file, and another is in its place, at two looks 30 seconds apart). Goes before any version found, and needs no update check
- `src/available_update/package_manager.rs` -- Whether a package manager looks after this copy on Linux: Tandem's own apt, dnf or zypper source is set up and switched on (found by its address, whatever the file is called), or the package carries a `package-manager` file in its resource folder (AUR, Nix). The bar and the tray's dialog then say how to update, and `update_window::claim_install` refuses to install
- `src/pending_update.rs` -- The post-update marker and its hint surface (#1118, Unit 11a)
- `src/os_floor.rs` -- The updater's macOS floor guard (#2687): reads `minimum_macos` from the update manifest, compares it with the running macOS, and refuses (fail closed) in both `check_for_update` and `install_update` before anything is downloaded
- `src/health_body.rs` -- Reads the sidecar's `/health` answer: its `pid`, whether it is an older Tandem's, and a size cap
- `src/port_holder.rs` -- What holds a server port, and the text of the "Server Error" dialog
- `src/comments_export.rs` -- `save_comments_export`, `save_pdf_export` and `save_pmd_copy`: the native save dialog and the write for Export comments (`.md`), a `.pmd`'s Export as PDF (`.pdf`, checked to start `%PDF-`) and a Markdown document's `.pmd` copy (checked to start `%PMD-`; never over any file, never at a `\\server\share` path). The last two take the source's internet-zone mark on Windows. The window calls them through `utils/native-save.ts`, which also words their error codes. The WebView suggests a folder and a name, and only the user's click in the dialog chooses the target; only that kind's extension is written, a file open in Tandem is refused, and WebView-supplied paths are UNC-screened before any filesystem call
- `src/update_dialogs.rs` -- The updater's native dialogs (available, up to date, in progress, error, withheld, window ended, below the macOS floor), moved out of `lib.rs` (#2687)
- `src/startup_rejection.rs` -- The one-slot buffer that carries a startup-file rejection code to the WebView, its four wire codes and the `RejectionBatch` that collapses one OS batch into one of them (#630, #1344, #1416, Unit 11f)
- `src/system_paths.rs` -- Anchored System32 program paths, so no planted `netsh.exe`/`powershell.exe` on PATH is ever spawned
- `src/firewall.rs` -- Deletes the `Tandem Cowork*` firewall rules earlier versions added (Windows)
- `src/integrations_probe.rs` -- Detects installed AI clients for the wizard
- `src/keychain.rs`, `src/token_store.rs` -- OS keychain access and auth-token storage
- `src/sentry_reporting.rs` -- Opt-in crash reporting (`TANDEM_SENTRY_DSN`)
- `src/sidecar.rs` -- The Node sidecar's process lifecycle (Unit 11e): spawn with health-poll and exponential backoff, graceful `/api/shutdown` stop then hard kill, `restart_sidecar`, the port/exe-lock waits the updater uses, `resolve_channel_dist()` / `resolve_stdio_bridge_dist()` (which inject `TANDEM_CHANNEL_DIST` / `TANDEM_STDIO_BRIDGE_DIST` so the shim and the Claude Desktop stdio entry resolve from the resource dir; replaced `run_setup()`/`/api/setup` in #477 PR 3c-ii-c), and the Windows port-holder diagnostic that names what is squatting :3478/:3479. `SIDECAR_HEALTHY` and the pending-opens queue stay in `lib.rs` -- they are read and written under the `PendingOpens` mutex, not by this module
- `src/sidecar_job.rs` -- Windows job-object containment for the sidecar
- `src/uninstall_scrub.rs` -- The scrub the NSIS uninstaller hook invokes (Cowork entries, `cowork-meta.json`, firewall rules, start-at-login). Distinct from `src/cli/uninstall-scrub.ts`, which is the npm CLI's scrub (MCP entries + skill, plus Cowork entries under both Claude Desktop session roots) and is never invoked by NSIS.
- `src/win_app_mode.rs` -- Windows app-mode detection
- `src/win_chrome.rs` -- The Windows window frame: rounded corners and no outline (#984), and the frame proc that removes the native title bar rows tao leaves at the top

### stdio bridge (`src/stdio-bridge/`)

- `index.ts` -- The script the generated `tandem` MCP entry runs, bundled to `dist/stdio-bridge/` and shipped as a Tauri resource. It exists as its own tsup entry because the CLI bundle is deliberately *not* self-contained and so cannot run from a resource dir with no `node_modules`. The runtime itself stays in `src/cli/mcp-stdio.ts` so the two cannot drift. When the bundle is missing, `apply.ts` falls back to a bare `npx` entry — silently, behind a `log::warn!`.

### Shared (`src/shared/`)

- `types.ts` -- TypeScript interfaces shared between server and client (includes `editedAt` on Annotation, `ConnectionStatus` enum, `TandemNotification`)
- `constants.ts` -- Colors, annotation types, defaults, ports, the openable extensions (`SUPPORTED_EXTENSIONS`), the ship-dark literal (`LAN_BIND_ENABLED`)
- `offsets.ts` -- Flat-text format contract: `headingPrefixLength`, `FLAT_SEPARATOR`
- `positions/` -- Shared position types: `RangeValidation`, `AnchoredRangeResult`, `PmRangeResult`, `ElementPosition`

### Scripts & Config

- `scripts/ci/stdio-smoke.mjs` -- CI smoke test: spawns real HTTP server + stdio proxy, sends MCP initialize → tools/list, asserts ≥20 tools registered. Self-contained ESM with cleanup watchdogs.
- `tsup.config.ts` -- Four-entry tsup build (server, CLI, channel, stdio-bridge). Server entry injects `__MCP_SDK_VERSION__` at build time. `selfContained` config for Tauri bundles (no node_modules).

### Claude Code Automation (`.claude/`)

- `.claude/settings.json` -- Hook wiring: PreToolUse (block) and PostToolUse (warn) matchers
- `.claude/hooks/` -- 19 shell scripts plus one `.mjs` helper, enforcing Critical Rules, type-checking, formatting, test running, and the workflow nudges. Inventory and semantics: [`.claude/hooks/README.md`](../.claude/hooks/README.md)
- `.claude/agents/` -- specialized reviewers (annotation-model, svelte-migration, crdt, security, license) plus the `/diverge` generator (run once per frame) and its critic
- `.claude/skills/` -- Seven Tandem-specific project skills (changelog, dev-server, e2e, e2e-debug, release, screenshots, ui-inspector). Other entries resolving under this path at runtime are user-level or plugin skills, not part of this repo's set.

## Related

- [Internals map](maps/internals.md): this doc's sections next to the coordinate-system notes and the ADRs grouped by topic.
- [MCP tool reference](mcp-tools.md): what each tool, HTTP route and channel route takes and returns.
- [Decisions](decisions.md): why the layers, transports and annotation model are shaped this way.
- [Gotchas](gotchas.md): the silent-failure rules for each area described here.
- [Security](security.md): the network posture and what guards each route.
- [Lessons learned](lessons-learned.md): the incidents behind several of these designs.
- [Glossary](glossary.md): Y.Doc, flat offsets, origin tags and the other shared terms.
