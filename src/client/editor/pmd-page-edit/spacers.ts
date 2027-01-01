/**
 * Every vertical length of an editable page (ADR-063 rules 1 and 9; PR 4.5):
 * each line's spacer height, set on the spacer widget's own element, never in
 * a stylesheet. At 75 pages the mode's DOM has some 77,000 elements, and any
 * stylesheet change makes the browser walk them all (12 to 25 ms measured),
 * while an inline style costs only the layout (1.5 to 2 ms): so a keystroke
 * that moves a line writes a height here and no sheet.
 *
 * ProseMirror ignores every mutation inside a widget but selection
 * (`WidgetViewDesc.ignoreMutation`), so these writes never reach its DOM
 * observer. Each declaration comes from `page-css.ts`'s checked `breakCss`,
 * so rule 9's list covers it as it covers the sheets. A widget keeps its
 * `key`, so ProseMirror keeps its element across decoration sets; one it makes
 * again is given its current height as it is made.
 */
import { breakCss, checkedDeclarations } from "../../../shared/pmd/page-css.js";
import { PE_BREAK } from "./decoration-specs.js";

export class Spacers {
  private readonly heights = new Map<string, number>();
  private readonly els = new Map<string, HTMLElement>();
  /** How many heights `set` changed, ever: the view compares it across a pass. */
  writes = 0;

  /** A spacer's element, as its widget makes it: given its current height. */
  adopt(id: string, el: HTMLElement): void {
    this.els.set(id, el);
    write(el, this.heights.get(id) ?? 0);
  }

  /**
   * The spacer elements already in `root`, each by its id class: ProseMirror
   * keeps keyed widgets while the decorations stay, so a plugin view made
   * again (after `reset`) would otherwise never see them and set no height.
   */
  readopt(root: HTMLElement): void {
    for (const el of root.querySelectorAll<HTMLElement>(`.${PE_BREAK}`)) {
      const id = [...el.classList].find((c) => c !== PE_BREAK);
      if (id && !this.els.has(id)) this.adopt(id, el);
    }
  }

  /** Spacer `id`'s height, CSS px; written to its element when it changed. */
  set(id: string, height: number): void {
    if (this.heights.get(id) === height) return;
    this.heights.set(id, height);
    this.writes++;
    const el = this.els.get(id);
    if (el) write(el, height);
  }

  /** A spacer no layout kept names any more: its height and element forgotten. */
  drop(id: string): void {
    this.heights.delete(id);
    this.els.delete(id);
  }

  /**
   * Every height forgotten (a new scale: each is set again before it is
   * read; a new layout at the same scale keeps them, and `keepOnly` trims
   * dead blocks'); the elements are kept, since ProseMirror made this
   * state's widgets before the pass that sets them. `keep` names the ones
   * nothing sets again (a flowing block's line 0).
   */
  clear(keep: ReadonlySet<string> = new Set()): void {
    for (const id of [...this.heights.keys()]) if (!keep.has(id)) this.heights.delete(id);
  }

  /**
   * The spacers of blocks `live` does not name (`<prefix>-s<line>`) forgotten:
   * a layout replaced before its pass adopted elements nothing measures.
   */
  keepOnly(live: ReadonlySet<string>): void {
    for (const id of [...this.els.keys(), ...this.heights.keys()]) {
      const cut = id.lastIndexOf("-s");
      if (cut < 0 || !live.has(id.slice(0, cut))) this.drop(id);
    }
  }

  /** Everything forgotten: the mode's end. */
  reset(): void {
    this.heights.clear();
    this.els.clear();
  }
}

function write(el: HTMLElement, height: number): void {
  for (const [p, v] of checkedDeclarations("break", breakCss(height))) el.style.setProperty(p, v);
}
