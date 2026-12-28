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

export class Spacers {
  private readonly heights = new Map<string, number>();
  private readonly els = new Map<string, HTMLElement>();

  /** A spacer's element, as its widget makes it: given its current height. */
  adopt(id: string, el: HTMLElement): void {
    this.els.set(id, el);
    write(el, this.heights.get(id) ?? 0);
  }

  /** Spacer `id`'s height, CSS px; written to its element when it changed. */
  set(id: string, height: number): void {
    if (this.heights.get(id) === height) return;
    this.heights.set(id, height);
    const el = this.els.get(id);
    if (el) write(el, height);
  }

  /**
   * Every height forgotten (a new layout or scale: each is set again before
   * it is read); the elements are kept, since ProseMirror made this state's
   * widgets before the pass that sets them.
   */
  clear(): void {
    this.heights.clear();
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
