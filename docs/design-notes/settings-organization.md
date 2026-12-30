# Tandem Settings — organization and implementation brief

**Proposal for Claude Code · 2026-12-23 · reviewed against `5725b59d` (v1.2.0)**

[Decision](#the-decision) · [Item map](#item-map) · [Interaction rules](#behavior-that-makes-the-map-work) · [Implementation](#implementation-handoff) · [Acceptance](#verification-and-acceptance) · [Review](#adversarial-review-record)

Implement the navigation and item map below in the existing Settings dialog. Keep existing
preferences, defaults, storage, permissions, and actions. The change is where people find them,
how the choices are explained, and how an entry point takes someone to the right place.
This is design guidance for a future change. No app behavior has shipped from this brief.

## The decision

Use **12 directly selectable pages in three groups**. Group names are quiet headings. No
expandable navigation tree, extra landing screen or separate advanced mode. Add a local
**Find a setting** field. A person who never searches should be able to follow these labels.

| Preferences | AI | System & help |
| --- | --- | --- |
| General | AI Assistant | Server |
| Appearance | Models & chat | License |
| Editor | | Help & about |
| Panels & annotations | | |
| Accessibility | | |
| Notifications | | |
| Shortcuts | | |

Read down each column, then across. In the app this is one vertical list. On a fresh mount
open General. Reopening ordinarily keeps the last page in this mounted session. A request
from elsewhere in the app always wins on the next open. Do not persist another preference.

**Example.** Someone wants to stop a popup that covers their selection. Under Editor they see
both toolbars together. “Show toolbar when I select text” explains that turning it off also
disables the keyboard command to comment. They can leave the permanent formatting bar on.
The nearby “When does AI notice a selection?” link goes to the separate delay control.
Changing that delay cannot fix the popup.

### What went wrong in the existing 11 pages

I traced the [registry and footer](../../src/client/components/SettingsModal.svelte), each
[page component](../../src/client/components/settings-tabs), the four standalone preference
pages, child forms, [settings schema](../../src/client/hooks/useTandemSettings.ts),
[app entry points](../../src/client/App.svelte), guide, and tests. These are findings from
inspection and task walkthroughs. No usage counts or user testing are assumed.

| What someone is trying to do | Friction today | Design response |
| --- | --- | --- |
| Make the document easier to read | Display already pairs size and measure. Settings splits them between Appearance and Editor, with font in Editor. | Mirror the working Display grouping. Leave a text link in Appearance and Accessibility. |
| Change where comments appear | Appearance owns four “Decorations”, Editor owns margin cards, Collaboration owns Solo hiding, and “Default Tab” might mean a file tab. | Put marks, cards and panel behavior together. Name the side panel explicitly. |
| Start Tandem at login | Desktop startup sits between transport and Advanced in Network. Starting an AI uses a different switch. | Put app startup in General and name the program in each startup label. |
| Choose a folder | The label “Default Save Folder” misses its effect on desktop Open. Claude has its own folder. The browser still shows a path field. | Explain the effect next to each field and connect them. Mention browser downloads before the field. |
| Reduce motion | Accessibility has contrast and patterns, while motion lives in Appearance. | Give all three one visible home. |
| Get a chat reply | The wizard, managed agent and chat choice can each look like selecting the AI. The “MCP connected” footer actually reads document sync. | Separate setup, background process, chat routing and sync status. Explain which choice takes precedence. |
| Silence alerts | The heading names Claude even though local replies can notify too. Console sounds live under theme. | Group sounds with notifications and explain the two independent volume controls when relevant. |
| Recover from a problem | Diagnostics live in About, server restart in Network, bug reporting below the sidebar. License management and the legal text look interchangeable. | Keep Server and License visible. Group support actions and label the legal text explicitly. |

**Alternatives considered.** Six broad pages would shorten the list, but remapping a key
would require guessing General and alerts would hide under Annotations & chat. A single AI
page would join several independent loads, failures and editors. Keeping all current pages
and adding only search would help someone who already knows to ask for “dwell”, while
leaving the two toolbars apart. A separate Connect apps page would suit a longer integration
catalog. Today it adds a third plausible AI destination and splits the setup prerequisites
from Claude's controls. The proposed layout trades one extra page for fewer guesses inside
each page. Moving utilities out of the sidebar makes room for it.

## Item map

Read each table top to bottom as the proposed order. Bold labels are section destinations.
The middle column identifies the current owner. The last column gives additional search
terms. Preserve current options and dependencies even where the table groups several rows.

### General

| Destination | Today | Controls and behavior | Find with |
| --- | --- | --- | --- |
| **Display name** | Collaboration | Name shown on your collaboration cursor. Avoid implying this changes authorship on existing comments. Preserve length limit, Enter or blur to commit and Escape revert behavior. | name, author, profile, collaboration |
| **Default folder for Open and Save As** | Editor | Path, Choose on desktop, Reset. Preserve blur and submit. “Desktop Open and Save As start here. Leave blank to try Claude’s working folder, then your home folder.” In browser keep text and Reset with “Browser Save As downloads the file and ignores this folder.” | default save folder, open folder, save as, directory, location, downloads, files |
| **Start Tandem at login** | Network | Desktop only. Keep tray, loading, blocked and error states. “Tandem starts in the tray. Your assistant waits until you open Tandem.” | startup, boot, autostart, launch, login, log in, tray |

General is limited to identity, file defaults and starting the app. Avoid collecting unrelated
options here. Link the folder hint to AI Assistant → Claude working folder. The
[shared resolver](../../src/client/utils/default-directory.ts) uses the Claude Code record
even when OpenCode is selected. If every fallback fails, let the OS choose. Test both
[native Open](../../src/client/utils/browse-file.ts) and [Save As](../../src/client/actions/builtin.svelte.ts).

### Appearance

| Destination | Today | Controls and behavior | Find with |
| --- | --- | --- | --- |
| **Theme** | Appearance | Match system, Light, Warm, Dark. Keep “Use Warm when system is light” conditional on System. Preserve the existing Console unlock and theme rules. | color scheme, light, dark, night, warm |
| **Accent color** | Appearance | Hue slider. Keep locked color and explanation under Console. | hue, tint |
| **Spacing** | Appearance | Compact, Cozy, Spacious. Describe interface density. | density, space, compact |
| **Document tabs** | Appearance | “Make document tabs the same width”. Avoid confusion with the side panel. | uniform tab width, file tabs |

Use short links near related choices. Pair colors with “Contrast and motion” → Accessibility.
Under Spacing link “Document text and font”, “Toolbars” and “Scrolling” to Editor.
Beside Document tabs link “Panels & annotations” to Side panels.
Only while Console is active, link to Notifications → Console sounds.

### Editor

| Destination | Today | Controls and behavior | Find with |
| --- | --- | --- | --- |
| **Document text** | Appearance + Editor | Text size S/M/L, editor font Sans/Serif/Mono, then “Line width” with Narrow 58, Comfortable 68, Wide 82, Full and current hints. These are for formatted reading. Distinguish whole-window zoom and source view. | text size, bigger text, larger text, font size, reading measure, line length, zoom, typeface |
| **Font by file type** | Editor | Under Document text, disclose the Markdown, HTML and plain text rows and Reset to defaults. Show when overrides exist. Preserve inheritance and format gates. | default font, extension, monospace, serif |
| **Toolbars** | Appearance + AI Assistant | “Show formatting bar” and “Show toolbar when I select text”. Show the current Comment on selection binding and consequence when the popup is off. Keep both independently configurable. | floating selection toolbar, popup, pop up, turn off popup, formatting, comment shortcut |
| **Typing** | Editor | Spellcheck and Smart typography. Explain quotes, dashes and ellipses. | spelling, smart quotes, autocorrect |
| **Markdown** | Editor | “Show raw Markdown in the formatted editor” and “Wrap long lines in Markdown source”. Neither rewrites the file. | raw markdown, markup, line wrap, word wrap, source view |
| **Scrolling** | Appearance | “Use the slim scrollbar” with explanation that off restores the system scrollbar. | scroll pill, scroll thumb, scrollbar |

Give one line of jump links to the longer sections above the fold. Near Toolbars link to
AI Assistant → Selection delay. Link to Panels & annotations for marks and margin cards,
and General for the save folder. Use the same line-width vocabulary in Display.

### Panels & annotations

| Destination | Today | Controls and behavior | Find with |
| --- | --- | --- | --- |
| **Side panels** | Appearance + Collaboration | “Default side-panel tab” (Chat or Annotations), “Reveal closed panels on hover” (outline and right panel), “Hide side panel in Solo mode”. “Chooses which tab is selected next time Tandem starts.” For immediate use point to Focus Chat or Toggle right panel. | default tab, rail, hover, outline, collaboration, solo, sidebar, side bar |
| **Margin cards** | Editor | “Show annotations in the margins”. Indent “Hide margin cards when the side panel is pinned open”. Disable the second while the first is off and retain its value. Hover overlays and the outline do not count. | margin annotation view, Word, comments beside text |
| **Marks in the text** | Appearance | Four toggles for authorship colors, comments, highlights and private notes. Changing a type unmutes the master overlay. Hiding marks leaves cards, saved content and AI visibility alone. | decorations, inline marks, colors, hide highlights, notes, authorship |

Explain an active master mute and point to the existing Decorations menu. Link patterns to
Accessibility, reply alerts to Notifications, and the display name to General.

### Accessibility

| Destination | Today | Controls and behavior | Find with |
| --- | --- | --- | --- |
| **Contrast** | Accessibility | High contrast. | borders, readability |
| **Motion** | Appearance | Reduce motion, including smooth scrolling and annotation flashes. | animation, movement, reduce motion |
| **Annotation patterns** | Accessibility | Use pattern fills for annotations. Link back to Marks in the text. | color blind, colour, texture, stripes |

Link to Editor → Document text and Scrolling, and to Shortcuts. Keep these links usable with
keyboard and high contrast alone.

### Notifications

| Destination | Today | Controls and behavior | Find with |
| --- | --- | --- | --- |
| **Chat and comment replies** | Notifications | Browser permission status and Allow when applicable, or desktop OS guidance. Show a notification. Notification content (Generic, Document name, Message preview) with lock-screen warning. | allow, alerts, privacy, preview, permission, Claude |
| **When you're away** | Notifications | Flash taskbar on desktop or tab-title count in browser. Keep “I keep Tandem visible beside other apps” with its read and sound explanation. | unread, badge, flash, focus, visible, count |
| **Reply sound** | Notifications | Sound including None, Preview, volume and sound error. Turning off the popup alone leaves sound independent. | mute, silent, audio, chime, volume, stop sounds, turn off sound |
| **Console sounds** | Appearance | Only for the active Console theme. Move toggle and its own volume, sample, disabled and storage warning states together. Explain the override. None or zero reply volume still silences replies. | console volume, sound effects |
| **Test notification** | Notifications | Send a test notification with existing browser permission gate and sound behavior. | test alert, try |

### Shortcuts

| Destination | Today | Controls and behavior | Find with |
| --- | --- | --- | --- |
| **Customize shortcuts** | Shortcuts | Record a binding, show conflicts, reset one or all. Use REMAPPABLE_SHORTCUT_IDS, REMAPPABLE_LABELS and effective chords. Comment on selection, Toggle command palette and New tab menu lack registry rows. | keyboard, keys, remap, hotkeys, reset |
| **Fixed shortcuts** | Shortcuts | Keep registry and STATIC_SHORTCUT_ROWS read-only groups. Explain the distinction from customizable commands. Retain the separate quick reference opened by Help. | key bindings, formatting, undo, help |

### AI Assistant

| Destination | Today | Controls and behavior | Find with |
| --- | --- | --- | --- |
| **Connect an app** | AI Assistant | AI-off notice with License route first if applicable. Promote the setup wizard for Claude Code, Claude Desktop or OpenCode. Retain detection, install, setup and error paths. Explain manual MCP clients separately. | integration wizard, setup, connect AI, plugin, MCP, Claude Desktop |
| **Assistant Tandem runs** | AI Assistant | Replace “Managed CLI agent” with this label. Choose Claude Code or OpenCode. Keep selection, busy, failure and status handling separate from the setup wizard. | managed CLI agent, background assistant, switch agent |
| **OpenCode startup** | AI Assistant | With managed OpenCode selected, show status, errors, capability and approval hint, Start, Stop, Relaunch and Automatic, On click, Off. | OpenCode, restart agent, start mode |
| **Tandem's Claude** | AI Assistant | With the Claude Code integration, retain start automatically, wait for Start, Off, and keep running or stop after idle with 1–1440 minutes. Preserve transport details, absence, access, bind, invalid, newer settings and save errors. | Claude Code startup, idle timeout, background, stop Claude |
| **Claude working folder** | AI Assistant | Existing working directory, explicit Save for typed edits, immediate desktop picker and Reset actions, ignored-folder warnings and load/save errors. Explain home fallback. Point to “Show working-folder reminders again” in the command palette. | working directory, cwd, project folder, reminders |
| **Selection delay** | AI Assistant | “How long before AI notices selected text” with the existing seconds slider. This is independent of the toolbar. | selection sensitivity, dwell, delay, highlight |
| **Real-time updates** | AI Assistant | For Claude Code sessions users start themselves. Keep route descriptions, shared plugin commands and Copy feedback, registration checks and platform-specific channel-shim guidance. | push, channel, plugin install, watch, real time |

### Models & chat

| Destination | Today | Controls and behavior | Find with |
| --- | --- | --- | --- |
| **Who answers your chat** | Models | Keep first, with own-window notice, checking, unavailable, refusal, retry, status, change errors and fallback action. See routing copy below. | switch AI, Claude, chat model, local reply, who replies |
| **Local models** | Models | Empty, loading, error and retry states. Add, list by provider, Default, On/Off, edit, delete with confirmation or cancel. Keep unavailable legacy entries viewable and removable under current access rules. | Ollama, LM Studio, llama.cpp, add model, default model |
| **Model details** | Models → Add or Edit | Provider, optional display name, model ID, endpoint, LAN notice, enabled, validation, Save and Cancel. A search for these lands on Local models with instructions to Add or Edit. | model id, endpoint, address, provider, LAN |
| **Local comments & suggestions** | Models | “Let local models comment and suggest changes”. Keep visible independently of list success. Preserve checking, retry, Switch off when permitted, next-message and in-flight behavior, Solo limits and review warning. | AI editing, local suggestions, comments, disable, permissions |

### Server

| Destination | Today | Controls and behavior | Find with |
| --- | --- | --- | --- |
| **Document sync** | Network | Connected, reconnecting or offline with retry count. Desktop Restart server and error. Browser terminal stop and restart guidance. Link to diagnostics and to AI setup for a missing assistant. On desktop link “Start Tandem at login” to General. | network, offline, disconnected, restart server, sidecar |
| **Connection details** | Network | Transport mode and optional host. Move the read-only HTTP port here beside host. Label which transport the values describe. | port, localhost, loopback, MCP, host |
| **Advanced** | Network | Keep collapsed. “Show a connection warning after” (5–120 seconds), reconnect strategy with existing choices, token creation or last rotation status when known and CLI guidance. | degraded banner, retry, backoff, token rotation, reconnect |

### License

| Destination | Today | Controls and behavior | Find with |
| --- | --- | --- | --- |
| **License status** | License | Keep active, trial, missing, unknown, grace, verification, update-window and legacy gate states plus recovery guidance. | licence, trial, AI off, activation |
| **Activate a license** | License | Paste key, Activate, result, CLI guidance where effective, contextual purchase, beta and support links. Keep key privacy warning and all purchase suppression rules. | license key, licence key, buy, purchase, register |
| **Read license terms** | Sidebar | Move View license here only for an openable path. Otherwise show the available file location or link to Help & about → App details. | legal, license file, terms |
| **Remove license** | License | Last and visually separate. Preserve eligibility, this-device explanation, confirm, cancel, refresh and errors. | deactivate, remove key |

### Help & about

| Destination | Today | Controls and behavior | Find with |
| --- | --- | --- | --- |
| **Version and changes** | About + sidebar | Version and Changelog. Open release notes read-only. | about, release notes, what's new, changelog |
| **Learn Tandem** | About + sidebar | View documentation. Replay tutorial when wired, with a short explanation that this restores the welcome document and keeps the edited copy in version history. | help, replay, welcome, onboarding, tutorial |
| **Troubleshooting** | About + sidebar | Copy diagnostics, desktop Open log folder, Report a bug with notice that diagnostics may prefill the issue. Link to Server → Document sync. | support, logs, diagnostics, bug report, issue |
| **App details** | About | Tool count, MCP SDK, transport and token summary, storage, changelog and license paths when present, crash reporting status and environment opt-in information. Keep read-only and allow long paths to wrap and copy. | version info, crash reports, storage, Sentry, privacy |

Keep only version and **Document sync** status in the sidebar chrome. Keep the live region
and the current three states. Give it a separate “Server” navigation target if actionable.
The current `settings-modal-mcp-status` name is a test contract. The displayed text should
say “Sync connected”, “Sync reconnecting…” or “Sync offline”. This reports the editor's link
to the document server. It cannot confirm an AI session.

## Behavior that makes the map work

### Separate three AI decisions

The first screen of AI Assistant should show the setup route, a visible “Choose who answers
chat → Models & chat” link when available, and the background assistant choice. Provide
in-page links for Claude startup, working folder and real-time updates when present. On Models
& chat add “Connect an app or change the background assistant → AI Assistant” near the radios
and a jump to Local comments & suggestions above a potentially long model list.

1. **Connect an app** sets up an integration. A user-run OpenCode session is distinct from
   the OpenCode process Tandem runs. Claude Desktop alone does not set up Tandem's Claude.
   [The current callout](../../src/client/components/settings-tabs/SettingsClaudeCodeTab.svelte)
   checks two configuration records. Replace “No AI connected yet” with “Set up an AI app”.
   Keep the regular wizard button mounted in every state, including loading and failure.
   When `showConnectCallout` applies, its extra CTA stays in the setup callout. Place the
   regular action after the technical setup notes in that state, visually secondary, without
   swapping DOM nodes mid-focus. Both launch the same wizard. Keep manual MCP guidance factual.
   Server displays transport fields and a conditional port, no complete endpoint or credentials.
2. **Assistant Tandem runs** chooses the managed process. Keep the OpenCode controls inside
   that choice. Use the same `ACP_ENABLED` gate. Keep Claude-specific sections keyed to
   `wdLoaded && hasIntegration` (a Claude Code record), independently of OpenCode selection.
   Label them as Claude settings even when OpenCode is selected. Only describe an agent as
   active on confirmed status. The current `store.status?.managedAgent !== "opencode"` can
   imply Claude before a read succeeds. Use an unconfirmed state on unknown status, with
   an explanation on failure. Link Selection delay back to Editor → Toolbars.
3. **Who answers your chat** selects the route. Use “Connected assistant” and “Local model” as the
   two radio labels. Keep wire values `claude` and `local` and the existing recovery action,
   relabeled “Use connected assistant for chat”. Explain “Use an app you connect or the
   assistant Tandem runs for you. Choose Claude Code or OpenCode in AI Assistant.” Gate
   OpenCode wording on ACP. A route is a preference, never proof of a connection or reply.
   While local is selected, both managed agents are held, even when the model is unusable.
   Retain “While chat is set to your local model, Tandem does not send Claude the chat
   messages you send, then or later.” Also explain that an already connected client can
   still read documents and comments on request. See [the visibility limits](../user-guide.md#local-models).
   Turning suggestions off still lets the local model read the document and reply in chat.
   Turning a model on or marking it Default is distinct from choosing this route. Preserve the explicit first-model offer. A local model may reply in Solo, while
   suggestions remain restricted. See [ADR-060](../decisions.md#adr-060-opencode-agent-integration-via-acp-agent-client-protocol)
   and [ACP gates](../../src/server/acp/gates.ts).

Carry terminology through accessible names, result notices, first-run flows, status, recovery
messages and docs. Retain “Claude” wherever the underlying operation really is Claude-only.
Do not change routing, expand access, add a third radio, or combine the independent stores.

### Browse and search

- Keep existing modal dimensions as the starting point (900 × 680 maximum). Allow about
  220 px for the sidebar and let labels wrap. Keep groups visible, with one scrolling nav
  and the existing scrollable body. Use readable headings, short hints and native controls.
  Use existing tokens, forced colors, reduced motion and focus styles. Allow the header to
  stack at narrow widths. No horizontal scrolling to reach Close or a control.
- Place “Find a setting” above the content, reachable even with the drawer closed. Use a
  labelled text input and Clear. Preserve initial dialog focus on generic opens. Put search
  before both columns in DOM order, outside the inert drawer. Keep it uncovered at 360 px.
  No positive tabindex. For explicit section requests focus the target after opening.
  While typing show a bounded, scrollable list of ordinary destination buttons under it
  with a polite count, e.g. “Default folder for Open and Save As · General”. Keep the current page mounted
  and visible. Tab reaches results. Enter in the field goes to the first match unless
  composing. Clear returns focus to search. Preserve the established Escape-to-close contract
  even when a query is present. Use a text input so native search-field Escape cannot silently
  clear and close together. With no matches show “No matching settings. Try a shorter word or browse the sections.” Clear
  search on navigation or close. Never steal the editor's Find or palette shortcut.
- Build a typed, local list of stable page and section IDs, labels, control names, old names,
  aliases and availability rules. Reuse the same metadata for navigation, links and search.
  Normalize case, punctuation and spaces. Match all tokens by prefix across fields. Rank exact
  control labels, label prefixes, aliases, then page names. For example include aliases
  “bigger text”, “turn off popup”, “stop sounds”, “login” and “side bar”. Break ties by page and row order.
  Show the specific control matched, even for a grouped destination. For “folder”, return
  “Default folder for Open and Save As · General”, “Claude working folder · AI Assistant”
  and, on desktop, “Open log folder · Help & about”. Each goes to its enclosing section.
  Never index values, entered names, paths,
  keys, endpoints, document text or diagnostics. Never persist queries, mount inactive pages,
  issue requests for indexing, trigger permissions or run an action from a result.
- A result or cross-link activates the page, closes the drawer, expands any ancestor
  disclosure and scrolls the content pane to a stable heading or labelled group with
  `tabindex="-1"`. Focus it after render, including same-page jumps. Do not focus a button
  that runs the action. For ordinary page changes reset the shared body's scroll to the top.
  Ignore stale focus requests after another choice, edit, close or nested dialog. Keep
  highlight independent of color and use instant scrolling for reduced motion.
- Filter against the actual resolved tabs, runtime, build gates and active theme. Apply
  `BYO_MODELS_ENABLED`, `COWORK_ENABLED`, `DOCX_ENABLED` and `ACP_ENABLED` at the existing
  boundaries. Keep the gated Cowork component and fallback under Connect an app if enabled. No hits for
  hidden Console, Cowork, Word, cloud creation, absent Models or desktop-only actions on web.
  Keep disabled rows findable with reasons. For an async target create a stable destination
  on explicit navigation, e.g. “Claude working folder · Requires Claude Code”. Focus its
  heading once. Below it replace loading in place with the actual control, a setup link for
  missing prerequisites, or a read failure explanation. Do the same for desktop startup
  and conditional agent sections. Keep unavailable controls hidden in ordinary browsing.
  Don't move focus again on a late result. Never switch agents to expose a setting.
- Keep the page mounted during query edits. Cancel shortcut recording when focus moves to
  search, before the first key. The recorder uses window capture and can otherwise bind a
  query character. Test mouse focus during recording, conflicts and Escape cancellation.
- Track typed Claude folder edits against the last confirmed path. Guard page changes and
  user-initiated wizard handoff with “Keep editing” or “Discard and continue” inline if dirty.
  Keep editing restores focus to the field. Keep failed drafts editable. While saving, defer
  these moves until success or surface failure. Discard cannot cancel an in-flight write.
  Keep picker and Reset immediate, existing blur commits and modal dismissal behavior.
  Never cache a license key draft across page changes. Search cannot submit an active form.

### Entry points and scope

| Entry | Required destination or behavior |
| --- | --- |
| Brand menu, keyboard, palette, generic Settings buttons | Preserve the shared guarded opener, update acknowledgement and focus return. |
| Decorations menu in both toolbar paths | Replace “Appearance settings…” with “Annotation settings…” and target Marks in the text explicitly. Today's generic opener can reopen an unrelated last page. |
| Offline empty state → Open settings | Target Server → Document sync. Keep Retry independent. |
| Model chip, wizard model setup, chat model remedies | Preserve Models routes. Aim the chip at Who answers your chat and setup at Local models. Preserve wizard handoff and optional first-run picker. |
| Composer setup remedy, AI-off notice, license pill and empty state | Preserve AI Assistant for setup and License for activation. Keep setup wizard and desktop tray setup routes. |
| Theme menu, Display, Decorations, formatting shortcut, wizard startup option | Keep immediate controls in context with the same stores. Verify both directions after moving the settings. |
| Current Solo/Tandem mode, panel visibility, master mute, sort and filters, document outline collapse, zoom, status count, session and per-document actions | Keep in their current context. Preserve existing persistence. No new global defaults, duplicate switches or guessed settings for internal state. |

## Implementation handoff

Read root and client CLAUDE.md and tests/CLAUDE.md first. Recheck HEAD, flags and affected
selectors. Use the project accessibility, Vitest and E2E skills for the corresponding work.

1. **Define destinations.** Extend [SettingsModal](../../src/client/components/SettingsModal.svelte)
   additively. Keep all stable IDs and dynamic `settings-modal-tab-${tab.id}` selectors.
   Add `general`. Display `collaboration` as Panels & annotations, `network` as Server,
   `claude-code` as AI Assistant, `models` as Models & chat and `about` as Help & about.
   Retain other IDs, icons as appropriate, `SettingsTabContext`, custom tab overrides,
   empty-list fallback and first-resolved-page fallback. Update the intentional initial-page
   assertions. Never map a stock target into a custom replacement component with unknown anchors. Treat initial targets as one-shot at closed → open. Provide a separate internal
   navigation callback for same-dialog moves. Clear stale targets for every close path,
   including wizard takeover. Keep a single keyed body. Never duplicate live forms.
2. **Regroup writer controls.** Extract cohesive sections from
   `AppearanceSettings`, `EditorSettings`, `AccessibilitySettings`, `NetworkSettings`,
   `SettingsCollaborationTab` and `SettingsClaudeCodeTab` into the specified hosts.
   Keep direct reactive props, radio roving focus, IDs, conditional hints and handlers.
   Move `ConsoleSoundSettings` into `SettingsNotificationsTab`. Keep `ShortcutEditorList`
   and its recording and conflict behavior intact.
3. **Reorder AI and help.** Keep the integrated state machines in `SettingsClaudeCodeTab`,
   `SettingsManagedAgentSection`, `SettingsTandemClaudeSection`, `PushRoutesInfo`,
   `SettingsModelsTab`, `ModelEditModal`, `SettingsLicenseTab` and `LicenseActivateForm`.
   Move sidebar utilities via optional callbacks or snippets to their mapped owners.
   Preserve modal-owned app-info, errors, loading and focus recovery. On success, Changelog,
   license text and Replay close Settings. Documentation keeps it open. Gate replay on
   welcome path and callback, re-arm only on success. Preserve the real bug-report anchor
   with hover/focus prefetch. Search must never focus the anchor itself.
4. **Wire search and entry points.** Use the same destination resolver in App, shell and
   dialog. Fix the stale “Settings → Claude Code” hint in `actions/builtin.svelte.ts` and
   “Settings → Reopen wizard” in App. Point the disabled keyboard-comment notice in App
   to Editor → Toolbars. Review model notices in `useChatAnswerer`,
   `status-ai-view`, `local-model-copy`, server `models/` and `local-model/` for old paths
   and agent assumptions. Audit wizard, tray, CLI doctor, Help, README, user guide, setup and
   troubleshooting copy, and screenshot fixtures. The guide's Settings table omits the
   managed agent and describes pre-enforcement licensing. Screenshot 09 shows an older margin
   location. Refresh current guidance and images together. Leave historical records intact.

### Storage cross-check

Use this as a completeness check against `TandemSettings`. Bind controls to their current
sources. These are field names for implementation, never strings to expose in the UI.

| Proposed page | Existing fields or owner |
| --- | --- |
| General | `defaultSaveDirectory`, separate `createUserName` and desktop `createAutostart` with its checkbox resync and error handling |
| Appearance | `theme`, `systemLightVariant`, `accentHue`, `density`, `uniformTabWidth` |
| Editor | `textSize`, `editorMeasure`, `editorFont`, `fontByExtension`, `formattingBarVisible`, `selectionToolbar`, `spellcheck`, `smartTypography`, `showRawMarkdown`, `sourceViewLineWrap`, `scrollPill` |
| Panels & annotations | `primaryTab`, `railHoverReveal`, `soloRailHidden`, `marginView`, `hideMarginWithRightPanel`, `marginLineReach`, `showAuthorship`, `showComments`, `showHighlights`, `showNotes`. Preserve interaction with `decorationsMuted`. |
| Accessibility | `highContrast`, `reduceMotion`, `annotationPatterns` |
| Notifications | `chatNotifications`, `chatNotificationContent`, `chatAttentionFlash`, `chatSeenWhenVisible`, `chatSound`, `chatSoundVolume` and independent `consoleSoundSettings` |
| Shortcuts | `customShortcuts` and existing fixed catalogs |
| AI Assistant | `selectionDwellMs` plus integrations, launcher and ACP stores |
| Models & chat | Preserve registry reconciliation, including `models` and `defaultModelId`. Keep server chat and local editing stores distinct. |
| Server | `degradedBannerDelayMs`, `sidecarRetryStrategy`, app info and sync state |
| License, Help & about | License store and activation form, app info, documentation and modal actions |
| No new settings rows | `leftPanelVisible`, `rightPanelVisible`, `panelOrder`, `schemaVersion`, `_readOnly`. Preserve the existing layout and compatibility behavior. |

### Non-negotiable behavior

- No schema bump or migration. `useTandemSettings` still guards its own writes. Preserve
  the newer-schema banner and disabled state for every affected control. Preserve independent
  username, Console, OS autostart, launcher, integrations, model, managed agent and license
  ownership and refusal behavior. Never add an autostart field. Keep auth and trial gates
  unchanged, including fully editable keyless use, own-window checks and hard-off builds.
- Scope banner wording to the affected controls, e.g. “Some preferences were saved by a
  newer Tandem. Those controls are read-only here.” Keep the warning above all pages.
- In Models, the newer local schema disables registry edits. Keep authorized server-owned
  chat routing and local comment controls usable. Preserve own-window refusals and recovery
  for failed reads. Arrow/Home/End move radio focus only. Only explicit activation by click,
  Space or Enter commits a choice. No chat-routing POST on mount, result jumps, retry, model
  save or focus. Retain the explicit “Use it for chat” offer.
- Preserve existing settings selectors verbatim, even with historic prefixes. Keep disabled,
  loading, error, retry, confirmation, cancellation and live-status paths per component.
  No broad Save or Reset. Keep the scope of each reset explicit.
- Keep the trap, return focus, stranded-focus recovery, drawer inert at ≤860 px when closed,
  Escape drawer-first and normal Settings dismissal. Respect IME, shortcut recording,
  nested ModelEditModal, Help, file picker and palette ownership. Preserve keyboard-only
  access to all sections and the drawer opener. Use the existing nav buttons with one
  `aria-current="page"`, not a new ARIA tree.

## Verification and acceptance

**Findability check before rollout.** Show only the proposed labels to people unfamiliar
with the change. Ask one task at a time without naming a page. Record the first choice,
whether they succeed without search, wrong turns and what they would type. Repeat with
returning users and the current tree, alternating which tree is first. These are proposed
targets, not measured results. Aim for 4 of 5 first choices per everyday task in each group.
If two people independently choose the same wrong page, test a new label or a visible link
there. An ambiguous AI destination warrants a copy review even if users eventually succeed.

| Prompt | Expected first page → destination | Search probe |
| --- | --- | --- |
| Change the name other people see | General → Display name | profile |
| Pick where new files start on desktop | General → Default folder for Open and Save As | save as |
| Change where the file picker opens | General → Default folder for Open and Save As | open folder |
| Start the app with the computer | General → Start Tandem at login | boot |
| Read larger type with shorter lines | Editor → Document text | reading measure |
| Hide the popup after selecting text | Editor → Toolbars | floating toolbar |
| Keep comments beside the paragraph | Panels & annotations → Margin cards | margin |
| Start with Chat selected | Panels & annotations → Side panels | default tab |
| Show Chat now | Focus Chat command in the app, outside Settings | Test separately from the startup task |
| Stop animations | Accessibility → Motion | reduce motion |
| Silence replies without hiding the count | Notifications → Reply sound | mute |
| Change the key for commenting | Shortcuts → Customize shortcuts | remap |
| Run OpenCode in the background | AI Assistant → Assistant Tandem runs | managed agent |
| Stop Claude after inactivity | AI Assistant → Tandem's Claude | idle |
| Use Ollama for chat | Models & chat → Local models and Who answers your chat | ollama |
| Stop local suggestions while keeping chat | Models & chat → Local comments & suggestions | local suggestions |
| Recover a lost document connection | Server → Document sync | offline |
| Enter an activation key | License → Activate a license | license key |
| Find the legal terms | License → Read license terms | legal |
| Collect a support report | Help & about → Troubleshooting | diagnostics |

**Implementation checks.** Add registry tests for unique IDs, every mapped section reachable,
old-label aliases, and links resolving under flags and custom lists. Test multiple results
for “folder”, “startup”, “selection” and “sound”, plus no results and punctuation. Mount
the real dialog and verify each destination, including same-page, disclosed, delayed,
failed and absent controls. Demonstrate that search alone causes no writes, permissions,
diagnostic prefetch or hidden page mounts. Account separately for existing blur commits.
Check first-ranked results for the task probes and conversational aliases. Test Enter and
Space on results, IME, query clearing, asynchronous readiness and nested focus recovery. Check keyboard-only navigation and screen reader
announcements at wide, 860, 640 and 360 px widths, 200% zoom, high contrast and reduced motion.

Run focused suites as each group moves. Revisit `tests/client/settings-*`,
`SettingsClaudeCodeTab.test.ts`, `network-settings-autostart.test.ts`, test harness mounts,
`tests/e2e/settings-*.spec.ts`, related toolbar, palette, wizard, shortcuts, license, layout
and docs claims. In `settings-modal-license-link.test.ts` select License before even the
negative checks. In `replay-tutorial.spec.ts` and `settings-and-filters.spec.ts` open Help &
about before testing relocated actions. Preserve both setup buttons under the existing
`SettingsClaudeCodeTab.test.ts` and `integration-wizard.spec.ts` contracts. Test switching
while integrations load. Update placement assertions without weakening coverage. Then run

```sh
npm run typecheck
npm run typecheck:tests
npm run lint
npm test -- --run
npm run test:e2e
```

Check the selector snapshot in `tests/design-system-impl/testid-coverage.test.ts` for
additions only. Verify desktop-specific tray, chooser, logs, restart and notification
behavior on a desktop build, plus a browser pass. Include clean install, returning user,
newer read-only settings, disconnected, AI unavailable, Claude Desktop only, Claude Code,
managed OpenCode, local chat without a usable model, Solo and blocked-window cases.
Report which were exercised and capture changed screens. No completion claim from mocks alone.

## Adversarial review record

Three independent agents challenged the draft before handoff. These are design reviews,
not participant results. The changes above incorporate the following findings.

| Challenge | Resolution and evidence |
| --- | --- |
| Writers could miss Open, confuse initial panel choice with visibility, or look in old locations. | Renamed the shared file default after checking both picker callers. Added links from previous homes, a current-panel command and everyday search terms. [Panel initialization](../../src/client/layout/model.svelte.ts) reads the preference once. |
| Chat wording implied a guaranteed responder or broader privacy. Moving setup could remove an expected action. | Named the two routes, qualified access, separated model permissions and preserved both wizard affordances. Kept the [chat switch's explicit activation rule](../../src/client/components/settings-tabs/SettingsModelsTab.svelte). |
| Search could remap keys, lose drafts, strand focus or make negative tests meaningless. | Added recorder cancellation, stable async targets, dirty and saving rules, DOM order and destination-specific regression tests. See [shortcut capture](../../src/client/components/ShortcutEditorList.svelte) and [focus handling](../../src/client/utils/focus-trap.ts). |

One suggestion deliberately declined was making Escape clear search first. Tandem treats
Escape as a reliable Settings exit even when focus is lost. Keep the visible Clear button
and the existing exceptions for higher layers, recording, composition and the open drawer.
The largest unresolved usability question is whether writers look for font size under
Appearance first. Test the cross-link before adding any duplicate controls.
