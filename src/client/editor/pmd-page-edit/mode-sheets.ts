/**
 * The mode's constructed style sheets, adopted at the tail of the document's
 * in one fixed order (moved out of `plugin.ts`, PR 4.7):
 *
 *  base, frame, flow, pages…, scratch, colours…
 *
 * - `base`: the mode's own rules (`baseSheetText` + `MODE_CSS`), written once;
 * - `frame`: the editor's box sized to the pages;
 * - `flow`: the fonts of the blocks that unpaired before they were measured;
 * - one sheet per page: the lengths and run rules of the blocks whose first
 *   line is on it (`pageSheetText`);
 * - `scratch`: the lengths of the blocks a pass is measuring from scratch,
 *   while it measures them. Any sheet write restyles the whole document, and
 *   a page sheet's costs about twice a near-empty one's (27 ms against 13 at
 *   75 pages, measured 12-29), so a pass writes its rounds here and each page
 *   sheet once at its end. After the page sheets, so its rules win over a
 *   kept prefix's older ones at equal specificity;
 * - one colour sheet per page, last: a run's colour beats the mode's black
 *   reset at equal specificity (rule 4).
 *
 * Every sheet is replaced only when its text changed (`put`).
 */
const texts = new WeakMap<CSSStyleSheet, string>();
let writes = 0;

/** How many sheets `put` replaced, ever: the view compares it across a pass. */
export function sheetWrites(): number {
  return writes;
}

/** A sheet replaced only when its text changed: each replace restyles the whole editor. */
export function put(sheet: CSSStyleSheet, text: string): void {
  if (texts.get(sheet) === text) return;
  sheet.replaceSync(text);
  texts.set(sheet, text);
  writes++;
}

export class ModeSheets {
  readonly base = new CSSStyleSheet();
  readonly frame = new CSSStyleSheet();
  readonly flow = new CSSStyleSheet();
  readonly scratch = new CSSStyleSheet();
  private readonly pages = new Map<number, CSSStyleSheet>();
  private readonly colours = new Map<number, CSSStyleSheet>();

  /** Page `n`'s sheets replaced by `text`, each only when it changed. */
  writePages(sheets: ReadonlyMap<number, string>): void {
    for (const [n, text] of sheets) put(this.page(this.pages, n), text);
    this.attach();
  }

  /** Every page sheet emptied (a new scale: no kept length holds). */
  clearPages(): void {
    for (const sheet of this.pages.values()) put(sheet, "");
  }

  /** The colour sheets replaced by `byPage`; a page not in it is emptied. */
  writeColours(byPage: ReadonlyMap<number, string>): void {
    for (const [page, sheet] of this.colours) if (!byPage.has(page)) put(sheet, "");
    for (const [page, text] of byPage) put(this.page(this.colours, page), text);
    this.attach();
  }

  private page(map: Map<number, CSSStyleSheet>, n: number): CSSStyleSheet {
    let sheet = map.get(n);
    if (!sheet) map.set(n, (sheet = new CSSStyleSheet()));
    return sheet;
  }

  private mine(): Set<CSSStyleSheet> {
    return new Set<CSSStyleSheet>([
      this.base,
      this.frame,
      this.flow,
      this.scratch,
      ...this.pages.values(),
      ...this.colours.values(),
    ]);
  }

  /**
   * Our sheets at the tail of the document's, in order. Assigned only when
   * they are not already there: any assignment restyles the whole document,
   * which on a long one costs tens of milliseconds.
   */
  attach(): void {
    const sorted = (m: Map<number, CSSStyleSheet>) =>
      [...m].sort(([a], [z]) => a - z).map(([, sheet]) => sheet);
    const sheets = [
      this.base,
      this.frame,
      this.flow,
      ...sorted(this.pages),
      this.scratch,
      ...sorted(this.colours),
    ];
    const now = document.adoptedStyleSheets;
    const at = now.length - sheets.length;
    const mine = this.mine();
    if (
      at >= 0 &&
      sheets.every((s, i) => now[at + i] === s) &&
      !now.slice(0, at).some((s) => mine.has(s))
    )
      return;
    document.adoptedStyleSheets = [...now.filter((s) => !mine.has(s)), ...sheets];
  }

  /** Every sheet of ours taken off the document, and the page and colour sheets dropped. */
  detach(): void {
    const mine = this.mine();
    // Assigned only when one of ours is there: any assignment restyles the
    // whole document, and a cleared layout can reach here twice.
    if (document.adoptedStyleSheets.some((s) => mine.has(s)))
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => !mine.has(s));
    this.pages.clear();
    this.colours.clear();
    // A pass that threw can leave its rounds here; the next attach adopts it.
    put(this.scratch, "");
  }
}
