/**
 * The page-editing mode's resets (`plugin.ts` adopts them in its base sheet),
 * scoped to `PE_ON`. A test holds them to a short named list of properties.
 */

import {
  CONTAINER_TAGS,
  leafParents,
  leafPart,
  PE_AFTER_VAR,
  PE_LEFT_VAR,
  PE_TOP_VAR,
} from "../../../shared/pmd/page-css.js";
import { PMD_PAGE_INK } from "../../utils/colors.js";
import { PE_AFTER_FREE, PE_FLOW, PE_FREE } from "./decoration-specs.js";
import { DRAWN as DRAWN_SEL, PAIRED as PAIRED_SEL, PE_ON } from "./page-sheet.js";

/** A leaf's part of a child selector (after the `>`). */
const tail = leafPart;
/** The elements whose children are leaves: the root, and its lists, items and quotes. */
const LEAVES_OF = leafParents(PE_ON);
/** The containers themselves (not in a table cell). */
const CONTAINER = `.${PE_ON} :where(${CONTAINER_TAGS}):not(:where(td,th) *)`;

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
${LEAVES_OF} > .tandem-heading-collapsed-hidden { display: revert !important; }
${LEAVES_OF} > * { border: 0 !important; box-shadow: none !important; background: none !important; }
/* A list, item or quote is only a frame for its leaves: it adds nothing of its
   own (no margin, bullet, number, rule, italic or strike), so each leaf sits
   where the page puts it; the page draws the bullets and numbers. */
${CONTAINER} {
  margin: 0 !important; padding: 0 !important; border: 0 !important;
  background: none !important; list-style: none !important; display: block !important;
  font-style: inherit !important; text-decoration: none !important;
}
${CONTAINER}::marker, ${CONTAINER}::before { content: none !important; }
/* Other plugins' widgets (cursors, id tags, placeholders) are off in the mode. */
.${PE_ON} .ProseMirror-widget:not([class*="pmd-pe-"]) { display: none !important; }
/* The editor's placeholder is a pseudo-element, not a widget: off too. */
${LEAVES_OF} > .is-empty::before { content: none !important; }
${LEAVES_OF} > ${NOT_DRAWN} { margin: 0 !important; padding: 0 !important; }
${LEAVES_OF} > ${DRAWN} {
  margin-right: 0 !important; margin-bottom: 0 !important;
  padding: 0 !important;
  /* The glyphs' own advances: no heading tracking from the editor or a theme
     (the gaps carry their own letter-spacing, on their own characters). */
  letter-spacing: 0 !important; word-spacing: normal !important;
}
${LEAVES_OF} > ${PAIRED} { margin-left: 0 !important; }
/* A flowing block's column and a free block's come from the page sheets
   (\`-f\`, \`-c\`, flow-lengths.ts) as ${PE_LEFT_VAR}, forced so no editor
   rule moves them; with no such class they start at the page's left, as before. */
${LEAVES_OF} > .${PE_FREE} {
  margin-top: var(${PE_TOP_VAR}, 0px) !important; margin-right: 0 !important;
  margin-bottom: var(${PE_TOP_VAR}, 0px) !important;
  padding: 0 !important;
}
/* Below a typed block (\`-t\`), the same drop again: a paired block after it
   whose spacer has run out then starts where the layout will put it (the
   Windows retry of PR 3027: the items below a new one moved 14 px, not 24).
   After another free block, whose line boxes are a whole pitch high, less:
   it adds to, or collapses with, that block's bottom margin. */
${LEAVES_OF} > .${PE_FREE}.${PE_AFTER_FREE} { margin-top: var(${PE_AFTER_VAR}, 0px) !important; }
${LEAVES_OF} > :is(.${PE_FLOW}, .${PE_FREE}) { margin-left: var(${PE_LEFT_VAR}, 0px) !important; }
/* Its first line's lift too (\`-f\`): with no such rule the top margin is 0,
   as a free block's is. Its pitch is forced in the rule itself (flowCss). */
${LEAVES_OF} > .${PE_FLOW} { margin-top: var(${PE_TOP_VAR}, 0px) !important; }
/* A paired block's first line is placed by its spacer, which cannot go below
   zero: the editor's own top margin (a heading's 1.8em) would push it down. */
${LEAVES_OF} > ${PAIRED} { margin-top: 0 !important; }
/* A paired block's lines start where their margin puts them, from the left:
   a centred or indented block (a picture's caption) would move them. */
${LEAVES_OF} > ${PAIRED} { text-align: left !important; text-indent: 0 !important; }
/* A soft line end the editor draws as a space (.pmd-soft) in a paired block:
   collapsed to a space as the editor draws it, but never a place to wrap, as
   a paired line ends only at its spacer. */
${LEAVES_OF} > ${PAIRED} .pmd-soft { white-space: nowrap; }
/* Black ink and caret on the white pages, whatever the theme (text with no run
   class: typed at a block's start, after Enter); the colour sheet, adopted
   later, gives each run its own. Links set their colour on the <a> itself. */
.${PE_ON}, .${PE_ON} [data-tandem-author], .${PE_ON} a[href]:not([data-tandem-link-blocked]),
.${PE_ON} a[data-tandem-link-blocked] { color: ${PMD_PAGE_INK}; caret-color: ${PMD_PAGE_INK}; }
${LEAVES_OF} > ${DRAWN} :is(code, strong, em, a, s, u, mark) {
  padding: 0 !important; margin: 0 !important; border: 0 !important;
  font: inherit; letter-spacing: inherit; background: none;
}
`;
