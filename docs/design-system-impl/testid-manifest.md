---
tags: [audience/contributor, topic/design-system, topic/testing]
aliases: [Test-selector manifest, testid manifest, data-testid]
---

# Test-Selector Manifest

[Home](../README.md) › [Contributing](../maps/contributing.md)

> **Status: live orientation copy, not the contract.** The contract is
> `tests/design-system-impl/__snapshots__/testid-set.snap.txt`, which
> `tests/design-system-impl/testid-coverage.test.ts` regenerates from
> `src/client/` (CLAUDE.md Critical Rule 7). This file is a hand-kept convenience
> copy that no test reads, so it can drift: when the two disagree, the snapshot
> wins. First captured 2026-05-21 on the `feat/design-system-impl` umbrella
> branch; **last reconciled against the snapshot on 2026-10-20.**

## Contract

1. **No removals.** Tests across `tests/client/`, `tests/e2e/`, and downstream
   Playwright suites depend on these selectors. If a sub-PR renames a testid,
   every test referencing the old name fails — fix at the test side first,
   then update the selector + snapshot in one commit. A removal is a change
   to the snapshot, reviewed in its diff; the deliberate ones are recorded
   in the families below so the history survives.
2. **Additions are fine** but the snapshot must be regenerated (`npx vitest
   run tests/design-system-impl/testid-coverage.test.ts -u`) and committed in
   the same PR so the diff is reviewable.
3. **Wrapper-prop passthroughs** (e.g. `ToolbarButton`, `ChipGroup`,
   `CollapsibleSection`, `App.svelte#resizeHandle`) accept a testid prop and
   the literal value lives at the call site. The snapshot captures both the
   wrapper's templated form and the call sites' literal strings. `ChipGroup`
   (#798 A15) is fully templated. Its root (`{groupTestId}`) is a
   bare-identifier passthrough, which the scan filters out, so only the
   per-chip form (`{groupTestId}-{value}`) reaches the snapshot, as the
   wildcard-pair line `{*}-{*}`. The concrete filter chip testids are
   documented in the Filters bullet below rather than captured literally by
   the scan.

## Enforcement

`tests/design-system-impl/testid-coverage.test.ts`:

- Walks `src/client/**/*.{svelte,ts,tsx,css}`
- Extracts every `data-testid=` attribute value via a single-line bracket-balanced parser (no greedy regex; one value per attribute)
- Normalises Svelte `{expr}` and JS `${expr}` to the literal `{*}` so the snapshot is stable across local variable renames
- Resolves a small lookup of known testid constants (currently `ERROR_BOUNDARY_RECOVER_BTN_TESTID` / `ERROR_BOUNDARY_RELOAD_BTN_TESTID` → `error-boundary-recover-btn` / `error-boundary-reload-btn`) — add new entries to `CONSTANT_RESOLUTIONS` when a new constant ships
- Filters out bare-identifier wrapper passthroughs (e.g. `{testId}`) because the literal selector arrives via the call site
- A second pass (#1709) scans `el.dataset.testid = "..."` assignments the same way — the imperative-DOM sites the attribute scan structurally cannot see (they never write the literal string `data-testid=`) — with the same quoted-literal/bare-identifier split
- Sorts the unique set and asserts against
  `tests/design-system-impl/__snapshots__/testid-set.snap.txt`

When the test fails, the diff in `testid-set.snap.txt` shows exactly which
selectors were added or removed and reviewers gate on the change.

## Known gaps

- **Synthesized selectors from snippets.** `App.svelte#resizeHandle` snippet
  produces `left-panel-resize-handle`, `right-panel-resize-handle`, and
  `panel-resize-handle` (overridden via the snippet's `testId` arg) but the
  extractor only sees the template form `testId ?? \`{*}-panel-resize-handle\``
  in the snapshot. Renaming the snippet's literal `${side}-panel-resize-handle`
  template would still trigger a diff (the snapshot line changes), but
  renaming a call-site `testId="panel-resize-handle"` argument would slip
  past this gate — the corresponding E2E test would still fail loudly.
- **Constants other than the two error-boundary ones** are not auto-resolved.
  If you add a new testid constant module, also add it to
  `CONSTANT_RESOLUTIONS` so the snapshot shows the literal selector instead
  of the identifier.
- **Conditional expressions land verbatim.** `App.svelte`'s two rail shells
  set their testid with a ternary (`rail-float-left` / `rail-float-right`, or
  `undefined` when not floating), and the scan records each as a raw
  expression line rather than a selector. Renaming either string still diffs
  the snapshot, but the snapshot line is not a selector you can copy.
- **`LinkEditor`'s `testIdPrefix`.** `editor/toolbar/LinkEditor.svelte` builds
  its three ids from a prefix prop, so the snapshot only holds the wildcard
  lines `{*}-input`, `{*}-submit` and `{*}-cancel`. Those cover both call
  sites: the formatting bar's default `toolbar-link` and the editor's own
  `context-link` (`Editor.svelte`). Renaming a call site's prefix slips past
  the snapshot.

## Selector families (orientation guide)

Groupings below are for quick mental mapping — they are **not** the source of
truth. The committed snapshot file is. Every entry here resolves to one or
more lines in `__snapshots__/testid-set.snap.txt`.

### Editor chrome
- `editor-root` — top-level editor mount point
- `editor-scroll-container` — the editor's scroller (`.editor-scroll` in
  `App.svelte`)
- `editor-stage` — Phase 3.5 grid-stage container (content track + per-side
  margin tracks); the margin-annotation positioning layer (`marginLayerEl`)
- `editor-scroll-pill`, `editor-scroll-pill-thumb` — the proximity-faded scroll
  thumb overlaying the scroller's right edge. The track is always mounted and
  `pointer-events: none`; only the thumb is interactive, and only while its
  opacity clears `HIT_TEST_MIN_OPACITY`. Gated on the `scrollPill` setting and
  hidden in source view, so an E2E selector must assert on the thumb's
  `display`, not merely on the track's presence
- `title-bar`, `titlebar-brand-menu`, `titlebar-brand-menu-popover`,
  `titlebar-default-model`, `titlebar-update-available-dot`,
  `brand-menu-{settings,shortcuts,theme-{*}}`
- `formatting-bar-wrap` (the fixed, centred outer wrapper in
  `shell/FormattingBar.svelte`), `formatting-bar`, `formatting-bar-track` (#1302 — the control track that
  carries the `overflow-x: clip / overflow-y: visible` axis split; the
  truncation test targets it by testid rather than by DOM position),
  `toolbar-link-{input,submit,cancel}` and the editor's own link editor
  `context-link-{input,submit,cancel}` (both from `LinkEditor`'s prefix prop —
  see Known gaps),
  `toolbar-highlight-color-{toggle,{*}}`, `color-picker-close`,
  `formatbar-hide-btn` (1.11 — hides the optional bar; the popup mirrors its controls)
- Decorations split button (1.13) — lives in the formatting bar (subsumes the
  standalone authorship toggle; `formatbar-authorship-toggle` removed):
  `decorations-menu`, `decorations-mute-toggle`, `decorations-menu-caret`,
  `decorations-row-{authorship,comments,highlights,notes}`,
  `decorations-settings-link`
- Display menu (#1705, #1706) — lives in the formatting bar and is mirrored in
  the selection popup's format row; quick home for the text-size and
  reading-measure presets: `display-menu-trigger`, `display-menu`,
  `display-menu-text-size-{*}`, `display-menu-measure-{*}`
- `mode-{toggle,solo-btn,tandem-btn}`
- `math-drawn`, `math-preview` — imperative, set via `root.dataset.testid` in
  `math-view.ts`: a drawn formula, and the drawing under a block being edited
- `slash-command-menu` — imperative, set via `el.dataset.testid` in
  `editor/slash-menu/extension.ts`, not a template attribute
- `heading-chevron` — imperative, set via `el.dataset.testid` in
  `editor/extensions/heading-collapse.ts`; backs 7 Playwright locators in
  `tests/e2e/heading-collapse.spec.ts`

### Properties list (front matter)

- `properties-panel`, `properties-toggle`, `properties-as-text`, `properties-why-text`
- `property-row`, `property-name`, `property-value`, `property-problem`, `property-remove`
- `property-item`, `property-item-add`, `property-item-remove` (chips of a list)
- `property-add`, and its form: `property-add-form`, `property-add-kind`, `property-add-name`,
  `property-add-problem`, `property-add-submit`, `property-add-cancel`
  (`src/client/editor/properties/`)

### Selection popup (audience-first, ADR-027)
- `popup-{annotate-btn,annotation-input,note-submit,comment-submit,highlight-{*},show-formatbar-btn}`
- `popup-annotation-submit` — the composer's primary submit (note or comment,
  following the primary intent)
- `popup-highlight-none` — the leading "No highlight" swatch that clears a
  highlight in one click (A8)
- `popup-{format-row,annotate-row}` (A8 two-pill — the two `.pill-row` capsule containers)

### Find/Replace
- `direct-edits-bar`, `direct-edits-{previous,next,position,keep-all,put-back-all,label,before,blocked,outcome,undo,put-back,keep}`,
  `settings-review-direct-edits` (its switch in Settings)
- `find-replace-bar`, `find-{input,prev-btn,next-btn,close-btn,match-count}`,
  `find-replace-expand-btn` (opens the replace row)
- `find-scope-{pills,doc,tabs}`, `find-cross-doc-results`
- `find-{case,word,regex}-toggle`
- `replace-{input,btn,all-btn}`

### Source view
- `formatbar-source-toggle` — the formatting bar's switch into source view
- `source-view-container`, `source-view-textarea`,
  `source-view-{copy-btn,exit-btn}`, `source-view-error`,
  `source-view-annotation-warning` (its announcer, `source-view-live`, is
  under Live regions)

### Tabs strip & file open
- `tab-scroll-container`, `tab-{*}`, `tab-name-{*}`, `unsaved-indicator-{*}`
- `open-file-btn`, `file-open-{dialog,browse,error}`, `recent-files-list`,
  `recent-file-{*}`, `clear-recent-files`. The dialog's path field, submit
  button and upload drop zone are gone, and with them `file-path-input`,
  `file-open-submit` and `file-upload-zone`; the dialog now opens files
  through `file-open-browse`.
- `file-open-path-{input,submit}` (#1895): the browser build's (non-Tauri)
  typed-path field in the same dialog, which opens a real on-disk file through
  `/api/open`. Distinct from the retired `file-path-input`/`file-open-submit`,
  which stay retired.
- New-tab launcher (a7, sub-PR 1.9b): `new-tab-search`, `new-tab-recent-{*}`,
  `new-tab-browse`, `new-tab-reopen-closed`, `new-tab-empty`, `new-tab-no-match`
  (the primary action keeps `palette-item-new-scratchpad`)
- Document ownership (#2358 PR 5b, ownership design §10.2; nothing renders
  while ownership ships dark, since a dark server publishes no owner fields):
  `tab-owner-badge` (the owner mark at a tab pill's left edge, shown only
  when it says something; `data-kind` names its glyph, `data-stale` /
  `data-hint` carry the published state, #2665), its popover
  `tab-owner-menu`, and in it `tab-owner-release`, `tab-owner-assign-{*}`
  (keyed by the session's label), `tab-owner-start` and `tab-owner-error`
  (visible, `aria-hidden`); the strip's always-mounted `tab-owner-announcer`
  speaks a refusal (#1431, #2489)

### Saved sessions (file-open dialog)
- `sessions-section`, `sessions-toggle` (the disclosure),
  `sessions-{loading,empty,error}`, `session-row`, `session-reopen`
- Saved-session delete confirms (#1773): `session-delete-{confirm,cancel}` and
  `sessions-clear-all-{confirm,cancel}` — each swaps its row's contents whole,
  so the arm (`session-delete` / `sessions-clear-all`) is absent while armed

### Status bar
- `status-word-count`, `save-indicator` ("Saving..."), `saved-indicator` (the
  saved label that replaces it)
- `status-held-count` — the amber "N held" pill shown while items are held in
  Solo mode (the manifest used to call it `sb-held`; no such id ships)
- `status-ai-indicator` (the AI pill; actionable when it carries a call to
  action), `status-ai-session-count` (its session-count suffix)
- `status-tandem-claude-down`, `status-tandem-claude-down-dismiss` — Tandem's
  own Claude has tripped while another session keeps the AI pill alive
- `claude-working-indicator` — the "Claude is {verb}…" pill (#651), only during
  a live session
- `user-name-input` removed — the display-name editor was pulled out of the status pill (its default value "You" rendered as a duplicated "You: You"); name editing lives in Settings → General (`settings-modal-display-name`).

### Working-folder drift (status bar, #1282)
- `cwd-drift` (wrapper), `cwd-drift-pill` (the menu trigger), and its three
  menu rows `cwd-drift-{relaunch,dismiss,opt-out}`. `relaunch` opens the
  relaunch-in-this-folder flow, which confirms before acting.

### Annotations (5-card audience-first split, ADR-027 / Conflict #8)
- Dispatch + chrome: `annotation-card-{*}`,
  `annotation-snippet-{*}`, `annotation-list-scroll-container`,
  `annotation-private-pill`, `annotation-author-dot-{*}` (the author dot in
  the shared card header; absent on imported records),
  `annotation-held-pill-{*}` (per-card "Held" pill while held in Solo mode),
  `annotation-waiting-pill-{*}` (per-card "Waiting" pill while chat is set to the
  local model),
  `annotation-unsaved-pill-{*}` (per-card "Not saved yet" pill until the server has it),
  `claude-typing-indicator-{*}` (#651 — three-dot presence while Claude's tool
  targets this card)
- Actions: `accept-btn-{*}`, `dismiss-btn-{*}`, `archive-btn-{*}`,
  `remove-btn-{*}`, `send-to-claude-btn-{*}`, `undo-btn`,
  `accept-blocked-{*}` (#1632 — the reason beside a disabled Accept whose
  suggestion's target text is gone)
- Edit form: `edit-btn-{*}`, `edit-{newtext,reason,text}-{*}`,
  `edit-{save,cancel}-btn-{*}`
- Replies + threads: `reply-{btn,input,send-btn,cancel-btn}-{*}`,
  `reply-toggle-{*}` (A13 disclosure), `reply-unseen-{*}` (the toggle's "N new"
  for an unseen Claude answer on a user's comment, #2360), `comment-thread`, `reply-{*}`,
  `reply-import-byline-{*}` (Word reviewer byline on imported note replies, #1000),
  `reply-suggestion-{*}` and `accept-reply-btn-{*}` (a reply's suggested text
  on a comment thread, and its Accept button while the parent is pending),
  `reply-suggestion-view-{*}` (switches that text to its word-by-word changes, #2062).
  (`reply-thread-expand-{*}` + `reply-thread-overlay*` retired with the
  portaled overlay — A13 #798, Bryan decision 2026-06-01.)
- Suggestion + import variants: `suggestion-diff-{*}`,
  `suggestion-original-truncated-{*}` (the original was stored cut at 200
  characters, so the comparison is partial),
  `annotation-import-byline-{*}`, `annotation-select-checkbox-{*}`, `annotation-pick-checkbox-{*}`
- Margin column: `margin-column-{*}`, `margin-bubble-{*}`, `margin-anchor-dot`
  (the leader line's anchor dot),
  `margin-leaders-{*}`, `margin-pin-btn-{*}` (pin a crowd-minimized card open;
  lives on the bubble wrapper, not in the card header, so it never appears in
  the side rail)
- Batch + bulk: `batch-promote-{bar,count,clear,confirm,commit,cancel}`,
  `bulk-{confirm,cancel,accept,dismiss}-btn`, and select mode (#989)
  `bulk-{select,select-done,accept-selected,dismiss-selected}-btn`,
  `bulk-select-all`, `bulk-selected-count`. Since #1444 the batch promote is
  two-step, and `batch-promote-confirm` names the button that **requests** the
  confirm while `batch-promote-commit` is the one that performs it — the name
  drifted from the meaning, and it was kept anyway because this set may gain a
  selector but never lose one.
- Sort: `annotation-sort-toggle` (position ↔ chronological, #1056)
- Filters: `filter-bar-toggle`, `clear-filters-btn`; chip groups (#798 A15,
  `ChipGroup`) — roots `filter-{type,author,status}`; per-chip
  `filter-type-{all,highlight,comment,note,with-replacement}`,
  `filter-author-{all,claude,user,import}`,
  `filter-status-{all,pending,accepted,dismissed}` (replaced the `FilterSelect`
  `<select>`s; e2e drives them with `.click()`, not `.selectOption()`)

### Side panels & rails
- `left-outline-rail`, `annotations-tab`, `chat-tab`
- `rail-float-left`, `rail-float-right` — the rail shells while floating (the
  right one also while the chat reveal is open); set by a ternary, so the
  snapshot holds the raw expression (see Known gaps)
- `store-readonly-banner` (SidePanel's annotation-store lock banner),
  `store-readonly-reclaim`, `store-readonly-reclaim-error`,
  `store-readonly-dismiss`. The `held-banner` this list used to name does not
  ship; held items surface as `status-held-count` and the per-card
  `annotation-held-pill-{*}`.
- `context-menu`, `context-submenu`, `context-menu-edit-{*}`,
  `context-menu-item-{*}` (the themed right-click menus, #1370)
- `peek-strip-{*}`, `peek-dot-{*}` (one dot per annotation in the collapsed
  rail's peek strip), `panel-edge-collapse-{*}` (resize-handle selectors
  synthesized — see Known gaps)

### Chat panel
- `chat-panel`, `chat-composer-input`, `chat-send-btn`, `clear-chat-btn`
- `chat-messages` — the scrolling message list; auto-scroll scrolls this element
  and no ancestor (`.rail-full-right` must stay at `scrollTop` 0)
- Per message: `chat-author-{*}`, `chat-anchor-quote-{*}` (the quoted anchor;
  clicking scrolls the editor to it)
- `chat-pickup-status` (the visible "waiting / picked up" row, `data-pickup`
  carries the kind) and `chat-pickup-live` (the persistent live region that
  announces it and the rows below). With `BYO_MODELS_ENABLED` on (#1123 part B)
  `data-pickup` can also be `local-interrupted`, `local-working`,
  `local-stopped` or `local-sent`
- `chat-notice-{*}` — a notice row (a Tandem line, not a reply; #1123 part B,
  `data-notice` carries its kind), and `chat-notice-live` (its own persistent
  live region)
- `chat-tandem-claude-toggle` — Start / Turn off for Tandem's Claude in the chat panel header (#2195; `data-action` is `start` or `turn-off`)
- `chat-tandem-claude-take-back` — below the header, while its control is Start and ownership is on: the documents a Start would take back (#2358 PR 5b, ownership design §10.2)
- `chat-tandem-claude-resuming` — "Claude is resuming…" / "Starting Tandem's Claude…" row for a chat that is starting a stopped Tandem's Claude (#2196; `data-verb` is `resuming` or `starting`); replaces the pickup row
- `chat-tandem-claude-resume-failed` — the same row once the start failed or never began (#2196; `data-remedy` is the `AiChip` it offers)
- `chat-tandem-claude-resume-remedy` — that row's remedy button
- `chat-tandem-claude-resume-take-back` — beside that remedy, when it is Start and ownership is on: the documents a Start would take back (#2358 PR 5b, ownership design §10.2)
- `chat-greeting-late` — "Tandem's Claude hasn't said hello" note, when the one-time greeting did not reach the chat (#2197; `data-action` is `relaunch` or the stopped launcher's `AiChip`); below the resume row, replaces the pickup row
- `chat-greeting-late-action` — that note's button
- `chat-greeting-late-take-back` — beside that button, when it is Start and ownership is on: the documents a Start would take back (#2358 PR 5b)
- `chat-claude-code-offer` — offer to set up Tandem's own Claude (#2199), with
  `chat-claude-code-offer-setup` (opens the wizard at its offer) and
  `chat-claude-code-offer-dismiss` ("Not now", until the next server launch); only when the
  launcher has no Claude Code setup and nothing is pushed to, on an empty chat or a message waiting
  past the stall threshold
- `chat-owner-line` — who answers a message sent now (#2358 PR 5b, ownership
  design §10.2; `data-kind` is `to` or `none`), with `chat-owner-line-action`
  (Start or Open Settings, `data-remedy`) when no AI will answer, or Start when
  a chat message is stale and Start can help (#2358 PR 5e); nothing while
  ownership ships dark
- `chat-message-owner-{*}` — the control line under an unanswered user message,
  keyed by message id (#2358 PR 5e, ownership design §10.2): who holds it, with
  `chat-message-owner-release-{*}` (Release, saying where it goes) and
  `chat-message-owner-assign-{*}` ("Assign…", which opens `chat-message-owner-menu`
  listing `chat-message-owner-choice-{*}`, keyed by the session's label), and
  `chat-message-owner-error-{*}` for a refusal (visible only; spoken by
  `chat-message-owner-announcer`, the chat panel's always-mounted announcer,
  mounted from the first published facts); nothing while ownership ships dark

### Banners
- `banner-stack` — the measured wrapper around the five top-of-shell banners
  (server-restart strip, pending-update, updater, connection, license). Its bottom
  edge is published as `--tandem-banner-stack-bottom` so the fixed formatting-bar
  pill clears it; the selector is the hook the geometry E2E uses to inject a probe.
- `connection-banner`, `connection-banner-retry`
- `updater-banner`, `updater-banner-{install,dismiss,visible}`
- `pending-update-banner-live`, `pending-update-banner`,
  `pending-update-banner-{check,dismiss}` (#1118 — "your update may not have
  completed"). `pending-update-banner-live` is the **persistent** live-region host
  and is present even when the banner is not: a live region created in the same
  commit as its content is commonly never announced (#1431). Do not fold it inside
  the `{#if}`; `tests/client/pending-update-banner.test.ts` pins that.
- `review-only-banner`, `review-only-dismiss`,
  `convert-to-markdown-btn`
- `fidelity-report-banner`, `fidelity-report-details-toggle`,
  `fidelity-report-details`, `fidelity-report-import-losses`,
  `fidelity-report-export-downgrades`, `fidelity-report-integrity-warnings`,
  `fidelity-report-save-anyway` (save a document whose pictures could not be
  imported, after the loss is stated) (#1145 — `.docx` honesty notice; `.docx`
  ships dark, ADR-053)
- `external-conflict-banner`, `external-conflict-keep-btn`,
  `external-conflict-reload-btn` (#1069 — keep-vs-reload after an external
  write; every format since #1238), `external-conflict-reload-anyway-btn`
  (ADR-057 PR 3 — shown only after Reload was refused because the unsaved
  edits could not be kept)
- `make-editable-btn` (#1590 — beside the "Review Only" pill; absent when there is no way to edit)
- `read-only-file-banner`, `read-only-file-overwrite-btn` (absent on Windows),
  `read-only-file-dismiss-btn`, `read-only-file-live` (#2273 — ask before
  overwriting a file that is read-only on disk)
- `kept-edits-banner`, `kept-edits-banner-view`, `kept-edits-banner-dismiss`,
  `kept-edits-live` (ADR-057 PR 2 — Claude kept this document's unsaved edits)
- `version-history-modal`, `version-history-close`, `version-history-row`,
  `version-history-restore`, `version-history-confirm`, `version-history-cancel`,
  `version-history-row-error`, `version-history-restore-anyway`,
  `version-history-error`, `version-history-retry`, `version-history-empty`,
  `version-history-live` (ADR-057 PR 2 — every backup of a document, restorable by name),
  `version-history-compare`, `version-history-compare-view`, `version-history-compare-back`
  (PR 4 — compare a backup with the document now)
- `comments-export-open` (annotations panel header), `comments-export-modal`,
  `comments-export-close`, `comments-export-notes`, `comments-export-highlights`,
  `comments-export-resolved`, `comments-export-preview`, `comments-export-empty`,
  `comments-export-nothing-selected`, `comments-export-copy`, `comments-export-save`,
  `comments-export-status`, `comments-export-live` (Export comments)
- `diff-view`, `diff-line` (`data-kind` add/remove/same/gap), `diff-none`, `diff-truncated`,
  `diff-too-large`, `diff-more`, `compare-modal`, `compare-close`, `compare-error`, `compare-refresh`, `compare-live`, `diff-md-note`,
  `external-conflict-compare-btn` (ADR-057 PR 4 — the compare view)
- `wake-stall-banner` (Track D-5 — "Your AI hasn't picked this up for N
  minutes"). No dismiss selector, deliberately: like `fidelity-report-banner`
  it is a projection of live state rather than an event, so it erases itself
  when `/health` reports a poll and has nothing to acknowledge.

### Modals & dialogs
- `help-modal`, `help-modal-close`, `help-modal-content` (its focusable
  scroll region)
- `error-boundary-{recover,reload}-btn` (resolved from constants)
- `command-palette{,-scrim}`, `palette-{input,empty}`, `palette-item-{*}`,
  `palette-item-new-scratchpad`, `palette-item-detail-{*}` (a command's second line; #2358 PR 5b: `launcher-start`'s take-back sentence while ownership is on)
- `onboarding-tutorial` (the checklist strip), `tutorial-dismiss-btn` (its ×), `tutorial-next-btn` (the Done button, shown once every item is ticked — #1711), `tutorial-item-{review,ask,edit}` (each with `data-done`)

### Settings — popover (REMOVED 2026-07-21 — consolidated into the modal below; testids deleted)
- `settings-popover`, `settings-content`, `settings-sidebar-{version,footer}`,
  `settings-mcp-status`, `settings-display-name`, `settings-shortcuts-list`
- `default-mode-{tandem,solo}-btn`, `solo-rail-hidden-toggle`,
  `dwell-time-slider`, `selection-toolbar-toggle`,
  `margin-view-toggle`, `cowork-settings-suspense-fallback`
- `view-{changelog,documentation}-btn`, `changelog-error`,
  `report-bug-link`, `app-info-footer`

### Settings — modal (Wave 9 + responsive)
- `settings-modal{,-scrim,-content,-close-btn,-narrow-hamburger}`
- `settings-search-{input,clear,results,result,none,announcer}` — "Find a
  setting" in the top bar; each result carries its section id in `data-section`
- `settings-readonly-banner` — forward-compat read-only notice
  (`SettingsReadonlyBanner.svelte`), rendered between the modal's header and
  its scroll body when `settings._readOnly` is set (the modal is its only
  host since the popover was removed). Distinct from `store-readonly-banner`
  (SidePanel's annotation-store lock banner).
- `settings-modal-sidebar-{version,footer}`,
  `settings-modal-mcp-status`, `settings-modal-tab-{*}`,
  `settings-modal-display-name`, `settings-modal-shortcuts-list`,
  `settings-modal-tandem-claude{,-disclosure,-load-error,-readonly,-unreadable,-absent,-save-error,-idle-minutes,-idle-error}`,
  `settings-modal-tandem-claude-start-{*}`, `settings-modal-tandem-claude-lifetime-{*}` (#2195),
  `settings-modal-app-info-footer`
- Multi-session ownership only (#2358 PR 3b-2e1, ships dark; never rendered while
  `OWNERSHIP_ENABLED` is off): `settings-modal-tandem-claude-bind-failed` — "Tandem's Claude
  couldn't connect its Tandem tools", with no Start; `settings-modal-tandem-claude-bound-transports`
  — the list of connections bound to the running Claude's run, one
  `settings-modal-tandem-claude-bound-transport` row each (`data-kind` is `bridge` or
  `direct-http`)
- `settings-modal-tandem-claude-access-denied` — Tandem's Claude is running and its last API
  error was a 403, an access error and not a sign-in one, with no button (driven by the
  loopback-only `accessDenied` on `GET /api/launcher/status`; Bryan, 2026-11-27, "401 only
  signs out (Recommended)")
- `settings-modal-solo-rail-hidden-toggle`,
  `settings-modal-dwell-time-slider`,
  `settings-modal-selection-toolbar-toggle`,
  `settings-modal-margin-view-toggle` + `settings-modal-margin-view-hint` (on
  Panels & annotations, inside `settings-margin-annotations`),
  `settings-modal-margin-hide-with-panel-{toggle,hint}` (hide both margins while the
  right panel is pinned open; greyed while margin view is off),
  `settings-modal-cowork-suspense-fallback`,
  `settings-modal-open-integration-wizard`,
  `settings-modal-working-directory-ignored` (#1822 item 4a — the last launch
  could not use the saved folder, outside home or no longer there, so it ran in
  home; shown only while the loaded folder is the one refused, driven by the
  loopback-only `workingDirectoryIgnored` on `GET /api/launcher/status`),
  `settings-modal-push-routes`, `settings-modal-push-routes-shim` (#1432 — the
  persistent "Real-time updates" section; the `-shim` paragraph is route three,
  whose two arms are the honesty-critical copy),
  `settings-modal-view-{changelog,documentation}-btn`,
  `settings-modal-changelog-error`, `settings-modal-report-bug-link`,
  `settings-modal-view-license-btn`, `settings-modal-license-error` (the
  License page's "Read license terms"; rendered only when `/api/info`'s `licensePath` has
  an openable extension, i.e. the desktop bundle's `LICENSE.txt`), and
  `license-terms-path` (every other install: the file's path instead)
- `settings-link-{*}` — a link from one section to another; the id ends with the
  target's section id (`src/client/settings/destinations.ts`)
- `settings-marks-muted` — the note that the eye button is hiding every mark
- `settings-modal-sync-announcer` — the live region for the sync status
- `settings-modal-working-directory-unready` — what the Tandem's Claude, Claude
  working folder and Real-time updates sections say when a link asked for one of
  them and Claude Code isn't set up
- `settings-managed-agent-checking` — which assistant Tandem runs isn't known yet
- `settings-modal-working-directory-{leave,keep,discard}` — the question asked
  before leaving the page with an unsaved Claude folder, and its two buttons;
  `settings-modal-working-directory-saving` is its live region
- `network-http-port` — the port under Server → Connection details
- Help & about page: `settings-modal-copy-diagnostics-btn`,
  `settings-modal-open-log-folder-btn`, `settings-modal-replay-tutorial-btn`,
  `settings-modal-replay-error`
- AI Assistant page: `settings-modal-connect-ai-callout`,
  `settings-modal-connect-ai-btn`, and the
  working-directory block
  `settings-modal-working-directory{,-input,-pick,-reset,-save,-load-error}`
- `claude-code-ai-off-hint` — Settings → AI Assistant's one-line "AI features are
  off" notice (#1521); rendered only while the licence refuses the AI

### Settings — Notifications page (#2168)
- `notifications-enable-toggle`, `notifications-content-select`,
  `notifications-flash-toggle`, `notifications-sound-select`,
  `notifications-sound-preview`, `notifications-sound-error`, `notifications-sound-hint`, `notifications-volume-slider`,
  `notifications-test-button`
- `notifications-permission-status` — the platform line (desktop: managed by
  the OS; browser: granted / denied / unsupported / ask), and
  `notifications-allow-button`, rendered only while the browser permission is
  `"default"`
- `notifications-visible-toggle` — "I keep Tandem visible beside other apps"
  (`chatSeenWhenVisible`): a visible window counts as the one in use

### Settings — Appearance, Editor and Panels & annotations
Several ids keep an `appearance-` prefix from the page their control used to be
on. Ids never change when a control moves (Critical Rule 7).
- `theme-{*}-btn`, `default-tab-{chat,annotations}-btn`,
  `text-size-{*}-btn`, `accent-hue-slider`, `accent-hue-console-note`,
  `density-{*}-btn`, `reduce-motion-toggle`, `appearance-formatting-bar` (1.11),
  `appearance-uniform-tab-width`, `appearance-scroll-pill`,
  `appearance-rail-hover-reveal` (floating-rail hover reveal),
  `appearance-system-light-warm` (#993 — use Warm when System resolves to a
  light OS appearance; only while the theme is System)
- Decorations mirror group (1.13): `appearance-show-{authorship,comments,highlights,notes}`
  (interpolated via `{testid}`, so not in the testid-set snapshot; tracked here).
  Replaces the single `annotation-decorations-toggle` (#596 per-type split).

### Settings — General / Editor / Accessibility / Server
- `editor-measure-{*}` (Phase 3.5 Stage B reading-measure preset; one button per
  `narrow|comfortable|wide|full`, interpolated, so it lands as `editor-measure-{*}`
  in the snapshot. Replaced `editor-width-slider` when `editorWidthPercent` → `editorMeasure`.)
- `editor-font-{*}-btn`, `font-by-extension-section`,
  `font-by-extension-reset`, `font-by-extension-row-{*}`,
  `font-by-extension-{*}-{*}` (#1262)
- `appearance-show-raw-markdown` (#981, moved #1262 — testid keeps its
  historical `appearance-` prefix; Critical Rule 7 forbids renaming it)
- `editor-source-line-wrap` (#1738 — source-view line wrap; the label wrapper,
  descend to its `<input>`)
- `editor-show-soft-breaks` (line ends inside a Markdown paragraph; the label
  wrapper, descend to its `<input>`)
- `editor-spellcheck-toggle`, `editor-smart-typography`
- `settings-default-save-folder{,-input,-pick,-reset}` (the default folder,
  on General)
- `high-contrast-toggle`, `annotation-patterns-toggle`
- `network-{restart-sidecar,degraded-delay-slider,retry-strategy}`
- `network-autostart-{toggle,error}` (#1236 — start at login; desktop only)

### Settings — Shortcuts page
- `shortcuts-reset-all`; per shortcut (`ShortcutEditorList.svelte`)
  `shortcut-row-{*}`, `shortcut-edit-{*}`, `shortcut-recording-{*}`,
  `shortcut-reset-{*}`, `shortcut-conflict-{*}`
- `settings-modal-shortcuts-list` (listed under the modal above)

### Settings — Models & chat page
These render from v0.32.0 (`BYO_MODELS_ENABLED`, ADR-039); with the flag false
the Models & chat page is filtered out of Settings entirely.
- `models-{empty-state,loading,load-error,reload-btn,save-error}`. The three
  `models-legacy-migration-*` / `models-legacy-migrate-btn` ids this list used
  to name no longer ship.
- `model-{row,default,toggle,edit-btn,delete-confirm,delete-cancel,delete-btn}-{*}`,
  `model-add-btn`
- An old cloud entry's row (#1123, cloud providers hidden): `model-unavailable-{*}`
  (its "This provider can't be used in Tandem." line)
- Local-model editing opt-in (#1123): `local-model-editing-{section,toggle,loading,load-error,retry,force-off,force-off-pending,error}`
- Who answers your chat (#1123 part B): `chat-answerer-{section,claude,local,status,loading,load-error,retry,use-claude,set-claude-done,refused,unavailable,error}` (`chat-answerer-{claude,local}` are the two radios)
- Not Tandem's own window (#2404): `models-own-window-notice` (the one visible message at the top of the tab) and `models-own-window-live` (its always-mounted screen-reader announcer)
- Edit modal: `model-edit-{modal,cancel,provider,provider-note,displayname,modelid,apikey,apikey-replace-btn,endpoint,endpoint-hint,endpoint-lan-notice,error,save,save-reason}`
  (`apikey` and `apikey-replace-btn` are kept but unreachable while cloud providers
  are hidden; `provider-note` is now the unavailable window's sentence). An old
  cloud entry's window: `model-edit-unavailable-{provider,close}`
- First-run picker: `first-run-{model-modal,providers,provider-{*},displayname,modelid,modelid-hint,apikey,endpoint,endpoint-hint,endpoint-lan-notice,error,save,save-reason,skip,skip-secondary}`

### Integration wizard (unified onboarding wizard)
The wizard shipped as a detection-led single screen (MAIN view) + a Cowork
opt-in sub-view, NOT the 6-step `pick→secrets→review→saving` flow the original
manifest anticipated. The phantom step/continue/save testids below never
shipped and were removed:
- `integration-wizard{,-close,-keychain-fallback,-advanced}`
- Nothing detected: `integration-wizard-empty`, with the install path
  `integration-wizard-install-{claude,error,success}` (`success` is the
  "installed, open a new terminal" note)
- `integration-wizard-reopen-hint` — where the way back to the wizard is,
  shown before the user closes it (#1022)
- MCP connect machine: `integration-wizard-step-{detect,applying,done,error,verifying}`,
  `integration-wizard-{connect-btn,check-again,done-close,done-retry,error-retry}`
- Detected installs: `integration-wizard-card-{*}`, `integration-wizard-pick-{*}`,
  `integration-wizard-secret-{input,submit}-{*}`,
  `integration-wizard-apply-result-{*}`
- Post-apply reachability (#1174): `integration-wizard-reachability-{*}`,
  `integration-wizard-whats-next`
- Tandem's own Claude after the apply (#2197): `integration-wizard-tandem-claude` — only when a
  claude-code entry was written and the server answered what it did about it
- The v1.0 walkthrough (#2198): `integration-wizard-walkthrough-intro`,
  `integration-wizard-keep-setup` ("Keep this setup", or "Continue without connecting" with nothing
  set up), `integration-wizard-keep-error`, `integration-wizard-start-mode` (wraps the start
  choice, whose radios keep their `settings-modal-tandem-claude-start-*` ids) — only while the
  walkthrough is owed
- The Claude Code offer for a Claude Desktop setup (#2199):
  `integration-wizard-claude-code-offer` (carries `data-offer-phase` `offer` / `missing` /
  `installed` / `not-detected`) with
  `integration-wizard-claude-code-offer-{install,error,installed,recheck}` — `offer`
  beside a detected Claude Desktop with no Claude Code, `missing` beside a Claude Code card whose
  program is not installed, `not-detected` only when opened from the chat panel's offer (or after
  an install that left no card); `integration-wizard-check-sign-in` on the done screen, only while
  the launcher status says sign-in
- Start at login (#1463): `integration-wizard-autostart{,-toggle,-error}` — desktop only, and
  hidden entirely when the OS reports no tray, so absence is not a regression signal on its own.
- Per-target delivery honesty (#1299): `integration-wizard-push-support-{*}` —
  renders on a client Tandem structurally cannot notify (today Claude Desktop)
  with `data-push-support="none"`, and on OpenCode to say whether its wake plugin
  went in (`"wakes"` when it did, else `"none"`). Its ABSENCE is the assertion for
  every other row; no line promises delivery.
- CLI honesty: `integration-wizard-shim-warning` — renders in the connect step
  for ALL detection outcomes, unlike the empty-state-only install testids
- More integrations + Cowork sub-view: `integration-wizard-more`,
  `integration-wizard-cowork-{setup,step,back,error,explainer}`, plus the reused
  `cowork-enable-confirm-btn` / `cowork-vethernet-cidr`
- Subnet pre-flight (#1298): `integration-wizard-cowork-preflight-{blocked,retry-btn}`.
  This sub-view has no confirm step — its footer button fires the real enable —
  so the probe runs on entry to the view, and the retry button *replaces*
  `cowork-enable-confirm-btn` while blocked rather than sitting beside it.
- `integration-wizard-models-setup` — the "More integrations" row for a local
  model; rendered only when `BYO_MODELS_ENABLED` is true, so every release from
  v0.32.0 renders it; with the flag false a disabled "coming soon" row with no
  testid shows instead
- Plugin install (#1390): `integration-wizard-plugin{,-commands,-copy,-copy-status}`
  in the push-mode block (`integration-wizard-push-mode`, which carries
  `data-push-mode` `shim` / `no-shim`). **These four now live in `PushRoutesInfo.svelte`, not
  the wizard** (#1432) — the block was extracted so Settings → AI Assistant can
  render the same copy, and the ids kept their wizard-era names because Critical
  Rule 7 forbids removing a selector. The two hosts never show it at once: the
  wizard renders it only under `step === "done"`.
  `integration-wizard-settings-pointer` is the Done screen's gated pointer at
  that persistent home. Tandem shows these commands rather than running them
  (the reason is on `CLAUDE_PLUGIN_INSTALL_COMMANDS`), so `-commands` holds the
  text and `-copy` is the only affordance. `-copy-status` is the button's
  outcome, in its own live region rather than in the button label — a changed
  accessible name on an unfocused button announces nothing. Rendered once from
  a snippet ABOVE the registered/unregistered split rather than twice inside it
  — both branches carry it because neither one can omit it.

### Live regions (#1431)
Eleven regions that used to be written on the node their own `{#if}` created —
inserted together with their text, and so announced by nothing. Each selector
below names a region that is now mounted BEFORE its content and outlives it, so
the content's arrival is a mutation an AT can read. They are asserted in
`tests/client/live-regions*.test.ts`, which pins *empty first, then filled, same
node* — an assertion that the attribute merely exists proves nothing here.

- Host shape (wraps the `{#if}`, parent has no `gap`): `connection-banner-live`,
  `updater-banner-live`, `license-banner-live`, `wake-stall-live`,
  `review-only-live`, `find-replace-live`.
- Announcer shape (out-of-flow sr-only sibling, paired with `aria-hidden` on the
  visible message node): `external-conflict-live`, `source-view-live`,
  `integration-wizard-progress-live` (one region covering all three
  `loadingDots` call sites), and `fidelity-report-live-polite` /
  `fidelity-report-live-assertive` — two fixed-politeness regions replacing one
  node whose `role` was computed from state.

Deliberately NOT swept, with reasons in the #1431 PR: `panels/AnnotationCard`
and `status/StatusBar` (chattiness), `panels/SidePanel` (a `display: none`
ancestor takes any region there out of the a11y tree), and every `role="alert"`
site.

### Cowork modals & settings
- `cowork-onboarding-{step,confirm,error,enable-btn,enable-confirm-btn,enable-cancel-btn,skip-btn,learn-more-btn,learn-more-link}`
- Subnet pre-flight (#1298), on both surfaces that have a confirm step:
  `cowork-onboarding-preflight-{blocked,retry-btn}` and
  `cowork-preflight-{blocked,retry-btn}`. The retry button **replaces** the
  enable-confirm button while detection is known-failing, so a spec asserting
  `*-enable-confirm-btn` visible must first establish the probe did not block.
- Broken-probe line (#1436): `cowork-preflight-failed`,
  `cowork-onboarding-preflight-failed` and
  `integration-wizard-cowork-preflight-failed`. Distinct from `-blocked`
  because the two say opposite things: `-blocked` reports a detection failure
  we watched happen and so **replaces** Enable with a retry, while `-failed`
  reports that the check never ran and therefore leaves Enable exactly where it
  was — a spec asserting `*-preflight-failed` must find no `*-retry-btn`. The
  no-probe case renders neither — but note every surface that probes is already
  gated on `isTauriRuntime()` and `osSupported`, so in the shipped app that case
  is effectively unreachable and `-failed` is the arm a real session lands on.
  Absence of all three is still not evidence the probe passed.
- Pre-flight live regions (#1376): `cowork-preflight-live`,
  `cowork-onboarding-preflight-live` and `integration-wizard-cowork-preflight-live`.
  The `role="status"` wrapper, mounted for the life of the confirm (the wizard's
  for the life of the sub-view) so a hint arriving later is announced rather than
  inserted silently with its region. The `-blocked` testids sit INSIDE it, which
  is why they still come and go; the wrapper never does — `-failed` sits there
  for the same reason. The wizard's carries
  `display: contents` — its parent is a gapped flex column, so an empty box
  there would be a permanent gap; the other two parents are plain blocks.
  The remaining live regions that still had the pre-#1376 shape were swept in
  #1431 — see "Live regions (#1431)" below, which lists both the regions added
  and the sites deliberately left alone. Counts are deliberately not repeated
  here: sites and regions are not 1:1 (the wizard's three collapse to one,
  FidelityReportBanner's one expands to two), so a number in two places drifts.
- `cowork-admin-declined-{backdrop,modal,confirm-disable,error,status-error,disable-btn,disable-confirm-btn,disable-cancel-btn,retry-btn,learn-more-link}`
- `cowork-settings{,-loading,-unsupported,-undetected,-error}`,
  `cowork-toggle`, `cowork-toggle-checkbox`, `cowork-inline-toast`,
  `cowork-toggle-warnings` (degraded-success caveats from the last toggle — a
  `role="status"` block, deliberately not the `role="alert"` error banner, #1438),
  `cowork-explainer`,
  `cowork-enable-{confirm,confirm-btn,cancel-btn}`,
  `cowork-vethernet-cidr`,
  `cowork-reachability` (post-enable stdio-channel reachability verdict, #1174 gap #3),
  `cowork-lan-ip-override{,-checkbox}`,
  `cowork-{workspace-table,workspace-row-{*}-{*},workspace-report-{*}-{*},rescan-btn}`

### Outline & navigation
- `outline-panel`, `outline-search-input`, `outline-heading-{*}-{*}`

### Toasts & notifications
- `toast-container`, `toast-{*}`, `toast-count-{*}`, `toast-dismiss-{*}`,
  `toast-action-{*}` (a toast's action button; clicking it also dismisses),
  `toast-announcer-polite`, `toast-announcer-assertive` (the stack's two
  always-mounted screen-reader announcers, #2489)

### Activity center (1.10)
- `activity-pill`, `activity-tray`, `activity-empty`, `activity-clear-all`
- `activity-row-{*}`, `activity-dismiss-{*}`, `activity-action-{*}`

### Apply & collapsible primitives
- `apply-changes-btn`
- Collapsible passthrough: `testid ? \`{*}-toggle\` : undefined` (CollapsibleSection wrapper — actual selectors live at call sites)

### Empty states (3.11 D5)
- `empty-state-open-file` (state A primary), `empty-state-retry` + `empty-state-open-settings` (state C)
- State A AI-readiness CTA (#1268, keyed 1:1 off the `useAiReadiness` `chip` value — never re-derive from `lastError` in the view): `empty-state-connect-ai` (`aiChip: "connect"`), `empty-state-setup-claude` (`aiChip: "setup"` — keyed off `lastError === "cli-unusable"`, a filesystem probe the supervisor takes when the circuit breaker trips), `empty-state-setup-restart-anyway` (`aiChip: "setup"` secondary — the escape for a false-negative probe, so the branch is not a dead end), `empty-state-restart-claude` (`aiChip: "restart"` primary), `empty-state-start-fresh` (`aiChip: "restart"` secondary — irreversible, never the default handler), `empty-state-open-license-settings` (`aiChip: "ai-off"` — the licence refuses the AI, #1521; opens Settings → License), `empty-state-start-claude` (`aiChip: "start"` — Tandem's Claude in standby, #2195), `empty-state-sign-in-recheck` (`data-ai-chip="sign-in"` — Claude Code needs signing in; the button re-checks)

### Licensing gate (#1116, on since v1.0)
These render as an active gate from v1.0; the two `-dark-` hints are what the
License page shows on a pre-1.0 build, where the gate shipped dark.
- `license-trial-banner`, `license-trial-days`, `license-trial-buy`, `license-trial-beta` (trial countdown banner)
- `license-wall`, `license-wall-buy`, `license-wall-dismiss`, `license-wall-unverifiable` removed (#1521, D6): a keyless install refuses the AI, never the editor, so the restricted-mode overlay was retired. A deliberate Rule 7 contract change.
- `ai-off-notice` (the rail's "AI features are off" notice, #1521), `ai-off-notice-collapse` (its collapse toggle, persisted per browser), `ai-off-notice-settings-link` (opens Settings → License; the notice carries no purchase link)
- `license-activate-input`, `license-activate-error`, `license-activate-submit` (shared activation form)
- `license-settings-section`, `license-status-pill` (Settings → License),
  `license-status-live-region` (its `role="status"` host) with
  `license-status-unavailable` inside it, `license-unverifiable-warning`,
  `license-buy-link`, `license-beta-link`, `license-support-link`, and the dark-gate hints `license-gate-dark-hint` /
  `license-dark-installed-hint`
- `license-update-window-ended` (Settings → License warning for a lapsed update window) and `license-window-support-link` (its support mailto link)
- `license-grace-notice` (Settings → License, #2231: the grace-period notice for an installed licence that failed its check; replaces `license-unverifiable-warning` while the grace period runs)
- `license-remove-section`, `license-remove-button`, `license-remove-confirm`, `license-remove-confirm-btn`, `license-remove-cancel`, `license-remove-error` (Settings → License → Remove license, #1943: the inline two-step confirm and its inline error)
- `license-renew-link` removed 2026-10-09, deliberately: every key now includes all future updates and there is no renewal product (ADR-040 decisions A5 and B6), so the lapsed-window warning links to support instead (`license-window-support-link`).

### Test harnesses (not user-facing, kept for vitest)
- `notifications-harness`, `throw-on-render-ok`,
  `harness-{acknowledge,version,banner-dismiss,banner-version}`,
  `ai-readiness-harness`, `reachability-harness`, `cwd-drift-harness`
  (`src/client/svelte-harness/`)

## Related

- [Contributing map → Design system](../maps/contributing.md#design-system): the other live design references.
- [CLAUDE.md → Critical rules](../../CLAUDE.md#critical-rules): rule 7, which makes the selector set a contract.
- [CONTRIBUTING → Running E2E tests](../../CONTRIBUTING.md#running-e2e-tests): how the suite that uses these selectors runs.
- [Gotchas → Testing & E2E](../gotchas.md#testing--e2e): the harness rules.
- [Tutorial-anchor manifest](tutorial-anchor-manifest.md): the sibling manifest for tutorial anchors.
