import type { Editor as TiptapEditor } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import { untrack } from "svelte";
import { toPmPos } from "../../shared/positions/types";
import { CHAT_QUOTE_CAP, cutQuote } from "../../shared/snapshot";
import type { Annotation, CapturedAnchor } from "../../shared/types";
import { isInThemedMenu } from "../context-menu/themed-menu.svelte";
import { flatTextForPmRange, pmSelectionToFlat } from "../positions";
import { escapeIsClaimed } from "../utils/escape-owner";

/**
 * What the right rail is currently SHOWING, as opposed to whether it is shown.
 *
 * ADR-035 Unit 10c. `createLayoutModel` (Unit 10b) owns rail visibility and
 * which of the two fixed tabs is selected; this owns the two things that live
 * inside the rail and outlive a switch between those tabs: the transient chat reveal
 * with its captured selection anchor, and the annotation-review selection. Of these,
 * only the anchor outlives a switch to another document, and it knows which it is from.
 *
 * **Why a sibling module rather than a fold into `createLayoutModel`.** The
 * first draft argued that `createLayoutModel` is chartered as a store over
 * *persisted* settings and that unpersisted state therefore belongs elsewhere.
 * That argument is recorded here because it is wrong twice over and someone
 * will reach for it again: the premise is false (`pendingAnnotationBadge`
 * derives from an injected annotation list and is neither persisted nor seeded
 * from a setting), and it does not discriminate — "layout means over settings"
 * disqualifies a sibling in `layout/` just as thoroughly. The two reasons that
 * do discriminate:
 *
 * 1. **Effect and listener ownership.** `createLayoutModel` registers zero
 *    effects and zero listeners; it is derivations plus actions. This model owns
 *    several `$effect`s and two capture-phase `window` listeners with a teardown.
 * 2. **Scope.** `activeAnnotationId` is per-document. Every member of
 *    `createLayoutModel` is app-global.
 *
 * Within `layout/`, `editor-stage.svelte.ts` is the `$effect` precedent (it
 * returns no teardown); the teardown-returning window-listener precedent is
 * `hooks/useDocumentWorkspace.svelte.ts`.
 *
 * **A factory, not a module singleton**, so the effects register in the
 * caller's effect root and tear down with the component.
 *
 * **Every injected read is a thunk, and that is not style.** Four of them break
 * silently as by-value captures: a frozen `activeTabId` gives a quote the wrong
 * document, a frozen
 * `effectiveRightVisible` makes the reveal never or always open, a frozen
 * `findBarOpen` re-creates the exact stray-deselect bug its guard was written
 * for, and `editor` is `$state(null)` at mount — so a by-value capture is
 * *guaranteed* permanently null and Escape would stop returning focus to the
 * editor.
 */
export interface RailContentOptions {
  /** Is the right rail pinned open? A reveal only opens over a rail that is not. */
  getEffectiveRightVisible: () => boolean;
  /** Is the find bar open? Suppresses the Escape deselect — see `onEscapeDeselect`. */
  getFindBarOpen: () => boolean;
  /** The live editor, or null before mount. */
  getEditor: () => TiptapEditor | null;
  /** The active document id, used to close a reveal that has outlived its document. */
  getActiveTabId: () => string | null;
  /** The open documents' ids, or null while they are not known. A quote ends with its document. */
  getOpenDocumentIds: () => string[] | null;
  /** The annotations currently rendered. */
  getVisibleAnnotations: () => Annotation[];
  /** First remaining review target, for `activeOrFirstPending`'s fallback branch. */
  getFirstReviewTarget: () => Annotation | undefined;
  /** Is chat set to the local model? Null while it is not known. See the effect that reads it. */
  getLocalPeriodNow?: () => boolean | null;
  /** Escape closed the reveal: let go of whatever else is holding the rail open. */
  onEscapeClose?: () => void;
}

export interface RailContentModel {
  /** Is the transient chat reveal open? */
  readonly revealOpen: boolean;
  /** Selection anchor attached to the next chat message, if any. */
  readonly capturedAnchor: CapturedAnchor | null;
  /** The annotation the review UI is focused on. */
  readonly activeAnnotationId: string | null;
  /**
   * `null` when the user takes the quote off: nothing selected so far goes along
   * unseen. Going back to the composer still shows a newer selection as the quote.
   */
  setCapturedAnchor(anchor: CapturedAnchor | null): void;
  /** The quote went with a message. Its selection is used up, one made after it is not. */
  quoteSent(): void;
  /** Let go of a quote from a document that is not the one on screen. */
  dropForeignQuote(): void;
  /** The document `capturedAnchor` is from, or null without one. */
  readonly quoteDocumentId: string | null;
  /**
   * What a chat message sent now is about: the quote's own document, else the shown
   * one. With no quote on show it takes what is selected now, in case the message
   * was written before it; a quote on show is what goes.
   */
  chatContext(): { documentId: string | null; anchor: CapturedAnchor | null };
  setActiveAnnotationId(id: string | null): void;
  /**
   * Open the reveal over a collapsed rail, remembering which document it belongs
   * to. Escape then focuses `returnFocusTo()`, or the editor without one.
   */
  openReveal(returnFocusTo?: () => HTMLElement | null): void;
  /** Tear the reveal down. Idempotent. */
  closeReveal(): void;
  /**
   * Attach the editor's current selection to the next chat message, where the user
   * sees it. A selection already sent, or taken off its message, is left alone
   * unless `again`.
   */
  captureSelectionForChat(options?: { again?: boolean }): void;
  /** The focused annotation, or the first review target when nothing is focused. */
  activeOrFirstPending(): Annotation | undefined;
}

export function createRailContentModel(opts: RailContentOptions): RailContentModel {
  // Command-driven Chat-only float. Unlike the hover float (`rail-float.svelte.ts`), this never
  // mutates saved panel visibility and has an explicit send/Escape/outside/
  // tab/pin lifecycle.
  let chatReveal = $state(false);
  // **Deliberately a plain variable, not `$state`, and it must not appear on
  // the interface.** It is a write-once companion read in exactly one place,
  // under a guard that reads `chatReveal` first. A getter over a plain `let` is
  // a permanently frozen read, which is the failure this comment exists to stop
  // someone from introducing while "finishing" the interface.
  //
  // The reason is NOT that promoting it would change the effect's dependency
  // set into a self-trigger. That was the plan's stated risk and it is wrong:
  // the document-switch effect already writes one of its own dependencies
  // (`chatReveal`, read unconditionally) and converges anyway.
  let chatRevealDocumentId: string | null = null;
  // Plain for the same reason: read once, when Escape closes the reveal.
  let returnFocus: (() => HTMLElement | null) | undefined;
  let capturedAnchor = $state<CapturedAnchor | null>(null);
  // Its positions mean nothing in another document, and one can open while a message
  // is being written.
  let capturedAnchorDocumentId: string | null = null;
  // The selection on screen was sent, or the user took its quote off. It stays
  // highlighted, and without this it would go along with every later message.
  // Plain, not `$state`: a Tiptap handler writes it (see `src/client/CLAUDE.md`),
  // and it is read only when something asks to capture.
  let selectionSettled = false;
  // Did the user select anew after the quote on show was taken? Plain, as above.
  let selectedSinceQuote = false;
  let activeAnnotationId = $state<string | null>(null);

  function closeReveal(): void {
    if (!chatReveal) return;
    chatReveal = false;
    chatRevealDocumentId = null;
    returnFocus = undefined;
  }

  function openReveal(returnFocusTo?: () => HTMLElement | null): void {
    // A command reveal is intentionally independent from hover-float state and
    // saved rail/Solo preferences. Pinned rails simply switch to Chat, so this
    // is a no-op when the rail is already up.
    if (opts.getEffectiveRightVisible()) return;
    chatRevealDocumentId = opts.getActiveTabId();
    returnFocus = returnFocusTo;
    chatReveal = true;
  }

  function captureSelectionForChat({ again = false }: { again?: boolean } = {}): void {
    if (again || !selectionSettled || selectedSinceQuote) captureSelection();
  }

  function captureSelection(): void {
    const editor = opts.getEditor();
    if (!editor) return;
    const { from, to } = editor.state.selection;
    if (from === to) return;
    const range = pmSelectionToFlat(editor.state.doc, { from: toPmPos(from), to: toPmPos(to) });
    // The server's text at that range, not `textBetween`, which leaves out heading
    // marks and joins the words around a line break: the AI can read the rest of a
    // cut quote by its offsets, and the two have to agree.
    const text = flatTextForPmRange(editor.state.doc, toPmPos(from), toPmPos(to));
    if (!text.trim()) return;
    selectedSinceQuote = false;
    capturedAnchorDocumentId = opts.getActiveTabId();
    capturedAnchor = {
      ...range,
      // Keeps the in-band ellipsis that annotations shed in #1486, deliberately.
      // Not because it stays on this machine — it is rendered in the message
      // history and travels to the AI in the `tandem_checkInbox` payload — but
      // because nothing ever writes it BACK into the document. That is the whole
      // of why the ellipsis was dangerous on annotations: undo restored it as
      // three literal characters. With no restore path there is no such hazard,
      // and a visible "there's more" is worth more to a reader than a flag.
      // `SnapshotBearing` requires an `id` specifically so this cannot be handed
      // to `isSnapshotTruncated` by mistake — see `shared/snapshot.ts`.
      textSnapshot: cutQuote(text, CHAT_QUOTE_CAP),
    };
  }

  function setCapturedAnchor(anchor: CapturedAnchor | null): void {
    capturedAnchorDocumentId = opts.getActiveTabId();
    capturedAnchor = anchor;
    if (!anchor) selectionSettled = true;
  }

  function quoteSent(): void {
    capturedAnchor = null;
    if (!selectedSinceQuote) selectionSettled = true;
  }

  // A new selection is one the user made: an edit, theirs or a remote one, also
  // moves the selection, and its transaction changes the document. Dropping dragged
  // text does both at once, and leaves it selected.
  $effect(() => {
    const editor = opts.getEditor();
    if (!editor) return;
    const onSelection = ({ transaction }: { transaction: Transaction }) => {
      if (transaction.docChanged && transaction.getMeta("uiEvent") !== "drop") return;
      selectionSettled = false;
      selectedSinceQuote = true;
    };
    editor.on("selectionUpdate", onSelection);
    return () => {
      editor.off("selectionUpdate", onSelection);
    };
  });

  // What the user selected while the local model answered chat is not handed to
  // Claude afterwards (#1123, decision 11). The server withholds it from
  // `activity` and from the push; a quote goes around both, so it ends here.
  let wasLocalPeriod = false;
  $effect(() => {
    const local = opts.getLocalPeriodNow?.() ?? null;
    // An outage is not a switch back.
    if (local === null) return;
    if (wasLocalPeriod && !local) {
      capturedAnchor = null;
      selectionSettled = true;
      selectedSinceQuote = false;
    }
    wasLocalPeriod = local;
  });

  // Nobody can open a quote's place once its document is closed, and the message
  // would be filed under that document. Null says nothing: every tab goes when the
  // server restarts, and the same ids come back.
  $effect(() => {
    if (!capturedAnchor || !capturedAnchorDocumentId) return;
    const open = opts.getOpenDocumentIds();
    if (open && !open.includes(capturedAnchorDocumentId)) capturedAnchor = null;
  });

  // Reveal teardown: an outside click or an Escape closes it.
  //
  // Both listeners are CAPTURE-phase on purpose. Escape has to beat the chat
  // composer's own textarea handler, and the pointerdown has to run before any
  // component-level click handling can re-render the thing being measured.
  $effect(() => {
    if (!chatReveal) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      const rail = document.querySelector(".rail-shell-right");
      // A click inside the rail is a click on the reveal itself.
      if (target && rail?.contains(target)) return;
      // A margin dot still in reach is about to show its card in this reveal
      // (#928); closing first would make the panel blink.
      if (target instanceof Element && target.closest('[data-density="stub"]')) return;
      // The menu of a card in this reveal (#1370): Reply… opens in that card.
      if (isInThemedMenu(target)) return;
      closeReveal();
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (escapeIsClaimed(event.target)) return;
      // A reply or edit box in a card cancels itself on Escape; closing the
      // panel around it would throw away the comment being read as well.
      const target = event.target;
      if (target instanceof HTMLTextAreaElement && target.closest(".tandem-annotation-card"))
        return;
      event.preventDefault();
      const back = returnFocus?.();
      closeReveal();
      opts.onEscapeClose?.();
      if (back) back.focus({ preventScroll: true });
      else opts.getEditor()?.view.focus();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onEscape, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onEscape, true);
    };
  });

  // The selected comment belongs to the document it is in. Kept over a switch, the review
  // takes the missing comment for a resolved one and selects the new document's first.
  // `.pre`, so a reveal that switches documents selects its comment after this.
  let shownDocumentId = untrack(opts.getActiveTabId);
  $effect.pre(() => {
    const activeId = opts.getActiveTabId();
    if (activeId === shownDocumentId) return;
    shownDocumentId = activeId;
    activeAnnotationId = null;
  });

  // A reveal belongs to the document it was opened over; switching documents
  // ends it. Tracked deps are exactly {active tab id, chatReveal}.
  $effect(() => {
    const activeId = opts.getActiveTabId();
    if (chatReveal && activeId !== chatRevealDocumentId) closeReveal();
  });

  // The reveal exists to show Chat over a COLLAPSED rail, so its precondition
  // failing ends it (#1716). A derived rule rather than a fifth manual clear
  // site, because the rail can become visible with no local action: mode lives
  // in `CTRL_ROOM` and broadcasts, so a Solo -> Tandem flip clears the
  // `soloRailHidden` suppression from elsewhere, and the Settings modal writes
  // `rightPanelVisible` directly. A pinned rail carrying a live reveal renders
  // float chrome and the `rail-float-right` selector E2E uses to identify a
  // FLOATING rail -- a wrong answer with nothing failing. (That selector is
  // named bare on purpose: `testid-coverage.test.ts` scans this file as raw
  // text, comments included, so the full attribute spelling would mint a
  // phantom selector and break the committed snapshot.)
  //
  // **Both reads are unconditional**, matching the effect above that ends a
  // reveal on a document switch: a short-circuited `if (chatReveal && opts.get...())` never calls the
  // thunk while the reveal is closed, dropping the visibility dependency
  // between reveals. Writing a dependency is fine -- `closeReveal` is guarded,
  // so the second pass is a no-op.
  //
  // This does NOT replace `toggleRightPanel`'s explicit `closeReveal()`. That
  // one is the synchronous half -- it lands the close in the same commit as
  // `railFloat.pinSnap.right = true`, whose whole job is a single frame. An effect
  // flushing afterwards would let that frame paint a still-floating shell.
  $effect(() => {
    const visible = opts.getEffectiveRightVisible();
    if (chatReveal && visible) closeReveal();
  });

  // Escape deselects the focused annotation.
  //
  // NOT capture-phase, and not merged with the reveal's Escape handler: this one
  // must lose to anything that handles Escape first. A modal or the slash menu
  // closes on Escape and calls `preventDefault` without stopping propagation, so
  // this listener DOES run and `e.defaultPrevented` is what skips it.
  // `findBarOpen` is explicit because the find bar closes on Escape WITHOUT
  // `preventDefault`, so with focus back in the editor (e.g. after jumping to a
  // match) while find is still open, neither guard above would catch the stray
  // deselect. Reads happen at event time, outside any tracking scope, so the
  // effect registers once and never re-registers.
  $effect(() => {
    function onEscape(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (activeAnnotationId === null || opts.getFindBarOpen()) return;
      const el = document.activeElement as HTMLElement | null;
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return;
      const inEditingSurface =
        !el ||
        el === document.body ||
        !!el.closest(
          '.ProseMirror, [data-testid="editor-root"], [data-testid="annotation-list-scroll-container"]',
        );
      if (!inEditingSurface) return;
      e.preventDefault();
      activeAnnotationId = null;
    }
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  });

  return {
    get revealOpen() {
      return chatReveal;
    },
    get capturedAnchor() {
      return capturedAnchor;
    },
    get activeAnnotationId() {
      return activeAnnotationId;
    },
    setCapturedAnchor,
    quoteSent,
    dropForeignQuote() {
      // Not `setCapturedAnchor(null)`: what is selected here now was never settled.
      if (capturedAnchorDocumentId !== opts.getActiveTabId()) capturedAnchor = null;
    },
    get quoteDocumentId() {
      return capturedAnchor ? capturedAnchorDocumentId : null;
    },
    chatContext() {
      if (!capturedAnchor && !selectionSettled) captureSelection();
      return capturedAnchor
        ? { documentId: capturedAnchorDocumentId, anchor: capturedAnchor }
        : { documentId: opts.getActiveTabId(), anchor: null };
    },
    setActiveAnnotationId(id: string | null) {
      activeAnnotationId = id;
    },
    openReveal,
    closeReveal,
    captureSelectionForChat,
    // **A plain function, not `$derived`, and #768 is why.** The fallback branch
    // returns `getReviewTargets()[0]`, always a Claude target, but the active
    // branch returns WHATEVER is selected — which can be a user highlight
    // overlapping a Claude comment. The `author !== "user"` guard at the call
    // sites is load-bearing for that branch, and turning this into a cached
    // derivation invites folding the guard in here, where it would also filter
    // the fallback and change behaviour.
    activeOrFirstPending(): Annotation | undefined {
      return activeAnnotationId
        ? opts.getVisibleAnnotations().find((a) => a.id === activeAnnotationId)
        : opts.getFirstReviewTarget();
    },
  };
}
