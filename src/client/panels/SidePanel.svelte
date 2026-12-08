<script lang="ts">
import type { Editor as TiptapEditor } from "@tiptap/core";
import { untrack } from "svelte";
import * as Y from "yjs";
import { API_STORE_RECLAIM_LOCK } from "../../shared/api-paths";
import { BYO_MODELS_ENABLED, Y_MAP_ANNOTATION_REPLIES } from "../../shared/constants";
import type { Annotation, AnnotationReply, TandemMode } from "../../shared/types";
import { isPendingReviewTarget } from "../../shared/types";
import { scrollFade } from "../actions/scrollFade.svelte.js";
import ApplyChangesButton from "../components/ApplyChangesButton.svelte";
import { isTauriRuntime } from "../cowork/cowork-helpers";
import { createAgentLabel } from "../hooks/useAgentLabel.svelte";
import { type AnnotationSortMode, sortAnnotations } from "../hooks/useAnnotationOrder.js";
import { licenseStore } from "../hooks/useLicense.svelte";
import { AI_FILTER_LABEL } from "../utils/agentLabel";
import { warningStateColors } from "../utils/colors";
import { API_BASE } from "../utils/fileUpload";
import AnnotationCard from "./AnnotationCard.svelte";
import {
  editAnnotation,
  promoteNotesToComments,
  removeAnnotation,
  replyToAnnotation,
  sendNoteToClaude,
} from "./annotation-actions";
import { getDisplayAuthor } from "./annotation-card-helpers";
import {
  canAccept,
  canDismiss,
  canEdit,
  canRemove,
  canReply,
  canResolve,
  canSendToClaude,
} from "./annotation-context-menu";
import {
  openAnnotationContextMenu,
  runAnnotationAction,
  subscribeAnnotationActions,
} from "./annotation-context-menu-host";
import BatchPromoteBar from "./BatchPromoteBar.svelte";
import BulkActions from "./BulkActions.svelte";
import type { FilterAuthor, FilterStatus, FilterType } from "./FilterBar.svelte";
import FilterBar from "./FilterBar.svelte";
import type { UseAnnotationReviewReturn } from "./useAnnotationReview.svelte";

interface Props {
  annotations: Annotation[];
  editor: TiptapEditor | null;
  ydoc: Y.Doc | null;
  activeDocFormat?: string;
  documentId?: string;
  activeAnnotationId: string | null;
  onActiveAnnotationChange: (id: string | null) => void;
  reduceMotion?: boolean;
  onFilterChange?: (type: FilterType, author: FilterAuthor, status: FilterStatus) => void;
  /** True when the annotation store is locked by another Tandem instance. */
  storeReadOnly?: boolean;
  /**
   * #651: annotation ID Claude is currently working on (subscribed once at
   * the YjsSync layer, threaded through as a single string so each card can
   * derive its own boolean instead of observing the awareness map directly).
   */
  claudeWorkingAnnotationId?: string | null;
  /**
   * Annotation-review API lifted to App.svelte so there's exactly one
   * instance across both rails. Provides accept/dismiss/scrollToAnnotation
   * + getReviewTargets for the bulk-confirm UI.
   */
  review: UseAnnotationReviewReturn;
  /** WS-A2: current mode, so a note promoted to a comment while in Solo is
   * stamped held (badge + fail-closed-restart parity with a Solo-created comment). */
  tandemMode?: TandemMode;
}

let {
  annotations,
  // editor is part of the public Props for API stability but is now unused
  // here — App.svelte passes the editor to the lifted useAnnotationReview.
  editor: _editor,
  ydoc,
  activeDocFormat,
  documentId,
  activeAnnotationId,
  // The lifted review writes activeAnnotationId directly via App.svelte's setter,
  // but we also call this to CLEAR selection (null) on an empty-rail click.
  onActiveAnnotationChange,
  reduceMotion,
  onFilterChange,
  storeReadOnly = false,
  claudeWorkingAnnotationId = null,
  review,
  tandemMode = "tandem",
}: Props = $props();

const scrollBehavior: ScrollBehavior = $derived(reduceMotion ? "auto" : "smooth");

const STORE_READ_ONLY_DISMISS_KEY = "tandem:storeReadOnlyBannerDismissed";

function readStoreReadOnlyDismissed(): boolean {
  try {
    return localStorage.getItem(STORE_READ_ONLY_DISMISS_KEY) === "true";
  } catch {
    return false;
  }
}

let storeReadOnlyDismissed = $state(readStoreReadOnlyDismissed());

$effect(() => {
  if (!storeReadOnly) {
    storeReadOnlyDismissed = false;
    storeReclaimError = null;
    try {
      localStorage.removeItem(STORE_READ_ONLY_DISMISS_KEY);
    } catch {
      // storage unavailable
    }
  }
});

function handleStoreReadOnlyDismiss() {
  try {
    localStorage.setItem(STORE_READ_ONLY_DISMISS_KEY, "true");
  } catch {
    // storage unavailable
  }
  storeReadOnlyDismissed = true;
}

// Sort mode (#1056): default is document-anchor position; "chronological"
// (oldest first) is the opt-in alternative. Persisted like the other panel
// UI state (localStorage, try-catch for incognito/storage-disabled browsers).
const ANNOTATION_SORT_MODE_KEY = "tandem:annotationSortMode";

function readSortMode(): AnnotationSortMode {
  try {
    const saved = localStorage.getItem(ANNOTATION_SORT_MODE_KEY);
    return saved === "chronological" ? "chronological" : "position";
  } catch {
    return "position";
  }
}

let sortMode = $state<AnnotationSortMode>(readSortMode());

function toggleSortMode() {
  sortMode = sortMode === "position" ? "chronological" : "position";
  try {
    localStorage.setItem(ANNOTATION_SORT_MODE_KEY, sortMode);
  } catch {
    // storage unavailable — in-memory only for this session
  }
}

// Reclaim button state (#1077). On success the server broadcasts
// storeReadOnly=false via the ctrl Y.Map, which clears the banner (and this
// error, via the effect above) reactively — no local success handling needed.
let storeReclaiming = $state(false);
let storeReclaimError = $state<string | null>(null);

async function handleStoreReclaim() {
  if (storeReclaiming) return;
  storeReclaiming = true;
  storeReclaimError = null;
  try {
    const res = await fetch(`${API_BASE}${API_STORE_RECLAIM_LOCK}`, { method: "POST" });
    if (!res.ok) {
      let message = "Could not reclaim the annotation store lock.";
      try {
        const body = (await res.json()) as { message?: unknown };
        if (typeof body?.message === "string" && body.message) message = body.message;
      } catch {
        // Non-JSON error body — keep the generic message.
      }
      storeReclaimError = message;
    }
  } catch {
    storeReclaimError = "Could not reach the Tandem server.";
  } finally {
    storeReclaiming = false;
  }
}

// Filter state
let filterType = $state<FilterType>("all");
let filterAuthor = $state<FilterAuthor>("all");
let filterStatus = $state<FilterStatus>("all");
let filterBarOpen = $state(false);
// Armed state for the bulk Accept/Reject confirm. Read through the `bulkConfirm`
// derived below, never directly — the derived is what masks a stale arm while
// the bar is unmounted (the #1444 shape, see there).
let bulkConfirmRequested = $state<"accept" | "dismiss" | null>(null);

// Scroll container ref
let scrollContainerEl: HTMLDivElement | undefined = $state();

// Confirm button element (from BulkActions)
let confirmBtnEl: HTMLButtonElement | null = $state(null);
// ...and the separate one from BatchPromoteBar (#1444). Deliberately NOT the
// same variable: both bars can be on screen at once, so a single `bind:this`
// target would be won by whichever mounts last (BulkActions) and BulkActions'
// bind sits inside its own {#if}, so its teardown writes null over the other.
let promoteConfirmBtnEl: HTMLButtonElement | null = $state(null);

// Focus each confirm button when its own confirmation appears. Read-only —
// .focus() writes no reactive state, so there is no effect-depth hazard.
//
// Deliberately TWO effects rather than one if/else. Both bars can be on screen
// at once, so a single effect would depend on all four values and re-run when
// either bar changed — and the `else` branch would then fire on the *other*
// bar's state. Concretely: cancel a promote confirm while a bulk confirm is
// pending and focus jumps to the bulk Confirm button, parking the keyboard on
// "reject every pending annotation" one Enter away from an action the user
// never asked for. Split, neither effect observes the other's dependencies.
$effect(() => {
  if (promoteConfirm) promoteConfirmBtnEl?.focus();
});
$effect(() => {
  if (bulkConfirm) confirmBtnEl?.focus();
});

// Reset bulk confirm when the filters or the document change.
//
// The documentId read is load-bearing (#1772): SidePanel is mounted once with a
// display toggle and no {#key documentId}, so without it an armed "Accept all /
// Reject all" survives a tab switch and handleBulk then resolves whichever
// document is active at confirm time. Key it on documentId ONLY — never on
// `annotations` or its array identity, which App.svelte recomputes on every
// store change and would silently cancel the user's armed confirm each time
// Claude posts a comment on the document they are reviewing.
$effect(() => {
  // read filter state to establish reactivity
  void filterType;
  void filterAuthor;
  void filterStatus;
  void documentId;
  bulkConfirmRequested = null;
});

// Notify parent of filter changes (enables filter-aware annotation counts in OutlinePanel)
$effect(() => {
  onFilterChange?.(filterType, filterAuthor, filterStatus);
});

// #1824 item G: filters silently persisted across a document switch — SidePanel
// is mounted once (same display-toggle shape as the bulk-confirm effect
// above), so switching tabs while "Comments only" is active hid every
// annotation in the newly-active document with no visible reason. A SECOND,
// INDEPENDENT effect, deliberately not folded into the reset-bulk-confirm
// effect above: that one reads all three filter values as its own dependency
// (#1772, so an armed bulk confirm clears on a filter change too), and
// writing the filters from inside it would make it self-dependent —
// every write re-triggers the same effect, and the filter bar becomes
// permanently unsettable. This effect reads ONLY documentId.
$effect(() => {
  void documentId;
  filterType = "all";
  filterAuthor = "all";
  filterStatus = "all";
});

// Replies: observe Y.Map(annotationReplies)
let repliesMap = $state(new Map<string, AnnotationReply[]>());

$effect(() => {
  if (!ydoc) {
    repliesMap = new Map();
    return;
  }

  const ymap = ydoc.getMap(Y_MAP_ANNOTATION_REPLIES);

  function rebuild() {
    const grouped = new Map<string, AnnotationReply[]>();
    ymap.forEach((value) => {
      const reply = value as AnnotationReply;
      if (reply && typeof reply === "object" && reply.annotationId) {
        const list = grouped.get(reply.annotationId) ?? [];
        list.push(reply);
        grouped.set(reply.annotationId, list);
      }
    });
    for (const list of grouped.values()) {
      list.sort((a, b) => a.timestamp - b.timestamp);
    }
    repliesMap = grouped;
  }

  rebuild();
  ymap.observe(rebuild);
  return () => ymap.unobserve(rebuild);
});

// Single-pass filtering + categorization
const filteredData = $derived.by(() => {
  const filtered: Annotation[] = [];
  const allPending: Annotation[] = [];

  for (const a of annotations) {
    if (a.status === "pending") allPending.push(a);
    let matchType: boolean;
    if (filterType === "all") matchType = true;
    else if (filterType === "with-replacement") matchType = a.suggestedText !== undefined;
    else matchType = a.type === filterType;
    // The chip is labelled "Imported" and carries the import pip, so a promoted
    // import hiding from it while its own card reads "From: <reviewer>" is the
    // same contradiction #1714 is about, one surface over. The consequence is
    // real and accepted: the "You" chip correspondingly does NOT claim a record
    // the user owns and is the only one who can edit. The chip agrees with the
    // card, which is the axis a person reads.
    const matchAuthor = filterAuthor === "all" || getDisplayAuthor(a) === filterAuthor;
    const matchStatus = filterStatus === "all" || a.status === filterStatus;
    if (matchType && matchAuthor && matchStatus) filtered.push(a);
  }

  // Rendered lists are sorted by the user's chosen mode (#1056); default is
  // document-anchor position. The review/bulk lists keep arrival order — only
  // their counts and membership matter, not their sequence.
  const pending = sortAnnotations(
    filtered.filter((a) => a.status === "pending"),
    sortMode,
  );
  const reviewPending = filtered.filter(isPendingReviewTarget);
  const resolved = sortAnnotations(
    filtered.filter((a) => a.status !== "pending"),
    sortMode,
  );
  const reviewAllPending = annotations.filter(isPendingReviewTarget);

  return { filtered, pending, reviewPending, resolved, allPending, reviewAllPending };
});

// The structural backstop for the armed bulk confirm, mirroring promoteConfirm's
// `size > 0` term (#1444). BulkActions renders nothing below two pending review
// targets, so an arm can outlive its own bar: arm "Accept All (2)", let Claude
// resolve one, and the row unmounts with the flag still set — then the next
// comment re-mounts the bar straight into the confirm branch, `bind:confirmRef`
// re-binds, the focus effect fires and Enter is parked on "accept every pending
// annotation" nobody asked for. This term MASKS that; the effect below is what
// resets it. Both are needed — user effects flush after the render effects, so
// without the mask the bar gets one frame in the confirm branch, which is a
// frame in which the focus effect above can fire. The threshold is the same
// count as the {#if} in BulkActions.svelte.
const bulkConfirm = $derived(filteredData.reviewPending.length > 1 ? bulkConfirmRequested : null);

// ...and the reset the mask is a backstop for. Masking alone would only hide the
// flag while the bar is down: cross back over the threshold and it returns,
// re-mounting into the confirm branch with nothing armed. The second reset site,
// alongside the documentId/filter effect above.
//
// Reading `reviewPending.length` here does NOT make this an annotations-keyed
// reset — the write is on the <= 1 branch only, which is precisely where there
// is no bar to keep armed. An arriving comment moves the length from 2 to 3 and
// this effect writes nothing, so the armed confirm survives it (#1772).
$effect(() => {
  if (filteredData.reviewPending.length <= 1) bulkConfirmRequested = null;
});

const agentLabel = createAgentLabel();

const hasFilters = $derived(
  filterType !== "all" || filterAuthor !== "all" || filterStatus !== "all",
);

const filterLabel = $derived.by(() => {
  if (!hasFilters) return "All";
  const parts: string[] = [];
  if (filterType !== "all") {
    const labels: Record<FilterType, string> = {
      all: "All",
      highlight: "Highlights",
      comment: "Comments",
      note: "Notes",
      "with-replacement": "With replacement",
    };
    parts.push(labels[filterType]);
  }
  if (filterAuthor !== "all") {
    const labels: Record<FilterAuthor, string> = {
      all: "Anyone",
      // The same text as FilterBar's agent chip: "AI" while local models are
      // on (Label decision L3 of 2026-11-17, AL-3), the family label dark.
      claude: BYO_MODELS_ENABLED ? AI_FILTER_LABEL : agentLabel.family,
      user: "You",
      import: "Imported",
    };
    parts.push(labels[filterAuthor]);
  }
  if (filterStatus !== "all") {
    const labels: Record<FilterStatus, string> = {
      all: "Any status",
      pending: "Pending",
      accepted: "Accepted",
      // A user's resolved comment is stored as `dismissed` (#2360).
      dismissed: "Dismissed/resolved",
    };
    parts.push(labels[filterStatus]);
  }
  return parts.join(" · ") || "All";
});

// `review` is a prop now (lifted to App.svelte) — see App.svelte for the single
// useAnnotationReview() instantiation that both rails share.

// Scroll container reset on filter change
let didMountFilters = false;
$effect(() => {
  // track filter state — these are the ONLY reactive deps for this effect
  void filterType;
  void filterAuthor;
  void filterStatus;

  if (!didMountFilters) {
    didMountFilters = true;
    return;
  }

  // Use untrack so reads of activeAnnotationId and scrollContainerEl don't
  // make this effect re-fire when an annotation is clicked (only filter
  // changes should trigger scroll-reset logic).
  untrack(() => {
    if (activeAnnotationId) {
      const card = document.querySelector(`[data-testid="annotation-card-${activeAnnotationId}"]`);
      if (card) {
        card.scrollIntoView({ block: "center" });
        return;
      }
      console.warn(
        `[tandem] SidePanel: active annotation ${activeAnnotationId} not found on filter change; scrolling to top`,
      );
    }
    scrollContainerEl?.scrollTo({ top: 0 });
  });
});

// Scroll to and flash annotation card when activeAnnotationId changes externally
$effect(() => {
  const aid = activeAnnotationId;
  if (!aid) return;
  const sb = scrollBehavior;
  // Under reduced motion the flash keyframe resolves to `animation: none`, so
  // its `animationend` never fires — adding the class would be visually inert and
  // strand the listener. Skip the flash entirely (still scroll into view). Checked
  // in JS because a CSS `@media` can't gate this imperative class toggle.
  const motionOff =
    reduceMotion ||
    (typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches);

  const timer = setTimeout(() => {
    const card = document.querySelector(`[data-testid="annotation-card-${aid}"]`);
    if (!card) {
      console.warn(
        `[tandem] SidePanel: active annotation ${aid} not found after 50ms delay; scroll-to-card skipped`,
      );
      return;
    }
    card.scrollIntoView({ behavior: sb, block: "nearest" });
    if (motionOff) return;
    card.classList.add("tandem-annotation-flash");
    // The card root now also carries the cardMotion in/out transitions. Svelte 5
    // drives those via the Web Animations API, which emits no `animationend`, so
    // in practice only our flash keyframe reaches this listener — but match on the
    // keyframe name (substring: Svelte scopes it `svelte-<hash>-tandem-annotation-flash`)
    // and remove manually, so it stays correct even if that mechanism changes.
    const onEnd = (e: Event) => {
      if (!(e as AnimationEvent).animationName.includes("tandem-annotation-flash")) return;
      card.classList.remove("tandem-annotation-flash");
      card.removeEventListener("animationend", onEnd);
    };
    card.addEventListener("animationend", onEnd);
  }, 50);

  return () => clearTimeout(timer);
});

const handleEdit = (id: string, newContent: string) => editAnnotation(ydoc, id, newContent);
const handleSendToClaude = (id: string) => sendNoteToClaude(ydoc, id, tandemMode);
const handleRemove = (id: string) => {
  // A removed id must leave the resolved set, or the tutorial reads it as a
  // review made on another tab (see `forgetResolved`). Only once the remove
  // succeeded: a failed one leaves the record, and it keeps its Undo.
  void removeAnnotation(id, documentId).then((ok) => {
    if (ok) review.forgetResolved(id);
  });
};
const handleReply = (id: string, text: string) => replyToAnnotation(id, text, documentId);

// A1/A10 (Phase 4 / #798). Exit-direction ledger: a card resolved via Accept
// settles upward, via Reject slides right; a card that merely leaves the list
// (filtered out, removed) has no entry → neutral fade. The stamp is set
// synchronously *before* the status flip that triggers the outro, and
// `cardExit` reads-and-clears it, so the value is always fresh and the Map
// never accumulates stale entries. Plain Map (not $state): it's an imperative
// side channel for the transition, never rendered.
const exitModes = new Map<string, "accept" | "dismiss">();
function handleAcceptAnimated(id: string) {
  exitModes.set(id, "accept");
  review.handleAccept(id);
}
function handleDismissAnimated(id: string) {
  exitModes.set(id, "dismiss");
  review.handleDismiss(id);
}
// Resolve (#2360) is the user closing their own comment: same write as Dismiss,
// but it settles upward like a completion rather than sliding off as a rejection.
function handleResolveAnimated(id: string) {
  exitModes.set(id, "accept");
  review.handleDismiss(id);
}

// ---- Native annotation context menu (#999 / #923 Phase 3) ----------------
// Tauri-only; in the browser the native WebView menu is left alone. A single
// delegated `contextmenu` listener on the list container resolves the card via
// `closest('[data-annotation-id]')`. The annotation id stays webview-side (the
// gesture singleton captures a `run` closure); only booleans cross IPC. The
// shared listener (refcounted across SidePanel + MarginColumn) routes the
// emitted action id back into `run`, which RE-READS the live annotation and
// re-validates the predicate before acting — the right-click snapshot is never
// trusted (the modal popup can be held open across a status change).
let listEl: HTMLDivElement | undefined = $state();

// Reactive open-request forwarded to the targeted card's `openRequest` prop so
// Reply…/Edit… open the in-card composer/editor. Whole-object replacement (not
// in-place mutation) so the per-card ternary re-evaluates; `nonceSeq` is a plain
// monotonic counter (read only at write time).
let cardOpenRequest = $state<{ id: string; kind: "edit" | "reply"; nonce: number } | null>(null);
let nonceSeq = 0;

function liveAnnotation(id: string): Annotation | undefined {
  return annotations.find((a) => a.id === id);
}

// The licence refuses the AI (#1521). Declared above the dispatch closure,
// which reads it when it RUNS, so a menu held open across the flip is
// re-checked. Card mounts pass `canX(ann, false)` (does this card type ever offer
// the action?) plus `aiDisabled`, so the button stays and renders disabled.
const aiDisabled = $derived(licenseStore.ui.aiOff);

// Route an emitted action through the shared re-validating dispatcher. Captures the id
// (string only) + this panel's handlers; reply/edit open the in-card composer/editor via
// the reactive `cardOpenRequest` nonce.
function dispatchAnnotationAction(
  id: string,
): (action: Parameters<typeof runAnnotationAction>[0]) => void {
  return (action) => {
    const ann = liveAnnotation(id);
    if (!ann) return; // deleted while the menu was open → no-op
    runAnnotationAction(
      action,
      ann,
      {
        accept: handleAcceptAnimated,
        dismiss: handleDismissAnimated,
        resolve: handleResolveAnimated,
        sendToClaude: handleSendToClaude,
        remove: handleRemove,
        openEdit: (i) => (cardOpenRequest = { id: i, kind: "edit", nonce: ++nonceSeq }),
        openReply: (i) => (cardOpenRequest = { id: i, kind: "reply", nonce: ++nonceSeq }),
      },
      aiDisabled,
      repliesMap.get(id)?.length ?? 0,
    );
  };
}

async function handleAnnotationContextMenu(e: MouseEvent) {
  if (!isTauriRuntime()) return; // browser → native menu
  const el = (e.target as Element | null)?.closest("[data-annotation-id]");
  const id = el?.getAttribute("data-annotation-id");
  if (!id) return; // right-click on rail chrome / empty space → native menu
  const ann = liveAnnotation(id);
  if (!ann) return;

  e.preventDefault();
  e.stopPropagation();
  await openAnnotationContextMenu(
    ann,
    dispatchAnnotationAction(id),
    aiDisabled,
    review.isTargetLost(ann.id),
    repliesMap.get(ann.id)?.length ?? 0,
  );
}

// Delegated contextmenu listener on the list container (attached imperatively so
// the a11y analyzer doesn't demand a tabindex on role="list").
$effect(() => {
  const el = listEl;
  if (!el) return;
  el.addEventListener("contextmenu", handleAnnotationContextMenu);
  return () => el.removeEventListener("contextmenu", handleAnnotationContextMenu);
});

// Subscribe to the shared (refcounted) annotation action listener for this
// panel's whole lifetime (SidePanel is always mounted — CSS display toggle).
$effect(() => subscribeAnnotationActions());

function handleBulk(status: "accepted" | "dismissed") {
  for (const ann of filteredData.reviewPending) review.resolveAnnotation(ann.id, status);
  bulkConfirmRequested = null;
}

// Batch-promote selection for imported notes (W8). Set lives in SidePanel
// so cards stay presentational; the promoted set re-renders on every
// annotation list change but we prune stale ids in an effect rather than
// inline so prune isn't a render-time side effect.
let selectedImportIds = $state(new Set<string>());

// #1444: batch promote is the one bulk action with no undo — promotedAnnotation
// rewrites author "import" -> "user", so the user is attributed as the author of
// text they did not write, in bulk. It used to lean on a solid accent fill as
// its only "this is consequential" signal; that fill is gone, so it gets a real
// gate instead. Kept OFF bulkConfirm on purpose: BulkActions branches on
// `{#if bulkConfirm}` truthiness, so a third value there would render its row as
// "Reject N annotations?" wired to the dismiss path.
//
// The confirm sentence names a COUNT, so any change to the selection
// invalidates it — every mutation site therefore resets the flag (there are
// four: toggle, clear, prune, promote). The derived's `size > 0` term is a
// structural backstop, NOT the reset: it only masks a stale `true` while the
// bar is unmounted. Relying on it alone was a bug — Clear left the flag set,
// and re-checking a single import re-mounted the bar straight into the confirm
// branch, warning text and stolen focus included, with nothing requested.
//
// Clear is no longer rendered during the confirm (the row is swapped whole, for
// width), so its reset is currently only reachable from the rest state, where
// the flag is already false. It stays anyway: the four sites are one invariant —
// a selection change invalidates a pending confirm — and which of them the
// markup happens to expose is not something this state should depend on.
let promoteConfirmRequested = $state(false);
const promoteConfirm = $derived(promoteConfirmRequested && selectedImportIds.size > 0);

$effect(() => {
  // Prune against the FILTERED visible list, not the raw annotations list:
  // if FilterBar hides imports, the BatchPromoteBar must clear too, otherwise
  // the user sees "N selected / Send N to Claude" with no visible cards.
  // Raw `author`, not `getDisplayAuthor` (#1714), here and at its twin on the
  // checkbox gate further down — this asks "may this record still be promoted",
  // which is a STORAGE question. `promotedAnnotation` rewrites the author AND
  // retypes `note -> comment` in one write, so an already-promoted record fails
  // the `type` half regardless of which author accessor is used.
  const validIds = new Set(
    filteredData.pending.filter((a) => a.author === "import" && a.type === "note").map((a) => a.id),
  );
  // Read+write of selectedImportIds is wrapped in untrack() so the reactive
  // write doesn't re-trigger this effect and cause a double-run loop.
  untrack(() => {
    const pruned = new Set([...selectedImportIds].filter((id) => validIds.has(id)));
    if (pruned.size !== selectedImportIds.size) {
      selectedImportIds = pruned;
      promoteConfirmRequested = false;
    }
  });
});

function toggleImportSelection(id: string) {
  const next = new Set(selectedImportIds);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedImportIds = next;
  promoteConfirmRequested = false;
}

function handleBatchPromote() {
  // Promoting turns private notes into comments Claude reads (#1521).
  if (aiDisabled) return;
  const ids = Array.from(selectedImportIds);
  promoteNotesToComments(ydoc, ids, tandemMode);
  selectedImportIds = new Set();
  promoteConfirmRequested = false;
}

function handleClearSelection() {
  selectedImportIds = new Set();
  promoteConfirmRequested = false;
}

// Deselect the active annotation when the user clicks empty rail background (not
// a card). Mirrors the Escape-key deselect — a pointer affordance for the same
// intent. `target === currentTarget` restricts this to the list container's own
// background, so clicks that land on a card or the "resolved" summary pass
// through untouched.
function handleRailBackgroundClick(e: MouseEvent) {
  if (e.target !== e.currentTarget) return;
  onActiveAnnotationChange(null);
}
</script>

<div
  bind:this={scrollContainerEl}
  data-testid="annotation-list-scroll-container"
  class="tandem-scroll-fade-y"
  use:scrollFade={"y"}
  style="width: 100%; background: var(--tandem-surface-muted); display: flex; flex-direction: column; overflow-y: auto;"
>
  <!-- Store read-only banner: shown when the annotation store is locked by another Tandem instance -->
  {#if storeReadOnly && !storeReadOnlyDismissed}
    <div
      data-testid="store-readonly-banner"
      style="padding: 10px 14px; margin: 10px 14px 0; background: {warningStateColors.background}; border: 1px solid {warningStateColors.border}; border-radius: var(--tandem-r-4); font-size: var(--tandem-text-xs); color: {warningStateColors.color}; display: flex; flex-direction: column; gap: var(--tandem-space-2);"
    >
      <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 10px;">
        <span>
          Annotation store is read-only — another Tandem instance holds the lock. Annotations
          won't be saved. Close the other instance, or reclaim the lock if no other instance is
          running.
        </span>
        <div style="display: flex; flex-shrink: 0; gap: var(--tandem-space-1);">
          <button
            data-testid="store-readonly-reclaim"
            onclick={handleStoreReclaim}
            disabled={storeReclaiming}
            style="flex-shrink: 0; font-size: var(--tandem-text-xs); padding: 2px 8px; border: 1px solid {warningStateColors.border}; border-radius: var(--tandem-r-2); background: none; color: {warningStateColors.color}; cursor: {storeReclaiming ? 'wait' : 'pointer'}; font-weight: 500;"
          >
            {storeReclaiming ? "Reclaiming…" : "Reclaim"}
          </button>
          <button
            data-testid="store-readonly-dismiss"
            onclick={handleStoreReadOnlyDismiss}
            style="flex-shrink: 0; font-size: var(--tandem-text-xs); padding: 2px 8px; border: none; border-radius: var(--tandem-r-2); background: none; color: {warningStateColors.color}; cursor: pointer; font-weight: 500;"
          >
            Dismiss
          </button>
        </div>
      </div>
      {#if storeReclaimError}
        <div
          data-testid="store-readonly-reclaim-error"
          role="alert"
          style="font-size: var(--tandem-text-2xs); color: var(--tandem-error-fg-strong);"
        >
          {storeReclaimError}
        </div>
      {/if}
    </div>
  {/if}

  <!-- Header -->
  <div style="padding: var(--tandem-space-3) var(--tandem-space-4); border-bottom: 1px solid var(--tandem-border);">
    <!-- #1382: no "Annotations" title — the rail tab directly above says it,
         and the region is named independently (`role="complementary"
         aria-label="Annotations and chat"` in App.svelte), so deleting the
         heading leaves nothing unnamed.

         The count is NOT redundant with the tab badge and must stay: that badge
         hides on the active tab, and it counts a strict subset (see #1382).
         `aria-hidden` because the live region below already speaks it. No
         heading element either — an <h3> whose only child is an `aria-hidden`
         pill has no accessible text in ANY state, so it would trip axe's
         `empty-heading` (live: see the disabled-rules list in
         tests/e2e/accessibility.spec.ts). -->
    <div style="display: flex; align-items: center;">
      {#if filteredData.allPending.length > 0}
        <span
          aria-hidden="true"
          style="padding: 1px 6px; font-size: var(--tandem-text-xs); background: var(--tandem-accent); color: var(--tandem-accent-fg); border-radius: var(--tandem-r-pill);"
        >
          {filteredData.allPending.length}
        </span>
      {/if}
      <span
        aria-live="polite"
        style="position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0);"
      >
        {filteredData.allPending.length} pending annotation{filteredData.allPending.length !== 1
          ? "s"
          : ""}
      </span>
      <!-- `margin-left: auto`, not the row's old `justify-content:
           space-between`. The leading item is now conditional, so
           `space-between` can't be trusted to hold these right: with the pill
           absent it parked the lone controls div at flex-start, and they
           snapped to the left edge and back each time the pending count
           crossed 0/1. (The `aria-live` span above is `position: absolute`, so
           it is out of flow and not a flex item at all.) -->
      <div
        style="display: flex; align-items: center; gap: var(--tandem-space-2); margin-left: auto;"
      >
        <button
          data-testid="annotation-sort-toggle"
          onclick={toggleSortMode}
          title={sortMode === "position"
            ? "Sorted by position in document. Click to sort oldest first."
            : "Sorted oldest first. Click to sort by position in document."}
          aria-label={sortMode === "position"
            ? "Annotations sorted by position in document. Switch to oldest first."
            : "Annotations sorted oldest first. Switch to position in document."}
          style="display: flex; align-items: center; gap: 4px; background: none; border: 1px solid var(--tandem-border); border-radius: var(--tandem-r-pill); padding: 3px 10px; font-size: var(--tandem-text-xs); color: var(--tandem-fg-subtle); cursor: pointer; white-space: nowrap;"
        >
          <span style="font-size: 9px; opacity: 0.7;" aria-hidden="true">⇅</span>
          <span>{sortMode === "position" ? "Position" : "Oldest"}</span>
        </button>
        <button
          data-testid="filter-bar-toggle"
          aria-expanded={filterBarOpen}
          onclick={() => (filterBarOpen = !filterBarOpen)}
          style="display: flex; align-items: center; gap: 4px; background: none; border: 1px solid var(--tandem-border); border-radius: var(--tandem-r-pill); padding: 3px 10px; font-size: var(--tandem-text-xs); color: var(--tandem-fg-subtle); cursor: pointer; white-space: nowrap;"
        >
          <span>{filterLabel} {filteredData.filtered.length}</span>
          <span style="font-size: 9px; opacity: 0.7;">▾</span>
          <span>Filter</span>
        </button>
      </div>
    </div>
  </div>

  <!-- Filters -->
  <FilterBar
    {filterType}
    {filterAuthor}
    {filterStatus}
    {hasFilters}
    open={filterBarOpen}
    onToggleOpen={() => (filterBarOpen = !filterBarOpen)}
    onSetFilterType={(v) => { filterType = v; }}
    onSetFilterAuthor={(v) => { filterAuthor = v; }}
    onSetFilterStatus={(v) => { filterStatus = v; }}
    onClearFilters={() => {
      filterType = "all";
      filterAuthor = "all";
      filterStatus = "all";
    }}
  />

  <!-- Apply as tracked changes (docx only) -->
  <div style="padding: var(--tandem-space-1) var(--tandem-space-4) 0;">
    <ApplyChangesButton {annotations} {activeDocFormat} {documentId} />
  </div>

  <!-- Batch-promote bar: appears when one or more imported notes are checked. -->
  <BatchPromoteBar
    selectedCount={selectedImportIds.size}
    {promoteConfirm}
    bind:confirmRef={promoteConfirmBtnEl}
    onPromote={() => (promoteConfirmRequested = true)}
    onConfirmPromote={handleBatchPromote}
    onCancelPromote={() => (promoteConfirmRequested = false)}
    onClear={handleClearSelection}
    {reduceMotion}
    {aiDisabled}
  />

  <!-- Bulk actions -->
  <BulkActions
    {bulkConfirm}
    pendingCount={filteredData.reviewPending.length}
    allPendingCount={filteredData.reviewAllPending.length}
    bind:confirmRef={confirmBtnEl}
    onConfirmAccept={() => handleBulk("accepted")}
    onConfirmDismiss={() => handleBulk("dismissed")}
    onCancel={() => (bulkConfirmRequested = null)}
    onRequestAccept={() => (bulkConfirmRequested = "accept")}
    onRequestDismiss={() => (bulkConfirmRequested = "dismiss")}
    {reduceMotion}
  />

  <!-- Annotation list -->
  <!-- Empty state lives outside role="list" — role="list" must only contain role="listitem" children -->
  {#if filteredData.filtered.length === 0}
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      style="padding: var(--tandem-space-3); flex: 1;"
      aria-live="polite"
      onclick={handleRailBackgroundClick}
    >
      <p style="font-size: var(--tandem-text-base); color: var(--tandem-fg-subtle); margin-top: 8px;">
        {hasFilters
          ? "No annotations match filters."
          : `No annotations yet.${documentId ? "" : " Open a document to get started."}`}
      </p>
    </div>
  {:else}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    bind:this={listEl}
    style="padding: var(--tandem-space-3); flex: 1;"
    role="list"
    aria-label="Annotations"
    onclick={handleRailBackgroundClick}
  >
      {#each filteredData.pending as ann (ann.id)}
        {@const isTarget = activeAnnotationId === ann.id}
        <!-- `canX(ann, false)`: does this card type ever offer the action? The
             licence applies through `aiDisabled`, which disables rather than
             hides the button (Critical Rule 7). -->
        <AnnotationCard
          annotation={ann}
          replies={repliesMap.get(ann.id) ?? []}
          isReviewTarget={isTarget}
          claudeTyping={claudeWorkingAnnotationId === ann.id}
          lifecycleMotion={true}
          {reduceMotion}
          {exitModes}
          onAccept={canAccept(ann) ? handleAcceptAnimated : undefined}
          onDismiss={canDismiss(ann) ? handleDismissAnimated : undefined}
          onRemove={canRemove(ann) ? handleRemove : undefined}
          onResolve={canResolve(ann) ? handleResolveAnimated : undefined}
          onSendToClaude={canSendToClaude(ann, false) ? handleSendToClaude : undefined}
          onEdit={canEdit(ann) ? handleEdit : undefined}
          onReply={canReply(ann, false) ? handleReply : undefined}
          onAcceptReplySuggestion={ann.type === "comment" ? review.acceptReplySuggestion : undefined}
          targetLost={review.isTargetLost(ann.id)}
          openRequest={cardOpenRequest?.id === ann.id ? cardOpenRequest : null}
          onClick={() => review.scrollToAnnotation(ann)}
          selected={selectedImportIds.has(ann.id)}
          onToggleSelect={ann.author === "import" && ann.type === "note"
            ? toggleImportSelection
            : undefined}
          {aiDisabled}
        />
      {/each}
      {#if filteredData.resolved.length > 0}
        <details style="margin-top: 12px;">
          <summary style="font-size: 12px; color: var(--tandem-fg-subtle); cursor: pointer;">
            {filteredData.resolved.length} resolved
          </summary>
          <div role="list" aria-label="Resolved annotations">
            {#each filteredData.resolved as ann (ann.id)}
              <!-- `aiDisabled={false}`: a resolved card offers no AI action, so
                   the licence has nothing to disable here. -->
              <AnnotationCard
                annotation={ann}
                replies={repliesMap.get(ann.id) ?? []}
                {reduceMotion}
                onUndo={review.undoResolveAnnotation}
                undoable={review.getRecentlyResolved().has(ann.id)}
                onRemove={canRemove(ann) ? handleRemove : undefined}
                onClick={() => review.scrollToAnnotation(ann)}
                aiDisabled={false}
              />
            {/each}
          </div>
        </details>
      {/if}
  </div>
  {/if}
</div>

<style>
  @keyframes tandem-annotation-flash {
    0% {
      background-color: color-mix(in srgb, var(--tandem-accent) 20%, transparent);
    }
    100% {
      background-color: transparent;
    }
  }

  :global(.tandem-annotation-flash) {
    animation: tandem-annotation-flash 0.8s ease-out;
  }

  @media (prefers-reduced-motion: reduce) {
    :global(.tandem-annotation-flash) {
      animation: none;
    }
  }

  :global(body.tandem-reduce-motion .tandem-annotation-flash) {
    animation: none;
  }
</style>
