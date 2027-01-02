import type { Mark, Node as PmNode } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  type PluginKey,
  Selection,
  TextSelection,
} from "@tiptap/pm/state";
import { isInTable } from "@tiptap/pm/tables";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { redrawPlugin } from "../read-selection-now";
import { takeTypingPlace } from "../reading-place";
import { slashCommandPluginKey } from "../slash-menu/extension";
import { startOf } from "../swap-caret";
import { annotationPluginKey } from "./annotation";
import { authorshipPluginKey } from "./authorship";
import { findReplaceKey } from "./find-replace";
import { laterBuild } from "./pmd-table";
import { type DrawsSource, pmdViewKey } from "./pmd-view";

/**
 * Draws pieces of a document over their source: formulas (`math-view.ts`) and
 * diagrams (`mermaid-view.ts`).
 *
 * Decorations only, like `pmd-view.ts`: the document keeps the source as text,
 * so the save, comment offsets and what Claude reads do not change. The piece
 * the caret (or a selection wholly inside it) is in shows its source; a block
 * also keeps its drawing under the source while it is edited. The reveal, held
 * while the mouse button is down or an IME composes, is `pmd-view.ts`'s state,
 * which exists for every document.
 *
 * The source under a drawing has no size but stays laid out (`.drawn-hide`),
 * never `display: none`: comment cards and scrolling ask where a position is
 * on screen, and hidden text has no answer.
 */
export interface SourceItem {
  /** The source with its delimiters, or a block's whole text. */
  from: number;
  to: number;
  /** What is drawn, delimiters taken off. */
  source: string;
  /** Set for a block of its own: the block node's position. */
  block?: number;
  /** It is a node without text, and its node view draws what the decoration's spec says ({@link DrawnNode}). */
  isNode?: boolean;
  marks: readonly Mark[];
}

export interface DrawnNode {
  /** Null while there is nothing to show yet. */
  drawn: Picture | null;
}

export interface Picture {
  /** The same object for as long as the picture is the same. */
  of: object;
  /** Makes one for each place it is shown. */
  make(): HTMLElement;
}

/** What to show for a piece: its picture, what is wrong with it, or both while it is edited. */
export interface Drawing {
  picture?: Picture;
  error?: string;
}

export interface SourceDrawer<T extends SourceItem> {
  /** Whether this document has such pieces at all. */
  active(): boolean;
  /** Whether it can draw yet; until then the source shows as ordinary text. */
  ready(): boolean;
  items(doc: PmNode): readonly T[];
  /** Around the `draw` calls of one build. */
  start?(): void;
  finish?(): void;
  /** Null while there is nothing to show yet. */
  draw(item: T): Drawing | null;
  /** Whether a piece keeps the picture it last showed until the next one is there. */
  keepLast?: boolean;
  /** Set when the last build ran out of time: another follows. */
  deferred?: boolean;
  /** The box a drawing stands in, with its class and test id. */
  box(item: T): HTMLElement;
  /** Set when some are blocks of their own. */
  blocks?: {
    /** The box under one being edited, likewise. */
    previewBox(): HTMLElement;
    /** What an empty one is marked with. */
    emptyClass: string;
  };
  /** Class of a piece inside a line that shows its source. */
  inlineClass?: string;
  /** Whether a screen reader is spared the source under a drawing. */
  hideSource: boolean;
  /** Runs while a view lives; `redraw` builds again, in the next frame that can show it. */
  attach?(view: EditorView, redraw: () => void): { update?(): void; destroy?(): void };
}

type Attrs = Record<string, string>;

const ids = new WeakMap<object, number>();
let lastId = 0;

/** Tells two pictures apart in a widget's key. */
function idOf(picture: Picture | undefined): number {
  if (!picture) return 0;
  const id = ids.get(picture.of) ?? ++lastId;
  ids.set(picture.of, id);
  return id;
}

/** What each piece showed in the last build. */
class LastPictures {
  #before: (Picture | undefined)[] = [];
  #now: (Picture | undefined)[] = [];
  #sources: string[] = [];

  start(items: readonly SourceItem[]): void {
    const sources = items.map((it) => it.source);
    const [was, had] = [this.#sources, this.#now];
    // By what they say; and by place while their number is the same, since a remote edit
    // replaces the whole document in one step. Not one that stands elsewhere now.
    const changed = (i: number) => was.length === sources.length && !sources.includes(was[i]);
    this.#before = sources.map((source, i) => {
      const same = was[i] === source ? i : was.indexOf(source);
      return same >= 0 ? had[same] : changed(i) ? had[i] : undefined;
    });
    this.#now = [];
    this.#sources = sources;
  }

  /** `drawing`, with the last picture where there is no newer one. */
  over(drawing: Drawing | null, index: number, shown: boolean): Drawing | null {
    const picture = drawing?.picture ?? this.#before[index];
    this.#now[index] = picture;
    if (drawing?.error === undefined) return picture ? { picture } : null;
    return { error: drawing.error, ...(shown && picture ? { picture } : {}) };
  }
}

/** The attributes other plugins put on the text under a drawing: comments and authorship. */
function coverAttrs(sets: readonly DecorationSet[], from: number, to: number): Attrs[] {
  return sets.flatMap((set) =>
    set
      .find(from, to)
      // prosemirror-view types neither of these: `inline` leaves out the whole-block
      // decorations, `attrs` is what `Decoration.inline` was given.
      .map((d) => d as unknown as Decoration & { inline: boolean; type: { attrs: Attrs } })
      .filter((d) => d.inline && d.from < to && d.to > from)
      .map((d) => d.type.attrs),
  );
}

/** A press puts the caret in the source, which then shows. */
function placeCaret(view: EditorView, pos: number | undefined, item: SourceItem): void {
  if (pos === undefined || view.isDestroyed) return;
  const $pos = view.state.doc.resolve(pos);
  const at = Math.min(pos + (item.to - item.from), $pos.end());
  const caret = TextSelection.create(view.state.doc, at); // selection-ok: collapsed caret, user press
  view.focus();
  // A tall drawing closes up to a short source, which can be off the screen.
  view.dispatch(view.state.tr.setSelection(caret).scrollIntoView()); // selection-ok: a collapsed caret, on the user's press
}

function drawnWidget<T extends SourceItem>(
  drawer: SourceDrawer<T>,
  item: T,
  picture: Picture,
  covers: Attrs[],
): Decoration {
  const make = (view: EditorView, getPos: () => number | undefined): HTMLElement => {
    let node = picture.make();
    // Each comment keeps its own wrapper: a click looks at all of them (Editor.svelte).
    for (const attrs of covers) {
      const wrap = document.createElement("span");
      for (const [k, v] of Object.entries(attrs)) {
        // The desktop app's content policy refuses a style set as an attribute.
        if (k === "style") wrap.style.cssText = v;
        else wrap.setAttribute(k, v);
      }
      wrap.append(node);
      node = wrap;
    }
    const root = drawer.box(item);
    root.contentEditable = "false";
    root.append(node);
    root.addEventListener("click", (e) => {
      if (e.button !== 0 || e.shiftKey || root.closest("a[href]")) return;
      // A drag that started or ended here made a selection: leave it.
      if (!view.state.selection.empty) return;
      const { doc } = view.state;
      const pos = getPos();
      // After the click has reached the editor: this removes the drawing, and
      // the comment under it is found by walking up from the click's target.
      // An edit that lands in between moves the drawing, or removes it with its place.
      setTimeout(() => placeCaret(view, view.state.doc === doc ? pos : getPos(), item), 0);
    });
    return root;
  };
  return Decoration.widget(item.from, make, {
    side: -1,
    ignoreSelection: true,
    marks: item.marks,
    key: `drawn:${item.to - item.from}:${JSON.stringify(covers)}:${idOf(picture)}`,
  });
}

/**
 * Under a block's source while it is edited: the drawing, or what is wrong with it.
 * After the block, not in it: a box behind the last line hides a line just opened
 * with Enter, and the End key lands behind the box.
 */
function previewWidget(
  previewBox: () => HTMLElement,
  item: SourceItem,
  drawing: Drawing,
): Decoration {
  const make = (): HTMLElement => {
    const root = previewBox();
    root.contentEditable = "false";
    root.classList.add("drawn-preview");
    if (drawing.picture) {
      root.append(drawing.picture.make());
      // The last one that could be drawn, behind what is wrong now.
      if (drawing.error !== undefined) root.classList.add("drawn-stale");
    }
    if (drawing.error !== undefined) {
      const why = document.createElement("div");
      why.className = "drawn-problem";
      why.textContent = drawing.error;
      root.append(why);
    }
    return root;
  };
  return Decoration.widget(item.to + 1, make, {
    side: -1,
    ignoreSelection: true,
    marks: [],
    key: `drawn-preview:${drawing.error ?? ""}:${idOf(drawing.picture)}`,
  });
}

/** A piece whose source shows: it is being edited, or can't be drawn. */
function showSource<T extends SourceItem>(
  drawer: SourceDrawer<T>,
  item: T,
  shown: boolean,
  drawing: Drawing | null,
  out: Decoration[],
): void {
  const { blocks } = drawer;
  if (blocks && item.block !== undefined) {
    const cls = shown ? "drawn-editing" : "drawn-error";
    out.push(Decoration.node(item.block, item.to + 1, { class: cls }));
    if (drawing) out.push(previewWidget(() => blocks.previewBox(), item, drawing));
    return;
  }
  const cls = drawer.inlineClass ?? "";
  const attrs: Attrs = shown
    ? { class: cls }
    : { class: `${cls} drawn-error`, title: drawing?.error ?? "" };
  out.push(Decoration.inline(item.from, item.to, attrs));
}

/** A piece under its picture. */
function coverSource<T extends SourceItem>(
  drawer: SourceDrawer<T>,
  item: T,
  picture: Picture,
  covers: readonly DecorationSet[],
  out: Decoration[],
): void {
  if (item.block !== undefined) {
    out.push(Decoration.node(item.block, item.to + 1, { class: "drawn-block" }));
  }
  out.push(drawnWidget(drawer, item, picture, coverAttrs(covers, item.from, item.to)));
  out.push(
    Decoration.inline(item.from, item.to, {
      class: item.source.includes("\n") ? "drawn-hide drawn-hide-lines" : "drawn-hide",
      ...(drawer.hideSource ? { "aria-hidden": "true" } : {}),
    }),
  );
}

function drawingOf<T extends SourceItem>(
  drawer: SourceDrawer<T>,
  last: LastPictures,
  item: T,
  index: number,
  shown: boolean,
): Drawing | null {
  // A piece in a line is not drawn while its source shows; a block is, under it.
  const needed = !shown || item.block !== undefined;
  const fresh = needed ? drawer.draw(item) : null;
  return drawer.keepLast ? last.over(fresh, index, shown) : fresh;
}

function build<T extends SourceItem>(
  drawer: SourceDrawer<T>,
  last: LastPictures,
  doc: PmNode,
  isShown: (item: T) => boolean,
  covers: readonly DecorationSet[],
): DecorationSet {
  const out: Decoration[] = [];
  const items = drawer.items(doc);
  drawer.start?.();
  last.start(items);
  items.forEach((item, index) => {
    if (item.isNode) {
      const spec: DrawnNode = { drawn: drawer.draw(item)?.picture ?? null };
      out.push(Decoration.node(item.from, item.to, {}, spec));
      return;
    }
    const shown = isShown(item);
    if (item.source.trim() === "") {
      if (drawer.blocks && item.block !== undefined && !shown) {
        const { emptyClass } = drawer.blocks;
        out.push(Decoration.node(item.block, item.to + 1, { class: emptyClass }));
      }
      return;
    }
    const drawing = drawingOf(drawer, last, item, index, shown);
    if (shown || drawing?.error !== undefined) showSource(drawer, item, shown, drawing, out);
    else if (drawing?.picture) coverSource(drawer, item, drawing.picture, covers, out);
  });
  drawer.finish?.();
  return out.length > 0 ? DecorationSet.create(doc, out) : DecorationSet.empty;
}

/** What a build reads, compared to tell whether the last one still stands. */
function inputsOf<T extends SourceItem>(
  state: EditorState,
  items: readonly T[],
  pass: number,
  isFresh: boolean,
) {
  const reveal = pmdViewKey.getState(state)?.reveal ?? state.selection;
  const isIn = (it: T) => !it.isNode && reveal.from >= it.from && reveal.to <= it.to;
  const at = items.find(isIn);
  // The caret a new editor starts with was put there by no one. A piece in a line stays
  // drawn then, as what is typed shows before it; in a covered block it would not show.
  const start = isFresh && at && at.block === undefined && startOf(state.doc).from;
  const isStart = reveal.from === start && reveal.to === start;
  const inside = isStart ? undefined : at;
  const ann = annotationPluginKey.getState(state);
  const auth = authorshipPluginKey.getState(state)?.decorations;
  const fr = findReplaceKey.getState(state);
  return {
    doc: state.doc,
    inside: inside ?? null,
    match: fr?.matches[fr.activeIndex] ?? null,
    ann: ann instanceof DecorationSet ? ann : null,
    auth: auth instanceof DecorationSet ? auth : null,
    pass,
  };
}

/** Holds the top of the block that opens: its source comes where its drawing was. */
function takeTop(view: EditorView, pos: number, scroller: Element | null): (() => void) | null {
  const top = () => {
    const dom = view.nodeDOM(pos);
    return dom instanceof Element ? dom.getBoundingClientRect().top : null;
  };
  const before = scroller && top();
  if (before === null) return null;
  return () => {
    const after = top();
    if (scroller && after !== null && after !== before) scroller.scrollTop += after - before;
  };
}

const isPlainArrow = (e: KeyboardEvent): boolean =>
  (e.key === "ArrowDown" || e.key === "ArrowUp") &&
  !(e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.isComposing);

/** The drawn block that Down or Up goes into from the caret's line, if that is what comes next. */
function nextDrawn(
  view: EditorView,
  items: readonly SourceItem[],
  down: boolean,
): SourceItem | null {
  const { selection } = view.state;
  if (!(selection instanceof TextSelection) || !selection.empty) return null;
  const { $head } = selection;
  // In a table the line below is not what comes next in the document.
  if (isInTable(view.state)) return null;
  const beside = $head.doc.resolve(down ? $head.after() : $head.before());
  const next = Selection.findFrom(beside, down ? 1 : -1);
  const item = items.find((it) => it.block !== undefined && it.from === next?.$head.start());
  if (!item || !view.endOfTextblock(down ? "down" : "up")) return null;
  const dom = view.nodeDOM(item.block as number);
  // Open already when it can't be drawn: then the browser knows its lines.
  const covered = dom instanceof Element && dom.matches(".drawn-block");
  return covered && dom.getClientRects().length > 0 ? item : null;
}

/**
 * Down goes to the first line of a drawn block's source, and Up to its last, at the
 * place the caret had in its own line. Left to the browser it lands on any line, as
 * they all stand in one place under the drawing.
 */
function goInto(view: EditorView, item: SourceItem, down: boolean): void {
  const { left } = view.coordsAtPos(view.state.selection.head);
  const text = view.state.doc.textBetween(item.from, item.to);
  const from = item.from + (down ? 0 : text.lastIndexOf("\n") + 1);
  const go = (pos: number) => {
    const caret = TextSelection.create(view.state.doc, pos); // selection-ok: a collapsed caret, on the user's key
    view.dispatch(view.state.tr.setSelection(caret).scrollIntoView()); // selection-ok: the same
  };
  go(from);
  // Its lines have places now that it is open.
  const line = view.coordsAtPos(from);
  const at = view.posAtCoords({ left, top: (line.top + line.bottom) / 2 })?.pos;
  if (at !== undefined && at > from && at <= item.to) go(at);
}

export function drawnSource<T extends SourceItem>(key: PluginKey, drawer: SourceDrawer<T>): Plugin {
  const pictures = new LastPictures();
  let pass = 0;
  let last: { inputs: ReturnType<typeof inputsOf<T>>; set: DecorationSet } | null = null;
  let live: EditorView | null = null;
  let putBack: (() => void) | null = null;
  /** The user has not touched it yet: what is drawn above the caret then belongs on screen. */
  let isFresh = true;
  const buildAgain = laterBuild(key, () => pass++);

  /** What is read stays where it is on screen while a piece opens, closes or is drawn. */
  const holdPlace = (now: ReturnType<typeof inputsOf<T>>) => {
    const old = last?.inputs;
    if (!live || putBack || old?.doc !== now.doc) return;
    const turned = old.inside !== now.inside;
    if (old.pass === now.pass && !turned) return;
    const scroller = live.dom.closest('[data-testid="editor-scroll-container"]');
    if (isFresh && !scroller?.scrollTop) return;
    const opened = turned ? now.inside : null;
    putBack = opened
      ? takeTop(live, opened.block ?? now.doc.resolve(opened.from).before(), scroller)
      : takeTypingPlace(scroller);
  };

  const spec: DrawsSource & ConstructorParameters<typeof Plugin>[0] = {
    key,
    drawsSource: (state) => drawer.active() && drawer.items(state.doc).length > 0,
    view: (view) => {
      live = view;
      for (const touch of ["keydown", "pointerdown"]) {
        view.dom.addEventListener(touch, () => (isFresh = false), { once: true });
      }
      let waiting = false;
      let frame = 0;
      // What arrives together is shown together, and nothing under a held mouse
      // button: what is pressed would move away from the pointer.
      const redraw = () => {
        waiting = true;
        frame ||= requestAnimationFrame(() => {
          frame = 0;
          if (view.isDestroyed || pmdViewKey.getState(view.state)?.held) return;
          waiting = false;
          pass++;
          redrawPlugin(view, key, {});
        });
      };
      const attached = drawer.attach?.(view, redraw);
      return {
        update: () => {
          putBack?.();
          putBack = null;
          attached?.update?.();
          if (waiting) redraw();
          buildAgain(view, drawer.active() && drawer.deferred === true);
        },
        destroy: () => {
          live = null;
          cancelAnimationFrame(frame);
          attached?.destroy?.();
        },
      };
    },
    props: {
      handleKeyDown(view, e) {
        const down = e.key === "ArrowDown";
        if (!drawer.blocks || !drawer.active() || !isPlainArrow(e)) return false;
        // The keys are the slash menu's while it is open, and this may be asked first.
        if (slashCommandPluginKey.getState(view.state)?.active) return false;
        const item = nextDrawn(view, drawer.items(view.state.doc), down);
        if (item) goInto(view, item, down);
        return item !== null;
      },
      decorations(state) {
        if (!drawer.active() || !drawer.ready()) return null;
        const inputs = inputsOf(state, drawer.items(state.doc), pass, isFresh);
        const old = last?.inputs;
        if (last && old && Object.entries(inputs).every(([k, v]) => old[k as "doc"] === v)) {
          return last.set;
        }
        holdPlace(inputs);
        const { inside, match } = inputs;
        const set = build(
          drawer,
          pictures,
          state.doc,
          (it) => it === inside || (!!match && match.from < it.to && match.to > it.from),
          [inputs.auth, inputs.ann].filter((s) => s !== null),
        );
        last = { inputs, set };
        return set;
      },
    },
  };
  return new Plugin(spec);
}
