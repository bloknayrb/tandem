<script lang="ts">
import type { Editor as TiptapEditor } from "@tiptap/core";
import { untrack } from "svelte";
import { BYO_MODELS_ENABLED } from "../../shared/constants";
import type { OwnershipSummary, PublishedChatMessageOwner } from "../../shared/ownership-published";
import type { FlatOffset } from "../../shared/positions/types";
import { type CapturedAnchor, type ChatMessage, isChatNoticeRow } from "../../shared/types";
import { scrollFade } from "../actions/scrollFade.svelte.js";
import LiveRegion from "../components/LiveRegion.svelte";
import { SR_ONLY_STYLE } from "../components/live-region.js";
import { revealFlatRange } from "../editor/reveal-range";
import type { AcpChatControlsData } from "../hooks/useAcpAppBridge.svelte";
import { createAgentLabel } from "../hooks/useAgentLabel.svelte";
import { AI_CTA } from "../hooks/useAiReadiness.svelte";
import { type ComposerLine, messageControlView } from "../ownership/owner-view";
import { tandemAgentName } from "../status/tandem-agent.svelte";
import { agentColor } from "../utils/agent-color";
import { agentBylineLabel } from "../utils/agentLabel";
import { AI_OFF_TITLE } from "../utils/license-ui";
import AcpChatControls from "./AcpChatControls.svelte";
import ChatDateDivider from "./ChatDateDivider.svelte";
import ChatMessageOwnerLine from "./ChatMessageOwnerLine.svelte";
import { CLAUDE_CODE_OFFER_TEXT, showClaudeCodeOffer } from "./chat-claude-code-offer";
import { localChatDateLabel } from "./chat-export";
import { GREETING_LATE_TEXT, GREETING_RELAUNCH, type GreetingAction } from "./chat-greeting";
import { renderMarkdown } from "./chat-markdown";
import {
  chatPickup,
  chatPickupAnnouncement,
  chatPickupLabel,
  isLocalPickup,
  type LocalPickupInputs,
  type PickupClock,
} from "./chat-pickup";
import { type ChatResume, chatResumeLabel } from "./chat-resume";
import "./markdown-body.css";

const TYPING_DOT_DELAYS = [0, 0.2, 0.4];

/** Composer auto-grows with its content up to this many lines, then scrolls. */
const COMPOSER_MAX_LINES = 8;
/**
 * Mirrors `--tandem-ui-leading` (index.html), which `.chat-textarea` sets as
 * its line-height. Only read if that declaration ever disappears — see
 * `resizeComposer()`.
 */
const COMPOSER_FALLBACK_LEADING = 1.4;

const agentLabel = createAgentLabel();

interface Props {
  messages: ChatMessage[];
  unreadCount?: number;
  editor: TiptapEditor | null;
  activeDocId: string | null;
  openDocs: Array<{ id: string; fileName: string }>;
  visible?: boolean;
  capturedAnchor: CapturedAnchor | null;
  onCapturedAnchorChange: (anchor: CapturedAnchor | null) => void;
  onSend: (text: string) => boolean | void;
  onClear: () => Promise<unknown>;
  onExport: () => Promise<unknown>;
  onInsert: (message: ChatMessage) => boolean | void;
  canInsert?: boolean;
  /** Bind to get a reference to the textarea element. */
  inputEl?: HTMLTextAreaElement | null;
  reduceMotion?: boolean;
  /**
   * The Start / Turn off control for Tandem's Claude (#2195): `turn-off` while
   * it runs, `start` while it is in standby, `null` to hide. Required, with its
   * two handlers: PanelSlot's loose `[key: string]: any` arm would otherwise let
   * a forgotten prop compile and the control silently never render.
   */
  tandemClaudeControl: "start" | "turn-off" | null;
  onStartClaude: () => void;
  onTurnOffClaude: () => void;
  /**
   * The "Claude is resuming…" row (#2196) — see `chat-resume.ts`. While it is
   * set it REPLACES the pickup row: "waiting for your AI to pick it up" beside
   * "Claude is resuming" would be two answers to one question. Required, with
   * its handler, for the same PanelSlot reason as `tandemClaudeControl`.
   */
  tandemClaudeResume: ChatResume | null;
  /** Runs the failed row's remedy (`AI_CTA[remedy].action`). */
  onResumeRemedy: (remedy: Extract<ChatResume, { kind: "failed" }>["remedy"]) => void;
  /**
   * The "hasn't said hello" note (#2197; `chat-greeting.ts`): its action, or
   * null to hide. Below the resume row in precedence (a start under way says
   * more), above the pickup row, which it replaces while shown. Required, with
   * its handler, for the same PanelSlot reason as `tandemClaudeControl`.
   */
  tandemClaudeGreetingLate: GreetingAction | null;
  onGreetingAction: (action: GreetingAction) => void;
  /**
   * The offer to set up Tandem's own Claude (#2199; `chat-claude-code-offer.ts`)
   * may show — App's `claudeCodeOfferEligible`. The panel adds WHEN: an empty
   * chat, or a message left waiting past the stall threshold. Required, with
   * its two handlers, for the same PanelSlot reason as `tandemClaudeControl`.
   */
  claudeCodeOfferEligible: boolean;
  onClaudeCodeOfferSetup: () => void;
  onClaudeCodeOfferDismiss: () => void;
  /**
   * The licence refuses the AI (#1521). Disables the composer and send; the
   * history stays fully readable. Required, with no default, so a mount that
   * forgets it fails to compile rather than fail open.
   */
  aiDisabled: boolean;
  /**
   * What the pickup row needs for a message a local model handles (#1123
   * part B, R5.5): the chat-answerer store's read, or null while the flag is
   * off. Required, with no default, for the same PanelSlot reason as
   * `tandemClaudeControl`.
   */
  localPickup: LocalPickupInputs | null;
  /** Chat is set to the local model (the editor's local period, Ruling
   *  B-16): the Claude Code offer never shows (R5.2). Required. */
  localPeriod: boolean;
  /**
   * The text of the latest notice row that arrived live (#1123 part B, R6.2),
   * for the chat's own live region; "" between notices, so a second identical
   * notice is announced too. Required.
   */
  noticeAnnouncement: string;
  /**
   * #2358 PR 5b: who will answer a message sent now (ownership design §10.2),
   * or null while ownership is off, which renders nothing. Required, with its
   * handler, for the same PanelSlot reason as `tandemClaudeControl`.
   */
  ownerLine: ComposerLine | null;
  /**
   * The take-back sentence every Start offered here adds (the composer line's
   * and, since Bryan's "Yes, all Starts (Recommended)" of 2026-11-24, the
   * header's, the failed resume row's and the late-greeting note's), or null;
   * always null while ownership is off.
   */
  ownerLineTakeBack: string | null;
  onOwnerLineRemedy: (remedy: NonNullable<ComposerLine["remedy"]>) => void;
  /**
   * #2358 PR 5e: each unanswered message's published pickup clock (its
   * `since`, ownership design §6.5), which the pickup row counts from; empty
   * while ownership is off, so the row counts from the message's timestamp as
   * before. Required, for the same PanelSlot reason as `tandemClaudeControl`.
   */
  pickupClock: PickupClock;
  /**
   * #2358 PR 5e: each unanswered message's published owner facts (5d's
   * per-message key, `yjsSync.chatOwners`), for the control line under each one (Bryan,
   * 2026-11-24, "A line per message (Recommended)"), and the composer
   * summary its show rule reads. An empty map and null while ownership is
   * off, which renders no line. Required, for the same PanelSlot reason as
   * `tandemClaudeControl`.
   */
  messageOwners: ReadonlyMap<string, PublishedChatMessageOwner>;
  ownershipSummary: OwnershipSummary | null;
  acpControls?: AcpChatControlsData | null;
}

let {
  messages,
  unreadCount = 0,
  editor,
  activeDocId,
  openDocs,
  visible,
  capturedAnchor,
  onCapturedAnchorChange,
  onSend,
  onClear,
  onExport,
  onInsert,
  canInsert = false,
  inputEl = $bindable(null),
  reduceMotion,
  tandemClaudeControl,
  onStartClaude,
  onTurnOffClaude,
  tandemClaudeResume,
  onResumeRemedy,
  tandemClaudeGreetingLate,
  onGreetingAction,
  claudeCodeOfferEligible,
  onClaudeCodeOfferSetup,
  onClaudeCodeOfferDismiss,
  aiDisabled,
  localPickup,
  localPeriod,
  noticeAnnouncement,
  ownerLine,
  ownerLineTakeBack,
  onOwnerLineRemedy,
  pickupClock,
  messageOwners,
  ownershipSummary,
  acpControls = null,
}: Props = $props();

/** Render a row as a notice (#1123 part B, R6.1). Flag-gated: a dark editor
 *  renders a restored notice row exactly as before. */
const isNotice = (msg: ChatMessage) => BYO_MODELS_ENABLED && isChatNoticeRow(msg);

// Keyed like the prop. A double click needs no guard here: both actions take the
// launcher claim first, so a second click in flight is refused with a notice.
const TANDEM_CLAUDE_CONTROL = {
  start: {
    text: "Start Tandem's Claude",
    title: "Start Tandem's Claude. Its conversation resumes.",
  },
  "turn-off": {
    text: "Turn off Tandem's Claude",
    title:
      "Turn off Tandem's Claude. It stays off, including the next time Tandem starts, until you start it again.",
  },
} as const;

/**
 * #2358 PR 5b (design §10.2; Bryan, 2026-11-24, "Yes, all Starts
 * (Recommended)"): the take-back sentence for a remedy that runs Start, or
 * null. Keyed on the CTA's `action`, the handler `aiCtaHandler` dispatches, so
 * any remedy that starts Tandem's Claude carries it. Null while ownership is off.
 */
function startTakeBack(remedy: keyof typeof AI_CTA): string | null {
  return AI_CTA[remedy].action === "start" ? ownerLineTakeBack : null;
}

/** A Start's title or accessible name with the take-back sentence added. */
function withTakeBack(text: string, takeBack: string | null): string {
  return takeBack ? `${text} ${takeBack}.` : text;
}

const scrollBehavior: ScrollBehavior = $derived(reduceMotion ? "auto" : "smooth");

let inputText = $state("");
let actionError = $state<string | null>(null);

/**
 * #2358 PR 5e: a message control's refusal, as spoken (#1431, #2489, the
 * shape 5b's `tab-owner-announcer` takes). A control line's inline refusal is
 * inserted together with its text, which is commonly announced by nothing, and
 * a refusal such as "already answered" arrives as its republish unmounts the
 * line. So this always-mounted announcer speaks it instead. Mounted from the
 * first published facts and never unmounted after (a dark server publishes
 * none, so a dark build renders nothing new); emptied at every new attempt, so
 * a repeat refusal is a change again.
 */
let messageOwnerAnnouncement = $state("");
let messageOwnerAnnouncerMounted = $state(false);
$effect(() => {
  if (messageOwners.size > 0) messageOwnerAnnouncerMounted = true;
});
let clearing = $state(false);
let exporting = $state(false);

let messagesEl: HTMLDivElement | undefined = $state();
let internalInputEl: HTMLTextAreaElement | undefined = $state();
let composerMultiline = $state(false);

// Keep external binding in sync
$effect(() => {
  inputEl = internalInputEl ?? null;
});

// The pickup row (see `chat-pickup.ts`). `now` is the reactive clock, written only
// by the interval below; it is stale whenever that tick is stopped. The
// `Math.max` with `Date.now()` is what keeps a stale value from counting an
// hours-old restored message as young: a chat change re-runs this derived and
// reads the real time in the same evaluation. (Re-showing a hidden panel also
// lands on the current time; `chat-panel-pickup.test.ts` pins that outcome.)
let now = $state(Date.now());
// Either row replaces the pickup row (one answer to "what is happening with my
// message"); the template and the live region put the resume row first.
const acpActive = $derived(acpControls?.active === true && !localPeriod);
const pickup = $derived(
  tandemClaudeResume || tandemClaudeGreetingLate
    ? null
    : chatPickup(
        messages,
        Math.max(now, Date.now()),
        localPickup,
        pickupClock,
        acpControls?.pickup ?? null,
      ),
);
const pickupKind = $derived(pickup?.kind ?? null);
// Beside the pickup row, not instead of it: "still waiting" stays true.
const claudeCodeOffer = $derived(
  showClaudeCodeOffer(claudeCodeOfferEligible, messages.length, pickup, localPeriod || acpActive),
);
// The primitive, for the scroll effect: `chatResume` returns a new object on
// every recompute, and an effect reading the object would scroll a reader who
// scrolled up back down on a change that moved nothing.
const resumeKind = $derived(tandemClaudeResume?.kind ?? null);
const greetingLateShown = $derived(tandemClaudeGreetingLate != null);

// Tick only while a row is showing in a panel that is not hidden, so the elapsed
// count moves and the age cap can retire the row. Keyed on the primitive kind, so
// the timer survives message churn and stops the moment the row goes away.
// `visible === false`, not `!visible`: a mount that never passes `visible` is one
// where the panel is always shown.
$effect(() => {
  if (visible === false || pickupKind === null) return;
  const timer = setInterval(() => {
    now = Date.now();
  }, 1000);
  return () => clearInterval(timer);
});

// Scroll the messages list itself. Not `scrollIntoView` on an end sentinel: that
// scrolls every scrollable ancestor too, including App's `.rail-full-right`,
// which is `overflow: hidden` (the user cannot scroll it back) but still
// script-scrollable — its tabs row shifted, and every document-level scroll
// listener saw a scroll event per frame of the smooth scroll (found in #2329).
function scrollToEnd(behavior: ScrollBehavior) {
  messagesEl?.scrollTo({ top: messagesEl.scrollHeight, behavior });
}

// Auto-scroll to bottom on new messages or when the pickup row appears or changes
// state — but not when the row going away is the ONLY change, which would yank a
// reader who scrolled up. The result reply usually clears the row in the same
// update that adds it, and that one must still scroll.
let prevMessages: ChatMessage[] | null = null;
$effect(() => {
  // The resume row too (#2196): its change to the taller failed row carries
  // the remedy button, which must not land below the fold.
  // Read up front, not inside the chain: while the pickup row reads
  // "waiting" the chain would short-circuit past it, and the offer row that
  // joins it at the stall threshold would land below the fold.
  const offer = claudeCodeOffer;
  let kind: string | null = resumeKind;
  if (kind === null && greetingLateShown) kind = "greeting";
  kind ??= pickupKind ?? (offer ? "offer" : null);
  // untrack: reduceMotion pref change shouldn't re-trigger scroll.
  const sb = untrack(() => scrollBehavior);
  const messagesChanged = messages !== prevMessages;
  prevMessages = messages;
  if (messagesChanged || kind !== null) scrollToEnd(sb);
});

// Scroll to bottom when panel becomes visible
$effect(() => {
  const vis = visible;
  const sb = untrack(() => scrollBehavior);
  if (vis) {
    scrollToEnd(sb);
  }
});

// Composer auto-grow: size the textarea to its content so a two-line draft
// doesn't get a scrollbar inside a one-line pill. Past COMPOSER_MAX_LINES the
// height is capped and the textarea starts scrolling — that's the only state
// where a scrollbar is correct, because the alternative is unreachable text.
function resizeComposer() {
  const el = internalInputEl;
  // A hidden panel (PanelSlot uses display:none) reports zero metrics; leave
  // the height alone and recompute when `visible` flips back.
  if (!el || el.clientWidth === 0) return;

  const cs = getComputedStyle(el);
  // `.chat-textarea` sets a unitless line-height so this resolves to px. The
  // fallback keeps the cap finite if that declaration ever goes away — `normal`
  // parses to NaN, and a NaN max lets the box grow without bound.
  const lineHeight =
    Number.parseFloat(cs.lineHeight) || Number.parseFloat(cs.fontSize) * COMPOSER_FALLBACK_LEADING;
  const borders = Number.parseFloat(cs.borderTopWidth) + Number.parseFloat(cs.borderBottomWidth);
  const padding = Number.parseFloat(cs.paddingTop) + Number.parseFloat(cs.paddingBottom);
  // Ceil the text block: browsers round scrollHeight up to an integer, so a
  // fractional cap (13px x 1.4 x 8 = 145.6) reads as overflowing at exactly
  // COMPOSER_MAX_LINES and clips the last line by a pixel.
  const maxHeight = Math.ceil(lineHeight * COMPOSER_MAX_LINES) + padding + borders;

  // scrollHeight is content + padding (border-box excludes the border), so add
  // the borders back before comparing against a border-box height.
  el.style.height = "auto";
  const needed = el.scrollHeight + borders;
  el.style.height = `${Math.min(needed, maxHeight)}px`;
  el.style.overflowY = needed > maxHeight ? "auto" : "hidden";
  // A pill radius on a tall box renders as two half-circles; soften once the
  // composer stops being a single line. Safe to write from here: the effect
  // below never reads it, and a ResizeObserver callback is not a reaction.
  composerMultiline = needed > lineHeight + padding + borders + 1;
}

$effect(() => {
  void inputText; // typing, and the programmatic clear in sendMessage()
  void visible; // remeasure after the panel comes back from display:none
  resizeComposer();
});

// The right rail is user-resizable, so the wrap points — and therefore the
// needed height — change without the text changing. Width-gated to keep our
// own height writes from re-entering the observer.
$effect(() => {
  const el = internalInputEl;
  if (!el) return;
  // -1 (not `el.clientWidth`) so the first callback always measures: clientWidth
  // is a padding-box metric but `contentRect.width` below is content-box, so
  // seeding from clientWidth made the first delivery a guaranteed false-positive
  // "width changed" by exactly the horizontal padding.
  let lastWidth = -1;
  // Construction is guarded the same way `scrollFade` guards its own observer.
  let ro: ResizeObserver | null = null;
  try {
    ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      if (width === lastWidth) return;
      lastWidth = width;
      resizeComposer();
    });
    ro.observe(el);
  } catch (err) {
    console.warn("[ChatPanel] Composer ResizeObserver init failed", err);
  }
  return () => ro?.disconnect();
});

function sendMessage() {
  if (aiDisabled) return;
  if (!inputText.trim()) return;
  if (onSend(inputText.trim()) === false) return;
  inputText = "";
}

function handleKeyDown(e: KeyboardEvent) {
  // An IME candidate-confirm Enter must not submit (#1777 item 3). Safari and
  // some IMEs deliver that keydown with `isComposing` already false, so the
  // legacy `keyCode === 229` sentinel is the second term.
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
}

function scrollToAnchor(anchor: { from: FlatOffset; to: FlatOffset }, docId?: string) {
  if (!editor || (docId && docId !== activeDocId)) return;
  try {
    revealFlatRange(editor, anchor, scrollBehavior);
  } catch (err) {
    console.warn(
      "[ChatPanel] Could not scroll to anchor:",
      err instanceof Error ? err.message : err,
    );
  }
}

function getDocFileName(docId?: string): string | null {
  if (!docId) return null;
  const doc = openDocs.find((d) => d.id === docId);
  return doc?.fileName ?? null;
}

async function clearChat() {
  clearing = true;
  actionError = null;
  try {
    await onClear();
    // Clearing empties `messages`, which closes the header gate and destroys
    // the button the user just pressed. Without this, focus falls to <body>:
    // the next Tab restarts at the top of the document, and the rail shell's
    // `onfocusout` sees a null `relatedTarget` (App.svelte) — so a
    // hover-revealed rail either collapses mid-task or latches open. The
    // composer is both inside the shell and the natural next action.
    internalInputEl?.focus();
  } catch (err) {
    actionError = err instanceof Error ? err.message : "Chat history could not be cleared.";
  } finally {
    clearing = false;
  }
}

async function exportChat() {
  exporting = true;
  actionError = null;
  try {
    await onExport();
  } catch (err) {
    actionError = err instanceof Error ? err.message : "Chat could not be exported.";
  } finally {
    exporting = false;
  }
}
</script>

<div
  data-testid="chat-panel"
  style="width: 100%; display: flex; flex-direction: column; background: var(--tandem-surface-muted); flex: 1; min-height: 0;"
>
  <!-- Header. #1382: no "Chat" title — the rail tab above already says so. With
       the word gone the row has nothing left to show on an empty chat, so it is
       gated rather than rendering as a bordered, padded empty strip.

       `font-weight: 600` stays even though the text it was written for is gone.
       Export/Clear are `.chat-header-action`, which is `font: inherit`
       overriding only `font-size`; the unread pill sets no weight of its own.
       All three inherit 600 from here, so dropping it demotes all three to 400.
       `--tandem-text-md` really was inert — nothing in the row consumes it. -->
  {#if messages.length > 0 || tandemClaudeControl}
    <div
      style="padding: var(--tandem-space-3) var(--tandem-space-4); border-bottom: 1px solid var(--tandem-border); font-weight: 600; display: flex; align-items: center; justify-content: flex-end; gap: var(--tandem-space-2);"
    >
      {#if tandemClaudeControl}
        <!-- #2195. One button whose label flips, not two {#if} siblings, so
             focus survives the change. Outside the messages gate: an empty
             chat is exactly where Start is needed. Its name says "Tandem's
             Claude" because a hand-started session may be attached too, and
             this acts only on Tandem's own. -->
        <button
          type="button"
          onclick={tandemClaudeControl === "start" ? onStartClaude : onTurnOffClaude}
          data-testid="chat-tandem-claude-toggle"
          data-action={tandemClaudeControl}
          title={withTakeBack(
            TANDEM_CLAUDE_CONTROL[tandemClaudeControl].title,
            tandemClaudeControl === "start" ? ownerLineTakeBack : null,
          )}
          class="chat-header-action"
          style="margin-right: auto;"
        >
          {TANDEM_CLAUDE_CONTROL[tandemClaudeControl].text}
        </button>
      {/if}
      {#if unreadCount > 0}
        <!-- The count was legible as "Chat 3" by adjacency; alone it is a bare
             number, so it needs the label the word used to supply. Matches how
             the collapsed-rail badge names the same count (App.svelte). -->
        <span
          aria-label="{unreadCount} unread message{unreadCount === 1 ? '' : 's'}"
          style="background: var(--tandem-accent); color: var(--tandem-accent-fg); border-radius: var(--tandem-r-pill); padding: 2px 8px; font-size: var(--tandem-text-xs);"
        >
          {unreadCount}
        </span>
      {/if}
      {#if messages.length > 0}
        <button
          onclick={exportChat}
          disabled={exporting}
          title="Export complete chat to a scratchpad"
          class="chat-header-action"
        >
          {exporting ? "Exporting…" : "Export"}
        </button>
        <button
          onclick={clearChat}
          disabled={clearing}
          title="Clear chat history"
          data-testid="clear-chat-btn"
          class="chat-header-action"
        >
          {clearing ? "Clearing…" : "Clear"}
        </button>
      {/if}
    </div>
  {/if}
  {#if tandemClaudeControl === "start" && ownerLineTakeBack}
    <!-- #2358 PR 5b: the header's Start says which documents it takes back
         (design §10.2; Bryan, 2026-11-24, "Yes, all Starts (Recommended)"). -->
    <div class="chat-owner-line" data-testid="chat-tandem-claude-take-back">
      <span class="chat-owner-line-note">{ownerLineTakeBack}</span>
    </div>
  {/if}

  <!-- Messages. `position: relative` is load-bearing: it makes this list the
       containing block of the srOnly LiveRegion announcer below, so the
       announcer's static position at the end of the history is clipped here
       instead of extending `.rail-full-right`'s overflow, which gave the rail
       something to scroll (tests/e2e/chat-autoscroll.spec.ts). An absolutely
       positioned menu added inside a message is clipped by this list too. -->
  <div
    bind:this={messagesEl}
    class="tandem-scroll-fade-y"
    data-testid="chat-messages"
    use:scrollFade={"y"}
    style="position: relative; flex: 1; overflow: auto; padding: var(--tandem-space-3); min-height: 0;"
  >
    {#if messages.length === 0}
      <div
        style="color: var(--tandem-fg-subtle); font-size: 13px; text-align: center; margin-top: 24px;"
      >
        No messages yet. Select text and send a message to your AI.
      </div>
    {/if}
    {#if actionError}
      <div class="chat-action-error" role="alert">{actionError}</div>
    {/if}
    {#each messages as msg, index (msg.id)}
      {#if index === 0 || localChatDateLabel(messages[index - 1].timestamp) !== localChatDateLabel(msg.timestamp)}
        <ChatDateDivider label={localChatDateLabel(msg.timestamp)} />
      {/if}
      {#if isNotice(msg)}
        <!-- A notice row (#1123 part B, R6): the server's own line, not a
             reply. Labelled "Tandem", plain text, no agent colour, no Insert,
             its document badge and time kept. -->
        <div class="chat-notice" data-testid="chat-notice-{msg.id}" data-notice={msg.chatNotice}>
          <div style="display: flex; gap: 6px; align-items: center; margin-bottom: 2px;">
            <span
              data-testid="chat-author-{msg.id}"
              style="font-weight: 600; font-size: 11px; color: var(--tandem-info-fg-strong); text-transform: uppercase;"
            >
              Tandem
            </span>
            {#if msg.documentId}
              <span
                style="font-size: var(--tandem-text-2xs); color: var(--tandem-fg-muted); background: var(--tandem-surface-muted); padding: 1px 6px; border-radius: var(--tandem-r-2);"
              >
                {getDocFileName(msg.documentId) ?? msg.documentId}
              </span>
            {/if}
            <span style="font-size: 10px; color: var(--tandem-fg-subtle); margin-left: auto;">
              {new Date(msg.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
            </span>
          </div>
          <div style="white-space: pre-wrap; word-break: break-word;">{msg.text}</div>
        </div>
      {:else}
      <div
        class="chat-bubble"
        data-allow-context-menu
        class:user={msg.author === "user"}
        class:claude={msg.author === "claude"}
        class:identified={msg.author === "claude" && !!msg.agentIdentity}
        style:--chat-agent-color={msg.author === "claude"
          ? agentColor(msg.agentIdentity)
          : undefined}
      >
        <!-- Author + doc badge -->
        <div class="chat-byline" style="display: flex; gap: 6px; align-items: center;">
          <!-- A local-model chat author keeps its per-agent token; an
               identity-less Claude message uses the canonical coral author
               token, matching the bubble tint and the rest of authorship UI. -->
          <span
            data-testid="chat-author-{msg.id}"
            style="font-weight: 600; font-size: 11px; color: {msg.author === 'claude'
              ? (msg.agentIdentity
                  ? agentColor(msg.agentIdentity)
                  : 'var(--tandem-author-claude-fg-strong)')
              : 'var(--tandem-fg-muted)'}; text-transform: uppercase;"
          >
            {msg.author === "claude"
              ? agentBylineLabel(msg.agentIdentity, agentLabel.family, msg.clientAttribution)
              : "You"}
          </span>
          {#if msg.documentId}
            <span
              class="chat-document-name"
              title={getDocFileName(msg.documentId) ?? msg.documentId}
              style="font-size: var(--tandem-text-2xs); color: var(--tandem-fg-muted); background: var(--tandem-surface-muted); padding: 1px 6px; border-radius: var(--tandem-r-2);"
            >
              {getDocFileName(msg.documentId) ?? msg.documentId}
            </span>
          {/if}
          <span class="chat-time" style="font-size: 10px; color: var(--tandem-fg-subtle); margin-left: auto;">
            {new Date(msg.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
          </span>
        </div>

        <div class="chat-message-body">
          <!-- Anchor quote -->
          {#if msg.anchor}
            <button
              type="button"
              onclick={() => scrollToAnchor(msg.anchor!, msg.documentId)}
              class="chat-anchor-quote"
              data-testid="chat-anchor-quote-{msg.id}"
              style="background: var(--tandem-accent-bg); border: none; border-left: 3px solid var(--tandem-accent-border); padding: 4px 8px; margin-bottom: 6px; font: inherit; color: var(--tandem-accent-fg-strong); cursor: pointer; text-align: left; width: 100%; font-size: var(--tandem-text-sm); border-radius: 0 var(--tandem-r-2) var(--tandem-r-2) 0;"
              title="Click to scroll to this text"
            >
              {msg.anchor.textSnapshot}
            </button>
          {/if}

          <!-- Message text -->
          {#if msg.author === "claude"}
            <div class="chat-markdown tandem-markdown">
              {@html renderMarkdown(msg.text)}
            </div>
          {:else}
            <div style="white-space: pre-wrap; word-break: break-word;">{msg.text}</div>
          {/if}
          <div class="chat-message-actions">
            <button
              type="button"
              onclick={() => onInsert(msg)}
              disabled={!canInsert}
              title={canInsert ? "Insert message into the open document" : "Open an editable formatted document to insert"}
              aria-label="Insert into open document"
            >Insert<span class="chat-insert-detail">{" into open document"}</span></button>
          </div>
        </div>
      </div>
      {@const control =
        msg.author === "user" ? messageControlView(messageOwners.get(msg.id), ownershipSummary) : null}
      {#if control}
        <!-- #2358 PR 5e: who holds this unanswered message, with its Release
             and Assign (ownership design §10.2). Never while ownership is off. -->
        <ChatMessageOwnerLine
          messageId={msg.id}
          view={control}
          onerror={(text) => (messageOwnerAnnouncement = text ?? "")}
        />
      {/if}
      {/if}
    {/each}

    {#snippet typingDots()}
      <span style="display: inline-flex; gap: 3px;">
        {#each TYPING_DOT_DELAYS as delay (delay)}
          <!-- Only the per-dot delay stays inline: it is the one value that
               varies across the three dots, and it is what makes them bounce
               in sequence rather than in unison. Everything else moved into
               `.chat-typing-dot` so the reduce-motion guard has a rule to
               beat — an inline `animation` shorthand can only be overridden
               with `!important`. -->
          <span class="chat-typing-dot" style="animation-delay: {delay}s"></span>
        {/each}
      </span>
    {/snippet}
    {#if tandemClaudeResume?.kind === "resuming"}
      <div
        aria-hidden="true"
        class="chat-status-row"
        data-testid="chat-tandem-claude-resuming"
        data-verb={tandemClaudeResume.verb}
        style="color: var(--tandem-author-claude);"
      >
        {@render typingDots()}
        <span>{chatResumeLabel(tandemClaudeResume)}</span>
      </div>
    {:else if tandemClaudeResume?.kind === "failed"}
      {@const remedy = tandemClaudeResume.remedy}
      {@const takeBack = startTakeBack(remedy)}
      <div
        class="chat-status-row chat-status-row-wrap"
        data-testid="chat-tandem-claude-resume-failed"
        data-remedy={remedy}
        style="color: var(--tandem-warning-fg-strong);"
      >
        <span aria-hidden="true">{chatResumeLabel(tandemClaudeResume)}</span>
        <button
          type="button"
          class="chat-header-action"
          data-testid="chat-tandem-claude-resume-remedy"
          title={withTakeBack(AI_CTA[remedy].title, takeBack)}
          aria-label={withTakeBack(AI_CTA[remedy].ariaLabel, takeBack)}
          onclick={() => onResumeRemedy(remedy)}
        >
          {AI_CTA[remedy].label}
        </button>
        {#if takeBack}
          <!-- #2358 PR 5b: a Start says which documents it takes back. -->
          <span class="chat-owner-line-note" data-testid="chat-tandem-claude-resume-take-back"
            >{takeBack}</span
          >
        {/if}
      </div>
    {:else if tandemClaudeGreetingLate}
      {@const greet =
        tandemClaudeGreetingLate === "relaunch"
          ? GREETING_RELAUNCH
          : AI_CTA[tandemClaudeGreetingLate]}
      {@const takeBack =
        tandemClaudeGreetingLate === "relaunch" ? null : startTakeBack(tandemClaudeGreetingLate)}
      <div
        class="chat-status-row chat-status-row-wrap"
        data-testid="chat-greeting-late"
        data-action={tandemClaudeGreetingLate}
        style="color: var(--tandem-warning-fg-strong);"
      >
        <span aria-hidden="true">{GREETING_LATE_TEXT}</span>
        <button
          type="button"
          class="chat-header-action"
          data-testid="chat-greeting-late-action"
          title={withTakeBack(greet.title, takeBack)}
          aria-label={withTakeBack(greet.ariaLabel, takeBack)}
          onclick={() => onGreetingAction(tandemClaudeGreetingLate)}
        >
          {greet.label}
        </button>
        {#if takeBack}
          <!-- #2358 PR 5b: a Start says which documents it takes back. -->
          <span class="chat-owner-line-note" data-testid="chat-greeting-late-take-back"
            >{takeBack}</span
          >
        {/if}
      </div>
    {:else if pickup}
      <div
        aria-hidden="true"
        class="chat-status-row"
        data-testid="chat-pickup-status"
        data-pickup={pickup.kind}
        style="color: {pickup.kind === 'waiting' ||
        pickup.kind === 'local-sent' ||
        pickup.kind === 'local-stopped' ||
        pickup.kind === 'local-interrupted'
          ? 'var(--tandem-fg-muted)'
          : isLocalPickup(pickup)
            ? 'var(--tandem-info-fg-strong)'
            : 'var(--tandem-author-claude)'};"
      >
        {#if pickup.kind === "working" || pickup.kind === "local-working"}
          {@render typingDots()}
        {/if}
        <span>{chatPickupLabel(pickup)}</span>
      </div>
    {/if}
    {#if claudeCodeOffer}
      <!-- NOT aria-hidden (#2199): unlike the status rows above, it holds its
           own buttons, so it must stay reachable in place. Its text is ALSO
           announced through the live region below when it appears, so a
           screen-reader user hears that it arrived. -->
      <div
        class="chat-status-row chat-status-row-wrap"
        data-testid="chat-claude-code-offer"
        style="color: var(--tandem-fg-muted);"
      >
        <span>{CLAUDE_CODE_OFFER_TEXT}</span>
        <button
          type="button"
          class="chat-header-action"
          data-testid="chat-claude-code-offer-setup"
          title="Open setup to install and connect Claude Code for Tandem's own Claude"
          onclick={onClaudeCodeOfferSetup}
        >
          Set up…
        </button>
        <button
          type="button"
          class="chat-header-action"
          data-testid="chat-claude-code-offer-dismiss"
          title="Hide this until Tandem next starts"
          onclick={onClaudeCodeOfferDismiss}
        >
          Not now
        </button>
      </div>
    {/if}
    <!-- Announcer, not host: the row is a gapped flex item that comes and goes.
         Keyed on the kind only, so the ticking seconds are never read out. -->
    <LiveRegion
      srOnly
      message={tandemClaudeResume
        ? chatResumeLabel(tandemClaudeResume)
        : tandemClaudeGreetingLate
          ? GREETING_LATE_TEXT
          : claudeCodeOffer
            ? CLAUDE_CODE_OFFER_TEXT
            : chatPickupAnnouncement(pickupKind)}
      data-testid="chat-pickup-live"
    />
    <!-- A notice row arriving live (#1123 part B, R6.2): its own announcer,
         one host per message (LiveRegion's rule), never the reply chime. -->
    {#if BYO_MODELS_ENABLED}
      <LiveRegion srOnly message={noticeAnnouncement} data-testid="chat-notice-live" />
    {/if}
    {#if messageOwnerAnnouncerMounted}
      <div role="alert" aria-live="assertive" style={SR_ONLY_STYLE} data-testid="chat-message-owner-announcer">{messageOwnerAnnouncement}</div>
    {/if}
  </div>

  <!-- Anchor indicator -->
  {#if capturedAnchor}
    <div
      style="padding: var(--tandem-space-1) var(--tandem-space-3); background: var(--tandem-accent-bg); border-top: 1px solid var(--tandem-accent-border); font-size: 11px; color: var(--tandem-accent-fg-strong); display: flex; justify-content: space-between; align-items: center;"
    >
      <span>
        with selection: &ldquo;{capturedAnchor.textSnapshot.slice(0, 40)}{capturedAnchor.textSnapshot
          .length > 40
          ? "..."
          : ""}&rdquo;
      </span>
      <button
        onclick={() => onCapturedAnchorChange(null)}
        style="background: none; border: none; cursor: pointer; color: var(--tandem-fg-muted); font-size: 14px;"
      >
        x
      </button>
    </div>
  {/if}

  <!-- Composer: a rounded pill textarea + a standalone circular send button,
       matching the SideRail chat composer in the redesign. The pill carries
       its own border + focus ring; the send button is a separate accent circle
       with a paper-plane glyph (the prototype's dark-warm fill maps to the
       app's accent primary so it stays on the semantic-token system). -->
  {#if ownerLine}
    <!-- #2358 PR 5b: who answers a message sent now (ownership design §10.2). -->
    <div
      class="chat-owner-line"
      data-testid="chat-owner-line"
      data-kind={ownerLine.kind}
    >
      <span>{ownerLine.text}</span>
      {#if ownerLine.remedy}
        <!-- A "no AI" line's remedy, or (#2358 PR 5e) Start offered for stale chat. -->
        <button
          type="button"
          class="chat-header-action"
          data-testid="chat-owner-line-action"
          data-remedy={ownerLine.remedy}
          onclick={() => {
            if (ownerLine.remedy) onOwnerLineRemedy(ownerLine.remedy);
          }}
        >
          {ownerLine.remedy === "start" ? `Start ${tandemAgentName()}` : "Open Settings"}
        </button>
        {#if ownerLine.remedy === "start" && ownerLineTakeBack}
          <span class="chat-owner-line-note">{ownerLineTakeBack}</span>
        {/if}
      {/if}
    </div>
  {/if}
  <AcpChatControls controls={acpControls} {aiDisabled} {localPeriod} />
  <div class="chat-input-area">
    <textarea
      bind:this={internalInputEl}
      value={inputText}
      oninput={(e) => (inputText = (e.target as HTMLTextAreaElement).value)}
      onkeydown={handleKeyDown}
      disabled={aiDisabled}
      placeholder={aiDisabled ? AI_OFF_TITLE : acpActive ? "Message OpenCode…" : "Message your AI…"}
      aria-label={aiDisabled ? AI_OFF_TITLE : acpActive ? "Message OpenCode" : "Message your AI"}
      rows={1}
      class="chat-textarea"
      data-multiline={composerMultiline}
      data-testid="chat-composer-input"
    ></textarea>
    <button
      onclick={sendMessage}
      disabled={!inputText.trim() || aiDisabled}
      class="chat-send-btn"
      aria-label={acpActive ? "Send to OpenCode" : "Send message"}
      title={acpActive ? "Send to OpenCode · Enter" : "Send · Enter"}
      data-testid="chat-send-btn"
    >
      <span class="console-send-label" aria-hidden="true" hidden>Send</span>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="display:block" aria-hidden="true"><path d="M14 2L2 8l4 2 2 4 2-4 4-8z" /></svg>
    </button>
  </div>
</div>

<style>
  .chat-owner-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--tandem-space-1) var(--tandem-space-2);
    padding: var(--tandem-space-1) var(--tandem-space-3) 0;
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-muted);
  }
  .chat-owner-line[data-kind="none"] {
    color: var(--tandem-warning-fg-strong);
  }
  .chat-owner-line-note {
    flex-basis: 100%;
    color: var(--tandem-fg-muted);
  }
  .chat-bubble {
    margin-bottom: var(--tandem-space-3);
    padding: var(--tandem-space-2) var(--tandem-space-3);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-4);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    font-size: var(--tandem-text-base);
    box-shadow: var(--tandem-shadow-1);
  }
  .chat-byline {
    margin-bottom: 4px;
  }
  .chat-message-body {
    display: contents;
  }
  .chat-bubble.user {
    background: var(--tandem-accent-bg);
    border-color: var(--tandem-accent-border);
  }
  .chat-bubble.claude {
    background: var(--tandem-author-claude-bg);
    border-color: var(--tandem-author-claude-border);
  }
  .chat-notice {
    margin-bottom: var(--tandem-space-3);
    padding: var(--tandem-space-1) var(--tandem-space-3);
    border: 1px dashed var(--tandem-info-border);
    border-radius: var(--tandem-r-3);
    background: var(--tandem-info-bg);
    color: var(--tandem-fg);
    font-size: var(--tandem-text-sm);
  }
  .chat-bubble.claude.identified {
    background: color-mix(in srgb, var(--chat-agent-color) 10%, var(--tandem-surface));
    border-color: color-mix(in srgb, var(--chat-agent-color) 35%, var(--tandem-border));
  }
  .chat-header-action,
  .chat-message-actions button {
    border: 0;
    background: transparent;
    color: var(--tandem-fg-subtle);
    font: inherit;
    font-size: var(--tandem-text-xs);
    cursor: pointer;
    padding: 2px 4px;
  }
  .chat-header-action:hover:not(:disabled),
  .chat-message-actions button:hover:not(:disabled),
  .chat-header-action:focus-visible,
  .chat-message-actions button:focus-visible {
    color: var(--tandem-accent-fg-strong);
    outline: 2px solid var(--tandem-accent);
    outline-offset: 2px;
    border-radius: var(--tandem-r-2);
  }
  .chat-header-action:disabled,
  .chat-message-actions button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .chat-message-actions {
    display: flex;
    justify-content: flex-end;
    margin-top: var(--tandem-space-1);
  }
  .chat-action-error {
    margin-bottom: var(--tandem-space-3);
    padding: var(--tandem-space-2);
    border: 1px solid var(--tandem-error-border);
    border-radius: var(--tandem-r-3);
    color: var(--tandem-error-fg-strong);
    background: var(--tandem-error-bg);
    font-size: var(--tandem-text-sm);
  }

  /* The pickup row and the resume rows (#2196) share everything but colour. */
  .chat-status-row {
    padding: var(--tandem-space-2) var(--tandem-space-3);
    margin-bottom: var(--tandem-space-2);
    font-size: 12px;
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
  }

  .chat-status-row-wrap {
    flex-wrap: wrap;
  }

  /* Typing indicator dots. The bounce is looping/ambient, so under reduced
     motion it is removed outright rather than shortened (motion.md's category
     table) — the dots stay visible and static, which is still a legible
     "thinking" affordance. The inline `animation-delay` on each dot survives
     `animation: none`, but a delay with no animation-name is inert. */
  .chat-typing-dot {
    width: 5px;
    height: 5px;
    border-radius: var(--tandem-r-circle);
    background: var(--tandem-author-claude);
    animation: tandem-typing-bounce 1.2s ease-in-out infinite;
  }
  :global(body.tandem-reduce-motion) .chat-typing-dot {
    animation: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .chat-typing-dot {
      animation: none;
    }
  }

  :global {
    @keyframes tandem-typing-bounce {
      0%,
      60%,
      100% {
        transform: translateY(0);
        opacity: 0.4;
      }
      30% {
        transform: translateY(-4px);
        opacity: 1;
      }
    }
  }

  /* Anchor quote — collapsed to a 60px teaser, expands on hover OR focus so
     keyboard users (Tab to the button) get the same reveal as a mouse hover
     (C2). The element is already a <button>, so focus-visible + Enter
     activation come free from native semantics. */
  .chat-anchor-quote {
    max-height: 60px;
    overflow: hidden;
    transition: max-height 0.3s ease;
  }
  .chat-anchor-quote:hover,
  .chat-anchor-quote:focus-visible {
    max-height: 500px;
  }
  /* Reduce-motion guard (C2) — ChatPanel had no existing reduce-motion block.
     The `reduceMotion` prop drives `scrollBehavior` (JS) but nothing CSS today;
     the pre-C2 inline transition ignored it too, so this preserves that parity
     rather than introducing new prop-driven behavior. */
  @media (prefers-reduced-motion: reduce) {
    .chat-anchor-quote {
      transition: none;
    }
  }
  :global(body.tandem-reduce-motion) .chat-anchor-quote {
    transition: none;
  }

  /* Composer — pill textarea + circular send button, matching the SideRail
     chat composer in the redesign; the prototype's dark-warm send fill maps to
     the app's accent primary, and a disabled state (muted, no pointer) is added
     for the empty-input case the static prototype didn't model. */
  .chat-input-area {
    display: flex;
    gap: var(--tandem-space-2);
    align-items: flex-end;
    flex-shrink: 0;
    padding: var(--tandem-space-3);
    border-top: 1px solid var(--tandem-border);
    background: var(--tandem-surface-muted);
  }
  .chat-textarea {
    flex: 1;
    min-width: 0;
    border: 1px solid var(--tandem-border);
    background: var(--tandem-surface);
    border-radius: var(--tandem-r-pill);
    padding: 8px 14px;
    font-family: inherit;
    font-size: var(--tandem-text-base);
    /* Load-bearing: resizeComposer() reads the computed line-height to derive
       the COMPOSER_MAX_LINES cap, so this must stay an explicit ratio —
       `normal` computes to the literal string, not a px value. */
    line-height: var(--tandem-ui-leading);
    color: var(--tandem-fg);
    resize: none;
    outline: none;
    min-height: 36px;
    /* Grown by resizeComposer(); `hidden` is the pre-JS default so a one-line
       composer never flashes a scrollbar. */
    overflow-y: hidden;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.03);
    transition: border-color 120ms ease, box-shadow 120ms ease;
  }
  /* Focus-ring feedback on the composer — state-feedback, so it lands on the
     focused appearance instantly instead of easing into it. */
  :global(body.tandem-reduce-motion) .chat-textarea {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .chat-textarea {
      transition: none;
    }
  }
  .chat-textarea[data-multiline="true"] {
    border-radius: var(--tandem-r-5);
  }
  .chat-textarea:focus {
    border-color: var(--tandem-accent);
    box-shadow: 0 0 0 3px var(--tandem-accent-bg);
  }
  .chat-send-btn {
    flex-shrink: 0;
    width: 32px;
    height: 32px;
    border-radius: var(--tandem-r-circle);
    border: none;
    background: var(--tandem-accent);
    color: var(--tandem-accent-fg);
    display: grid;
    place-items: center;
    cursor: pointer;
    transition: filter 150ms ease, background 120ms ease, color 120ms ease;
  }
  /* Send-button hover/disabled feedback — same state-feedback treatment. */
  :global(body.tandem-reduce-motion) .chat-send-btn {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .chat-send-btn {
      transition: none;
    }
  }
  .chat-send-btn:hover:not(:disabled) {
    filter: brightness(1.12);
  }
  .chat-send-btn:disabled {
    background: var(--tandem-surface-sunk);
    color: var(--tandem-fg-faint);
    cursor: default;
  }
</style>
