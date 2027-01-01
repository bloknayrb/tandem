import { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { flushSync } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MENU_CLASS } from "../../src/client/context-menu/themed-menu.svelte.js";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions.js";
import { createCommentReveal } from "../../src/client/layout/comment-reveal.svelte.js";
import {
  createRailContentModel,
  type RailContentModel,
  type RailContentOptions,
} from "../../src/client/layout/rail-content.svelte.js";
import type { CommentAnswerItem } from "../../src/client/notifications/comment-attention.js";
import { ESCAPE_OWNER_ATTR } from "../../src/client/utils/escape-owner.js";
import { CHAT_QUOTE_CAP } from "../../src/shared/snapshot.js";
import type { Annotation, CapturedAnchor } from "../../src/shared/types.js";
import { makeAnnotation } from "../helpers/ydoc-factory.js";

/**
 * Harness rules for this file, inherited from `layout-model.svelte.test.ts`
 * because breaking rule 1 there cost three review rounds:
 *
 * 1. **Every injected source must be `$state`-backed.** A plain object literal
 *    or plain array handed in as a thunk is inert: the mutant that hoists a read
 *    out of a reaction survives, because nothing in the test ever changes the
 *    value. `railStubs` below exists for exactly that reason.
 * 2. **A getter is not pinned by reading it back.** A frozen value returns the
 *    right answer at every direct read while template reactivity is dead. The
 *    only instrument is an `$effect` that subscribes to the member and records
 *    what it SEES — and the run COUNT alone is not enough either, because a
 *    getter that still performs a tracked read while returning a stale value
 *    re-runs on schedule and fails only on the recorded values. Every count
 *    assertion here is paired with a `seen` assertion.
 */

let disposeRoot: (() => void) | null = null;

afterEach(() => {
  disposeRoot?.();
  disposeRoot = null;
});

/** `$state`-backed stand-ins for everything the model reads through a thunk. */
function railStubs(overrides: Partial<RailContentOptions> = {}) {
  let openDocuments = $state<string[] | null>(["doc-1", "doc-2", "doc-3"]);
  let rightVisible = $state(false);
  let findBarOpen = $state(false);
  let activeTabId = $state<string | null>("doc-1");
  let annotations = $state<Annotation[]>([]);
  let firstTarget = $state<Annotation | undefined>(undefined);

  const opts: RailContentOptions = {
    getEffectiveRightVisible: () => rightVisible,
    getFindBarOpen: () => findBarOpen,
    getEditor: () => null,
    getActiveTabId: () => activeTabId,
    getOpenDocumentIds: () => openDocuments,
    getVisibleAnnotations: () => annotations,
    getFirstReviewTarget: () => firstTarget,
    ...overrides,
  };

  return {
    opts,
    setOpenDocuments(ids: string[] | null) {
      openDocuments = ids;
      flushSync();
    },
    setRightVisible(next: boolean) {
      rightVisible = next;
      flushSync();
    },
    setFindBarOpen(next: boolean) {
      findBarOpen = next;
      flushSync();
    },
    setActiveTabId(next: string | null) {
      activeTabId = next;
      flushSync();
    },
    /** Without a flush, as the app does it from a click. */
    switchTo(next: string) {
      activeTabId = next;
    },
    setAnnotations(next: Annotation[]) {
      annotations = next;
      flushSync();
    },
    setFirstTarget(next: Annotation | undefined) {
      firstTarget = next;
      flushSync();
    },
  };
}

/** Build the model inside a real effect root so its `$effect`s run. */
function mount(overrides: Partial<RailContentOptions> = {}) {
  const stubs = railStubs(overrides);
  let model!: RailContentModel;
  disposeRoot = $effect.root(() => {
    model = createRailContentModel(stubs.opts);
  });
  flushSync();
  return { model, ...stubs };
}

describe("createRailContentModel — reveal lifecycle", () => {
  it("opens over a collapsed rail and no-ops over a pinned one", () => {
    const h = mount();
    h.model.openReveal();
    flushSync();
    expect(h.model.revealOpen).toBe(true);

    h.model.closeReveal();
    h.setRightVisible(true);
    h.model.openReveal();
    flushSync();
    // The pinned-rail guard. Without it a command reveal would float Chat over
    // a rail that is already showing it.
    expect(h.model.revealOpen).toBe(false);
  });

  it("closeReveal is idempotent", () => {
    const h = mount();
    h.model.openReveal();
    flushSync();
    h.model.closeReveal();
    h.model.closeReveal();
    expect(h.model.revealOpen).toBe(false);
  });

  it("closes when the document changes, and not when it does not", () => {
    const h = mount();
    h.model.openReveal();
    flushSync();

    // Same document: the effect re-runs (activeTabId is a tracked dep) and must
    // NOT close. Asserting only the switch case would leave an unconditional
    // close green.
    h.setActiveTabId("doc-1");
    expect(h.model.revealOpen).toBe(true);

    h.setActiveTabId("doc-2");
    expect(h.model.revealOpen).toBe(false);
  });

  it("a reveal opened over a new document survives a switch BACK to the old one", () => {
    // Pins that the document id is captured at open time rather than read as a
    // constant. A model that stored the FIRST document forever would pass the
    // test above and fail here.
    const h = mount();
    h.setActiveTabId("doc-2");
    h.model.openReveal();
    flushSync();
    expect(h.model.revealOpen).toBe(true);

    h.setActiveTabId("doc-1");
    expect(h.model.revealOpen).toBe(false);
  });

  it("registers capture-phase listeners only while open, and removes them on close", () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const h = mount();

    const before = add.mock.calls.filter((c) => c[2] === true).length;
    h.model.openReveal();
    flushSync();
    const armed = add.mock.calls.filter((c) => c[2] === true);
    expect(armed.length - before).toBe(2);
    // Capture phase is the contract, not an implementation detail: Escape has
    // to beat the chat composer's own textarea handler.
    expect(
      armed
        .slice(before)
        .map((c) => c[0])
        .sort(),
    ).toEqual(["keydown", "pointerdown"]);

    h.model.closeReveal();
    flushSync();
    expect(remove.mock.calls.filter((c) => c[2] === true).length).toBe(2);

    add.mockRestore();
    remove.mockRestore();
  });

  it("Escape closes the reveal and an outside pointerdown closes it", () => {
    const h = mount();
    h.model.openReveal();
    flushSync();

    window.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    flushSync();
    expect(h.model.revealOpen).toBe(false);

    h.model.openReveal();
    flushSync();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flushSync();
    expect(h.model.revealOpen).toBe(false);
  });

  it("a pointerdown inside .rail-shell-right does NOT close the reveal", () => {
    const rail = document.createElement("div");
    rail.className = "rail-shell-right";
    const inner = document.createElement("button");
    rail.appendChild(inner);
    document.body.appendChild(rail);

    const h = mount();
    h.model.openReveal();
    flushSync();
    inner.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    flushSync();
    expect(h.model.revealOpen).toBe(true);

    rail.remove();
  });

  it("an already-prevented Escape does not close the reveal", () => {
    const h = mount();
    h.model.openReveal();
    flushSync();
    const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    e.preventDefault();
    window.dispatchEvent(e);
    flushSync();
    // A modal that handled Escape already consumed this keystroke.
    expect(h.model.revealOpen).toBe(true);
  });

  it("Escape hands focus back to the editor after closing the reveal", () => {
    // Declared NO-INSTRUMENT in the battery on the grounds that the unit specs
    // inject a null editor. That was the classification being wrong, not the
    // call being uncoverable -- the handler only needs `view.focus` to exist, so
    // a spy stands in for a real editor. Review pushed back and was right.
    const focus = vi.fn();
    const h = mount({
      getEditor: () => ({ view: { focus }, on() {}, off() {} }) as unknown as Editor,
    });
    h.model.openReveal();
    flushSync();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flushSync();

    // The half the reveal assertion cannot see: Escape closes the float AND
    // returns the caret, so the user can keep typing where they left off.
    expect(h.model.revealOpen).toBe(false);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("Escape goes back to what opened the reveal, once", () => {
    const dot = document.createElement("button");
    document.body.appendChild(dot);
    const focusEditor = vi.fn();
    const onEscapeClose = vi.fn();
    const h = mount({
      getEditor: () => ({ view: { focus: focusEditor }, on() {}, off() {} }) as unknown as Editor,
      onEscapeClose,
    });
    const escape = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

    h.model.openReveal(() => dot);
    flushSync();
    escape();
    expect(document.activeElement).toBe(dot);
    expect(focusEditor).not.toHaveBeenCalled();
    flushSync();

    // The next reveal is not the dot's, and a dot that is gone falls back too.
    h.model.openReveal();
    flushSync();
    escape();
    flushSync();
    h.model.openReveal(() => null);
    flushSync();
    escape();
    expect(focusEditor).toHaveBeenCalledTimes(2);
    expect(onEscapeClose).toHaveBeenCalledTimes(3);
    dot.remove();
  });

  it("Escape in a card's text box, and a press on a margin dot, leave the reveal open", () => {
    const h = mount();
    document.body.innerHTML =
      '<div class="tandem-annotation-card"><textarea></textarea></div><div data-density="stub"></div>';
    h.model.openReveal();
    flushSync();
    const press = { bubbles: true, cancelable: true };
    document
      .querySelector("textarea")
      ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", ...press }));
    document.querySelector("[data-density]")?.dispatchEvent(new PointerEvent("pointerdown", press));
    expect(h.model.revealOpen).toBe(true);
    document.body.replaceChildren();
  });

  it("a card's right-click menu, and an open popover's Escape, leave the reveal open", () => {
    const h = mount();
    document.body.innerHTML = `<div class="${MENU_CLASS}"><button></button></div><div ${ESCAPE_OWNER_ATTR}><input /></div>`;
    h.model.openReveal();
    flushSync();
    const press = { bubbles: true, cancelable: true };
    document.querySelector("button")?.dispatchEvent(new PointerEvent("pointerdown", press));
    expect(h.model.revealOpen).toBe(true);
    const escape = new KeyboardEvent("keydown", { key: "Escape", ...press });
    document.querySelector("input")?.dispatchEvent(escape);
    expect(h.model.revealOpen).toBe(true);
    expect(escape.defaultPrevented).toBe(false);
    document.body.replaceChildren();
  });

  it("revealOpen is reactive, not a frozen value", () => {
    const h = mount();
    const seen: boolean[] = [];
    const stop = $effect.root(() => {
      $effect(() => {
        seen.push(h.model.revealOpen);
      });
    });
    flushSync();
    h.model.openReveal();
    flushSync();
    // The VALUES, not the run count: a getter performing a tracked read while
    // returning a stale value re-runs on schedule and passes a count check.
    expect(seen).toEqual([false, true]);
    stop();
  });

  it("a reveal closes when the rail becomes pinned", () => {
    // #1716. The rail can become visible without the user pinning it here:
    // mode lives in `CTRL_ROOM` and broadcasts, so a Solo -> Tandem flip
    // clears the `soloRailHidden` suppression from outside this session, and
    // the Settings modal writes `rightPanelVisible` directly. Either way a
    // pinned rail was left carrying a live reveal, rendering float chrome and
    // `rail-float-right`.
    //
    // This kills today's code and any fix that only clears inside
    // `toggleRightPanel`. It does NOT kill an inverted or dropped condition --
    // that is the third spec's job.
    const h = mount();
    h.model.openReveal();
    flushSync();
    expect(h.model.revealOpen).toBe(true);

    h.setRightVisible(true);
    expect(h.model.revealOpen).toBe(false);
  });

  it("the reveal is not resurrected when the rail unpins again", () => {
    // A one-way teardown, not a `$derived` mirror of visibility. A mirror
    // (`revealOpen = chatReveal && !visible`) passes the spec above and then
    // floats Chat back over the rail the moment the user collapses it again.
    const h = mount();
    h.model.openReveal();
    flushSync();
    h.setRightVisible(true);
    expect(h.model.revealOpen).toBe(false);

    h.setRightVisible(false);
    expect(h.model.revealOpen).toBe(false);
  });

  it("a collapsed rail leaves the reveal alone", () => {
    // The inversion killer, and the surviving-open assertion after the FIRST
    // flush is the whole instrument: an inverted (`chatReveal && !visible`) or
    // dropped condition closes the reveal at open time, over a rail that is
    // collapsed throughout -- which the first spec cannot see, because it only
    // ever asserts `false` after making the rail visible.
    const h = mount();
    h.model.openReveal();
    flushSync();
    expect(h.model.revealOpen).toBe(true);

    // A second flush with nothing changed: a converging effect must not drift.
    flushSync();
    expect(h.model.revealOpen).toBe(true);
  });
});

describe("createRailContentModel — captured anchor", () => {
  it("captures the editor selection as a flat range with a snapshot", () => {
    const editor = new Editor({
      extensions: buildSchemaExtensions(),
      content: "<p>hello world</p>",
    });
    const h = mount({ getEditor: () => editor });
    editor.commands.setTextSelection({ from: 1, to: 6 });

    h.model.captureSelectionForChat();
    expect(h.model.capturedAnchor?.textSnapshot).toBe("hello");
    editor.destroy();
  });

  it("quotes nothing for a selection of spaces alone", () => {
    const editor = new Editor({
      extensions: buildSchemaExtensions(),
      content: "<p>hello world</p>",
    });
    const h = mount({ getEditor: () => editor });
    editor.commands.setTextSelection({ from: 6, to: 7 });

    h.model.captureSelectionForChat();
    expect(h.model.capturedAnchor).toBeNull();
    editor.destroy();
  });

  it("truncates a selection longer than CHAT_QUOTE_CAP, ellipsis included in the cap", () => {
    // The cap is what keeps a whole-document selection out of every chat
    // message and out of the tandem_checkInbox payload. Length is asserted as
    // exactly CHAT_QUOTE_CAP, not merely bounded: the ellipsis is spent from
    // INSIDE the budget (`slice(0, CAP - 3)`), so a version that appended it
    // afterwards would sit at CAP + 3 and pass a `toBeLessThanOrEqual`.
    const long = "x".repeat(CHAT_QUOTE_CAP * 2);
    const editor = new Editor({
      extensions: buildSchemaExtensions(),
      content: `<p>${long}</p>`,
    });
    const h = mount({ getEditor: () => editor });
    editor.commands.setTextSelection({ from: 1, to: long.length + 1 });

    h.model.captureSelectionForChat();
    const snapshot = h.model.capturedAnchor?.textSnapshot ?? "";
    expect(snapshot).toHaveLength(CHAT_QUOTE_CAP);
    expect(snapshot.endsWith("...")).toBe(true);
    editor.destroy();
  });

  it("leaves a selection of exactly CHAT_QUOTE_CAP characters untruncated", () => {
    // The boundary, and the ONLY length at which `>` and `>=` disagree. The spec
    // above uses CHAT_QUOTE_CAP * 2, where both operators truncate identically --
    // so on its own it leaves the comparison unpinned, and a `>=` would shorten
    // a legitimately full-length snapshot by three characters and append an
    // ellipsis it did not earn.
    const exact = "y".repeat(CHAT_QUOTE_CAP);
    const editor = new Editor({
      extensions: buildSchemaExtensions(),
      content: `<p>${exact}</p>`,
    });
    const h = mount({ getEditor: () => editor });
    editor.commands.setTextSelection({ from: 1, to: exact.length + 1 });

    h.model.captureSelectionForChat();
    expect(h.model.capturedAnchor?.textSnapshot).toBe(exact);
    editor.destroy();
  });

  /** An editor in the model's hands, with its listener attached. */
  function withEditor(content: string) {
    const editor = new Editor({ extensions: buildSchemaExtensions(), content });
    let localPeriod = $state<boolean | null>(false);
    const h = mount({ getEditor: () => editor, getLocalPeriodNow: () => localPeriod });
    return {
      ...h,
      editor,
      select: (from: number, to: number) => editor.commands.setTextSelection({ from, to }),
      quote: () => h.model.capturedAnchor?.textSnapshot ?? null,
      setLocalPeriod(next: boolean | null) {
        localPeriod = next;
        flushSync();
      },
    };
  }

  it("quotes the server's text, so the quote and its offsets agree", () => {
    const h = withEditor("<p>intro</p><h2>Title</h2><p>one<br>two</p>");
    const text = "intro\n## Title\none\ntwo";
    h.editor.commands.selectAll();
    h.model.captureSelectionForChat();
    expect(h.quote()).toBe(text);
    expect(h.model.capturedAnchor).toMatchObject({ from: 0, to: text.length });
    h.editor.destroy();
  });

  it("a selection goes with one message: it is not captured again until the user selects anew", () => {
    const h = withEditor("<p>hello world</p>");
    h.select(1, 6);
    h.model.captureSelectionForChat();
    h.model.quoteSent();

    h.model.captureSelectionForChat();
    expect(h.quote()).toBeNull();
    // An edit that moves the selection is not a new one.
    h.editor.commands.insertContentAt(0, "<p>above</p>");
    h.model.captureSelectionForChat();
    expect(h.quote()).toBeNull();

    h.select(8, 13);
    h.model.captureSelectionForChat();
    expect(h.quote()).toBe("hello");
    h.editor.destroy();
  });

  it("lets go of a quote from another document, and only of that", () => {
    const h = withEditor("<p>hello world</p>");
    h.select(1, 6);
    h.model.captureSelectionForChat();
    h.model.dropForeignQuote();
    expect(h.quote()).toBe("hello");

    h.setActiveTabId("doc-2");
    h.model.dropForeignQuote();
    expect(h.quote()).toBeNull();
    // What is selected in the document on screen can still be quoted.
    h.model.captureSelectionForChat();
    expect(h.model.chatContext().documentId).toBe("doc-2");
    h.editor.destroy();
  });

  it("lets go of a quote when its document is closed", () => {
    const h = withEditor("<p>hello world</p>");
    h.select(1, 6);
    h.model.captureSelectionForChat();
    h.setActiveTabId("doc-2");
    h.setOpenDocuments(["doc-1", "doc-2"]);
    // A server restart takes every tab away for a moment.
    h.setOpenDocuments(null);
    expect(h.quote()).toBe("hello");

    h.setOpenDocuments([]);
    expect(h.quote()).toBeNull();
    h.editor.destroy();
  });

  it("sends the quote on show, not what was selected after it", () => {
    const h = withEditor("<p>hello world</p>");
    h.select(1, 6);
    h.model.captureSelectionForChat();
    h.select(7, 12);
    expect(h.model.chatContext().anchor?.textSnapshot).toBe("hello");
    // The new one has not gone yet, so the next message takes it, once.
    h.model.quoteSent();
    expect(h.model.chatContext().anchor?.textSnapshot).toBe("world");
    h.model.quoteSent();
    expect(h.model.chatContext().anchor).toBeNull();
    h.editor.destroy();
  });

  it("sends nothing after the user took the quote off, until a newer selection is on show", () => {
    const h = withEditor("<p>hello world</p>");
    h.select(1, 6);
    h.model.captureSelectionForChat();
    h.select(1, 12);
    h.model.setCapturedAnchor(null);
    expect(h.model.chatContext().anchor).toBeNull();

    h.model.captureSelectionForChat();
    expect(h.quote()).toBe("hello world");
    h.model.setCapturedAnchor(null);
    h.model.captureSelectionForChat();
    expect(h.quote()).toBeNull();
    h.editor.destroy();
  });

  it("a quote waits out an outage while the local model answers", () => {
    const h = withEditor("<p>hello world</p>");
    h.setLocalPeriod(true);
    h.select(1, 6);
    h.model.captureSelectionForChat();
    h.setLocalPeriod(null);
    h.setLocalPeriod(true);
    expect(h.quote()).toBe("hello");
    h.setLocalPeriod(null);
    h.setLocalPeriod(false);
    expect(h.quote()).toBeNull();
    h.editor.destroy();
  });

  it("text the user just dropped somewhere is a new selection", () => {
    const h = withEditor("<p>hello world</p>");
    h.select(1, 6);
    h.model.setCapturedAnchor(null);
    const { tr } = h.editor.state;
    tr.insertText("moved ", 7).setSelection(TextSelection.create(tr.doc, 7, 12));
    h.editor.view.dispatch(tr.setMeta("uiEvent", "drop"));
    h.model.captureSelectionForChat();
    expect(h.quote()).toBe("moved");
    h.editor.destroy();
  });

  it("`again` captures a selection that already went with a message", () => {
    const h = withEditor("<p>hello world</p>");
    h.select(1, 6);
    h.model.setCapturedAnchor(null);
    h.model.captureSelectionForChat({ again: true });
    expect(h.quote()).toBe("hello");
    h.editor.destroy();
  });

  it("what was selected while the local model answered is not quoted afterwards", () => {
    const h = withEditor("<p>hello world</p>");
    h.setLocalPeriod(true);
    h.select(1, 6);
    h.model.captureSelectionForChat();
    expect(h.quote()).toBe("hello");

    h.setLocalPeriod(false);
    expect(h.quote()).toBeNull();
    h.model.captureSelectionForChat();
    expect(h.quote()).toBeNull();
    h.editor.destroy();
  });

  it("refuses to capture an empty selection or with no editor", () => {
    const editor = new Editor({
      extensions: buildSchemaExtensions(),
      content: "<p>hello world</p>",
    });
    const withEditor = mount({ getEditor: () => editor });
    editor.commands.setTextSelection({ from: 3, to: 3 });
    withEditor.model.captureSelectionForChat();
    expect(withEditor.model.capturedAnchor).toBeNull();
    disposeRoot?.();
    disposeRoot = null;

    const noEditor = mount();
    noEditor.model.captureSelectionForChat();
    expect(noEditor.model.capturedAnchor).toBeNull();
    editor.destroy();
  });

  it("capturedAnchor is reactive, not a frozen value", () => {
    const h = mount();
    const seen: (string | null)[] = [];
    const stop = $effect.root(() => {
      $effect(() => {
        seen.push(h.model.capturedAnchor?.textSnapshot ?? null);
      });
    });
    flushSync();
    h.model.setCapturedAnchor({ start: 0, end: 2, textSnapshot: "hi" } as never);
    flushSync();
    expect(seen).toEqual([null, "hi"]);
    stop();
  });
});

describe("createRailContentModel — review selection", () => {
  const claude = makeAnnotation({ id: "c1", author: "claude", status: "pending" });
  const userHighlight = makeAnnotation({ id: "u1", author: "user", status: "pending" });

  it("activeOrFirstPending returns the ACTIVE annotation even when it is a user highlight", () => {
    // #768: the active branch returns whatever is selected, which can be a user
    // highlight overlapping a Claude comment. The `author !== "user"` guard
    // lives at the CALL SITES; folding it in here would also filter the
    // fallback branch and change behaviour.
    const h = mount();
    h.setAnnotations([claude, userHighlight]);
    h.setFirstTarget(claude);
    h.model.setActiveAnnotationId("u1");

    expect(h.model.activeOrFirstPending()?.id).toBe("u1");
  });

  it("activeOrFirstPending falls back to the first review target when nothing is active", () => {
    const h = mount();
    h.setAnnotations([claude, userHighlight]);
    h.setFirstTarget(claude);
    expect(h.model.activeOrFirstPending()?.id).toBe("c1");
  });

  it("Escape deselects from an editing surface", () => {
    const h = mount();
    h.model.setActiveAnnotationId("c1");
    flushSync();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flushSync();
    expect(h.model.activeAnnotationId).toBeNull();
  });

  it("Escape does NOT deselect while the find bar is open", () => {
    const h = mount();
    h.model.setActiveAnnotationId("c1");
    h.setFindBarOpen(true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flushSync();
    // The find bar closes on Escape WITHOUT preventDefault, so this guard is
    // the only thing between an open find bar and a stray deselect.
    expect(h.model.activeAnnotationId).toBe("c1");
  });

  it("Escape does NOT deselect when focus is in a text field INSIDE an editing surface", () => {
    // The nesting is the whole test. A bare input attached to `document.body`
    // is already refused by the `inEditingSurface` check one line further down,
    // so a fixture like that passes with the text-field guard DELETED --
    // measured: the first version of this spec did exactly that and the mutant
    // survived. A reply textarea inside the annotation list is the real case,
    // and there the field guard is the only thing standing between typing
    // Escape in a reply box and losing the selection behind it.
    const container = document.createElement("div");
    container.setAttribute("data-testid", "annotation-list-scroll-container");
    const field = document.createElement("textarea");
    container.appendChild(field);
    document.body.appendChild(container);
    field.focus();

    const h = mount();
    h.model.setActiveAnnotationId("c1");
    flushSync();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flushSync();
    expect(h.model.activeAnnotationId).toBe("c1");

    container.remove();
  });

  it("Escape DOES deselect from a non-field element inside an editing surface", () => {
    // The positive control for the spec above: same container, focus on
    // something that is not a text field. Without this, narrowing
    // `inEditingSurface` to nothing at all would leave that spec green.
    const container = document.createElement("div");
    container.setAttribute("data-testid", "annotation-list-scroll-container");
    const button = document.createElement("button");
    container.appendChild(button);
    document.body.appendChild(container);
    button.focus();

    const h = mount();
    h.model.setActiveAnnotationId("c1");
    flushSync();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flushSync();
    expect(h.model.activeAnnotationId).toBeNull();

    container.remove();
  });

  it("Escape does NOT deselect when focus is OUTSIDE every editing surface", () => {
    // The `inEditingSurface` guard itself. Deleting it leaves both specs above
    // green -- measured -- because in each of them focus is already inside a
    // recognised surface. Escape pressed with a toolbar button focused belongs
    // to that button, not to the annotation selection behind it.
    const button = document.createElement("button");
    document.body.appendChild(button);
    button.focus();

    const h = mount();
    h.model.setActiveAnnotationId("c1");
    flushSync();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flushSync();
    expect(h.model.activeAnnotationId).toBe("c1");

    button.remove();
  });

  it("an already-prevented Escape does not deselect", () => {
    const h = mount();
    h.model.setActiveAnnotationId("c1");
    flushSync();
    const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    e.preventDefault();
    window.dispatchEvent(e);
    flushSync();
    expect(h.model.activeAnnotationId).toBe("c1");
  });

  it("the deselect listener is NOT capture-phase", () => {
    // Deliberate asymmetry with the reveal's Escape handler, and the reason is
    // the `defaultPrevented` guard above: this one has to LOSE to anything that
    // handles Escape first. Capture phase would make it win.
    const add = vi.spyOn(window, "addEventListener");
    mount();
    flushSync();
    const keydowns = add.mock.calls.filter((c) => c[0] === "keydown");
    expect(keydowns.length).toBe(1);
    expect(keydowns[0][2]).toBeUndefined();
    add.mockRestore();
  });

  it("activeAnnotationId is reactive, not a frozen value", () => {
    const h = mount();
    const seen: (string | null)[] = [];
    const stop = $effect.root(() => {
      $effect(() => {
        seen.push(h.model.activeAnnotationId);
      });
    });
    flushSync();
    h.model.setActiveAnnotationId("c1");
    flushSync();
    expect(seen).toEqual([null, "c1"]);
    stop();
  });
});

describe("createRailContentModel: what belongs to one document", () => {
  const anchor = { from: 0, to: 4, textSnapshot: "Some" } as unknown as CapturedAnchor;

  it("lets go of the selected comment on a switch, not before", () => {
    const h = mount();
    // What the template and the review see, not only what a direct read gives.
    const seen: (string | null)[] = [];
    const stop = $effect.root(() => {
      $effect(() => {
        seen.push(h.model.activeAnnotationId);
      });
    });
    h.model.setActiveAnnotationId("c1");
    flushSync();
    h.setAnnotations([makeAnnotation({ id: "c1" })]);
    h.setActiveTabId("doc-1");
    expect(h.model.activeAnnotationId).toBe("c1");

    h.setActiveTabId("doc-2");
    h.model.setActiveAnnotationId("c2");
    flushSync();
    expect(seen).toEqual(["c1", null, "c2"]);
    stop();
  });

  it("sends a quote with the document it is from, and no other message", () => {
    const h = mount();
    h.model.setCapturedAnchor(anchor);
    h.setActiveTabId("doc-2");
    expect(h.model.capturedAnchor).toEqual(anchor);
    expect(h.model.chatContext()).toEqual({ documentId: "doc-1", anchor });

    h.model.setCapturedAnchor(null);
    expect(h.model.chatContext()).toEqual({ documentId: "doc-2", anchor: null });
  });

  it("names the document of the quote on show, and none without a quote", () => {
    const h = mount();
    const seen: (string | null)[] = [];
    const stop = $effect.root(() => {
      $effect(() => {
        seen.push(h.model.quoteDocumentId);
      });
    });
    flushSync();
    h.model.setCapturedAnchor(anchor);
    h.setActiveTabId("doc-2");
    expect(h.model.quoteDocumentId).toBe("doc-1");

    h.model.setCapturedAnchor(null);
    flushSync();
    expect(seen).toEqual([null, "doc-1", null]);
    stop();
  });

  it("a notification for a resolved comment here lets go of the selected one", () => {
    const stubs = railStubs();
    let model!: RailContentModel;
    disposeRoot = $effect.root(() => {
      model = createRailContentModel(stubs.opts);
      const reveal = createCommentReveal({
        getActiveDocumentId: stubs.opts.getActiveTabId,
        getOpenDocumentIds: () => ["doc-1"],
        switchTo: stubs.switchTo,
        getAnnotations: stubs.opts.getVisibleAnnotations,
        showAnnotationsRail: () => {},
        setActiveAnnotationId: (id) => model.setActiveAnnotationId(id),
        scrollToAnnotation: () => {},
      });
      model.setActiveAnnotationId("c1");
      reveal.revealAnswer({ documentId: "doc-1", annotationId: "c2" } as CommentAnswerItem);
    });
    stubs.setAnnotations([
      makeAnnotation({ id: "c1" }),
      makeAnnotation({ id: "c2", status: "accepted" }),
    ]);
    expect(model.activeAnnotationId).toBeNull();
  });

  it.each([
    ["pending", "c2"],
    ["accepted", null],
  ] as const)(
    "a notification for a %s comment in another document selects %s",
    (status, selected) => {
      const stubs = railStubs();
      const scrolled: string[] = [];
      let model!: RailContentModel;
      let reveal!: ReturnType<typeof createCommentReveal>;
      disposeRoot = $effect.root(() => {
        model = createRailContentModel(stubs.opts);
        reveal = createCommentReveal({
          getActiveDocumentId: stubs.opts.getActiveTabId,
          getOpenDocumentIds: () => ["doc-1", "doc-2"],
          switchTo: stubs.switchTo,
          getAnnotations: stubs.opts.getVisibleAnnotations,
          showAnnotationsRail: () => {},
          setActiveAnnotationId: (id) => model.setActiveAnnotationId(id),
          scrollToAnnotation: (ann) => scrolled.push(ann.id),
        });
      });
      model.setActiveAnnotationId("c1");
      flushSync();

      // Both documents' comments at once: the switch and the reveal land in one flush.
      stubs.setAnnotations([makeAnnotation({ id: "c2", status })]);
      reveal.revealAnswer({ documentId: "doc-2", annotationId: "c2" } as CommentAnswerItem);
      flushSync();
      expect(model.activeAnnotationId).toBe(selected);
      expect(scrolled).toEqual(["c2"]);
    },
  );
});
