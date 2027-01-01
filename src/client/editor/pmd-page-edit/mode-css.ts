/**
 * The page-editing mode's resets (`plugin.ts` adopts them in its base sheet),
 * scoped to `PE_ON`. A test holds them to a short named list of properties.
 */

import {
  childSelector,
  PE_LEFT_VAR,
  PE_LINE_VAR,
  PE_TOP_VAR,
} from "../../../shared/pmd/page-css.js";
import { PMD_PAGE_INK } from "../../utils/colors.js";
import { PE_FLOW, PE_FREE } from "./decoration-specs.js";
import { DRAWN as DRAWN_SEL, PAIRED as PAIRED_SEL, PE_ON } from "./page-sheet.js";

/** The part after `.pmd-pe-on>` of a child selector. */
const tail = (sel: Parameters<typeof childSelector>[1]) =>
  childSelector(PE_ON, sel).slice(PE_ON.length + 2);

/**
 * A paired or flowing top-level block; collapsed or a widget (neither drawn
 * nor free); a paired one.
 */
export const DRAWN = tail(DRAWN_SEL);
export const NOT_DRAWN = tail({
  not: { classes: [...DRAWN_SEL.is.classes, PE_FREE], has: DRAWN_SEL.is.has },
});
export const PAIRED = tail(PAIRED_SEL);

/**
 * The mode's resets, scoped to `PE_ON` (not decorations: they remove the
 * editor's own block margins and mark padding, which would otherwise move
 * the lines the record placed; the spike measured code padding at 3.8 pt).
 */
export const MODE_CSS = `
.${PE_ON} {
  padding: 0 !important; margin-left: auto !important; margin-right: auto !important;
  max-width: none !important; box-sizing: content-box !important;
  position: relative; z-index: 1; background: transparent !important;
  /* Its own formatting context: the first block's margin-top must not
     collapse through the root and move it (every pass would add it again). */
  display: flow-root !important;
  box-shadow: none !important; outline: none !important;
  /* The ink is the file's, on a white page: forced colours would turn it to
     the system's text colour (white on a dark scheme) over the drawing. */
  forced-color-adjust: none;
}
/* A section collapsed in the Text view is shown: the page draws all of it, and
   the chevrons that would open it are widgets, which are off here. */
.${PE_ON} > .tandem-heading-collapsed-hidden { display: revert !important; }
.${PE_ON} > * { border: 0 !important; box-shadow: none !important; background: none !important; }
/* Other plugins' widgets (cursors, id tags, placeholders) are off in the mode. */
.${PE_ON} .ProseMirror-widget:not([class*="pmd-pe-"]) { display: none !important; }
/* The editor's placeholder is a pseudo-element, not a widget: off too. */
.${PE_ON} > .is-empty::before { content: none !important; }
.${PE_ON} > ${NOT_DRAWN} { margin: 0 !important; padding: 0 !important; }
.${PE_ON} > ${DRAWN} {
  margin-right: 0 !important; margin-bottom: 0 !important;
  padding: 0 !important;
  /* The glyphs' own advances: no heading tracking from the editor or a theme
     (the gaps carry their own letter-spacing, on their own characters). */
  letter-spacing: 0 !important; word-spacing: normal !important;
}
.${PE_ON} > ${PAIRED} { margin-left: 0 !important; }
/* A flowing block's column and a free block's come from the page sheets
   (\`-f\`, \`-c\`, flow-lengths.ts) as ${PE_LEFT_VAR}, forced so no editor
   rule moves them; with no such class they start at the page's left, as before. */
.${PE_ON} > .${PE_FREE} {
  margin-top: 0 !important; margin-right: 0 !important; margin-bottom: 0 !important;
  padding: 0 !important;
}
.${PE_ON} > :is(.${PE_FLOW}, .${PE_FREE}) { margin-left: var(${PE_LEFT_VAR}, 0px) !important; }
/* Its first line's lift and its line pitch too (\`-f\`): with no such class
   the top margin is 0, as a free block's is, and the editor's pitch stands. */
.${PE_ON} > .${PE_FLOW} { margin-top: var(${PE_TOP_VAR}, 0px) !important; }
.${PE_ON} > .${PE_FLOW}:is([class$="-f"], [class*="-f "]) { line-height: var(${PE_LINE_VAR}) !important; }
/* A paired block's first line is placed by its spacer, which cannot go below
   zero: the editor's own top margin (a heading's 1.8em) would push it down. */
.${PE_ON} > ${PAIRED} { margin-top: 0 !important; }
/* A paired block's lines start where their margin puts them, from the left:
   a centred or indented block (a picture's caption) would move them. */
.${PE_ON} > ${PAIRED} { text-align: left !important; text-indent: 0 !important; }
/* A soft line end the editor draws as a space (.pmd-soft) in a paired block:
   collapsed to a space as the editor draws it, but never a place to wrap, as
   a paired line ends only at its spacer. */
.${PE_ON} > ${PAIRED} .pmd-soft { white-space: nowrap; }
/* Black ink and caret on the white pages, whatever the theme (text with no run
   class: typed at a block's start, after Enter); the colour sheet, adopted
   later, gives each run its own. Links set their colour on the <a> itself. */
.${PE_ON}, .${PE_ON} [data-tandem-author], .${PE_ON} a[href]:not([data-tandem-link-blocked]),
.${PE_ON} a[data-tandem-link-blocked] { color: ${PMD_PAGE_INK}; caret-color: ${PMD_PAGE_INK}; }
.${PE_ON} > ${DRAWN} :is(code, strong, em, a, s, u, mark) {
  padding: 0 !important; margin: 0 !important; border: 0 !important;
  font: inherit; letter-spacing: inherit; background: none;
}
`;
