// What other programs put on the clipboard as HTML, rewritten so that it reads
// as the document it came from. Word writes its lists as paragraphs, Google Docs
// puts a `<br>` between blocks, mail programs use empty paragraphs and double
// `<br>`s as spacing, and web pages wrap code, formulas and task lists in markup
// of their own. Unhandled, each of those was saved to the file as `\` lines,
// empty paragraphs or stray text.
//
// Only for files that can hold formatting (`.md`, `.pmd`): a plain-text file
// takes the clipboard's text instead (`editor-props.ts`). Everything here works
// on an inert document and only takes markup away or renames it, so whatever the
// result says is still read by the schema's own rules and sanitizers.

import { DOMParser, type ParseOptions, type Slice } from "@tiptap/pm/model";
import { scanMath } from "../../../shared/math/scan";
import { splitBlockAt } from "./paste-breaks";
import { isEditorHtml, parsePastedHtml, textNodes } from "./paste-whitespace";
import { rebuildWordLists } from "./paste-word-lists";

/** Marks what a copy out of Tandem adds for other programs, so a paste back takes it off. */
export const COPY_ONLY_ATTR = "data-tandem-copy-only";

/** Blocks that only group others: text straight inside one is a paragraph. */
const CONTAINERS = new Set([
  "BODY",
  "DIV",
  "BLOCKQUOTE",
  "SECTION",
  "ARTICLE",
  "MAIN",
  "HEADER",
  "FOOTER",
  "ASIDE",
  "CENTER",
  "FIGURE",
]);
/** Every other block. */
const OTHER_BLOCKS = new Set([
  "P",
  "LI",
  "TD",
  "TH",
  "DT",
  "DD",
  "FIGCAPTION",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "PRE",
  "UL",
  "OL",
  "DL",
  "TABLE",
  "THEAD",
  "TBODY",
  "TFOOT",
  "TR",
  "HR",
  "ADDRESS",
  "FORM",
  "FIELDSET",
  "DETAILS",
  "NAV",
]);
/** Elements that show something though they hold no text. */
const SHOWS = "img,hr,input,table,pre,video,audio,iframe,canvas,object";
const BLANK = /^[\s\u00a0\u200b\ufeff]*$/;
/** Collapsible space, and the no-break space an editor puts at an edge to keep one. */
const EDGE_SPACE = " \t\n\r\f\u00a0";

const isText = (n: Node | null | undefined): n is Text => n?.nodeType === 3;
const isElement = (n: Node | null | undefined): n is Element => n?.nodeType === 1;
const isBreak = (n: Node | null | undefined): n is Element => isElement(n) && n.tagName === "BR";
const isBlock = (n: Node | null | undefined): n is Element =>
  isElement(n) && (CONTAINERS.has(n.tagName) || OTHER_BLOCKS.has(n.tagName));

const isInline = (n: Node | null | undefined): n is Element => isElement(n) && !isBlock(n);

function trimLead(text: Text): void {
  let at = 0;
  while (at < text.data.length && EDGE_SPACE.includes(text.data[at])) at++;
  if (at > 0) text.data = text.data.slice(at);
}

function trimTail(text: Text): void {
  let end = text.data.length;
  while (end > 0 && EDGE_SPACE.includes(text.data[end - 1])) end--;
  if (end < text.data.length) text.data = text.data.slice(0, end);
}

const styleOf = (el: Element): string => el.getAttribute("style") ?? "";
/** The value a `style` attribute ends up giving `property`. */
function styleValue(el: Element, property: string): string | null {
  let value: string | null = null;
  for (const part of styleOf(el).split(";")) {
    const at = part.indexOf(":");
    if (at > 0 && part.slice(0, at).trim().toLowerCase() === property) {
      value = part
        .slice(at + 1)
        .trim()
        .toLowerCase();
    }
  }
  return value;
}

function retag(el: Element, tag: string): Element {
  const out = el.ownerDocument.createElement(tag);
  for (const { name, value } of Array.from(el.attributes)) {
    // The HTML parser takes names (`<td =x>`) that `setAttribute` throws on.
    if (/^[\w-]+$/.test(name)) out.setAttribute(name, value);
  }
  out.append(...Array.from(el.childNodes));
  el.replaceWith(out);
  return out;
}

const unwrap = (el: Element): void => el.replaceWith(...Array.from(el.childNodes));

function comments(root: Element): Comment[] {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_COMMENT);
  const out: Comment[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n as Comment);
  return out;
}

// --- formulas -------------------------------------------------------------

/** A formula drawn by KaTeX carries its LaTeX source; without it each symbol pastes twice. */
function readFormulas(root: Element, math: boolean): void {
  for (const drawn of root.querySelectorAll(".katex-display, .katex")) {
    if (!root.contains(drawn)) continue; // inside one already read
    const tex = drawn.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
    if (tex == null) continue;
    const doc = root.ownerDocument;
    const source = tex.trim();
    if (drawn.classList.contains("katex-display") && math && !source.includes("$$")) {
      const pre = doc.createElement("pre");
      pre.setAttribute("data-math-fence", "fence");
      const code = doc.createElement("code");
      code.className = "language-math";
      code.textContent = source;
      pre.append(code);
      drawn.replaceWith(pre);
      continue;
    }
    drawn.replaceWith((math && inlineFormula(drawn, source)) || source);
  }
}

/** `$source$`, when it reads back as that one formula where it stands. */
function inlineFormula(drawn: Element, source: string): string | null {
  const lines = source.split("\n").map((line) => line.trim());
  // A comment would run on over the joined line.
  if (lines.slice(0, -1).some((line) => line.includes("%"))) return null;
  const text = `$${lines.filter(Boolean).join(" ")}$`;
  const before = drawn.previousSibling?.textContent?.slice(-1) ?? "";
  const after = drawn.nextSibling?.textContent?.slice(0, 1) ?? "";
  const spans = scanMath(before + text + after);
  const only = spans.length === 1 ? spans[0] : null;
  return only && only.from === before.length && only.to - only.from === text.length ? text : null;
}

// --- code -----------------------------------------------------------------

/** The code's text, where a line may be a box of its own (`<div>`) or end in a `<br>`. */
function codeText(from: Element): string {
  const out: string[] = [];
  const newLine = (): void => {
    if (out.length > 0 && !out[out.length - 1].endsWith("\n")) out.push("\n");
  };
  const read = (el: Element): void => {
    for (const n of el.childNodes) {
      if (isText(n)) {
        if (n.data) out.push(n.data);
      } else if (isBreak(n)) out.push("\n");
      else if (isElement(n)) {
        const box = isBlock(n);
        if (box) newLine();
        read(n);
        if (box && n.nextSibling) newLine();
      }
    }
  };
  read(from);
  return out.join("");
}

/** Takes away buttons for what they do; one within a sentence is part of its words. */
function dropButtons(root: Element): void {
  const holdsCode = new Map<Element, boolean>();
  for (const button of root.querySelectorAll("button")) {
    const parent = button.parentElement;
    if (!parent) continue;
    let code = holdsCode.get(parent);
    if (code === undefined) {
      code = !!parent.closest("pre") || (parent !== root && !!parent.querySelector("pre"));
      holdsCode.set(parent, code);
    }
    const says = (button.textContent ?? "").trim();
    const inSentence = isText(beside(button, true)) || isText(beside(button, false));
    if (code || !says || (!inSentence && /^cop(?:y|ied)\b/i.test(says))) {
      button.remove();
    } else unwrap(button);
  }
}

/** Does the box around a code block open with `n`, and does that only name the language? */
function isLabel(n: Node | null, language: string): n is Element {
  if (!isElement(n) || !/^(?:DIV|SPAN|HEADER|FIGCAPTION)$/.test(n.tagName)) return false;
  if (beside(n, true) || n.querySelector(`a,ul,ol,${SHOWS}`)) return false;
  return n.textContent?.trim().toLowerCase() === language.toLowerCase();
}

/** A code block is its code: no language label, "Copy" button or line boxes. */
function plainCodeBlocks(root: Element): void {
  for (const pre of root.querySelectorAll("pre")) {
    if (pre.hasAttribute("data-math-fence")) continue;
    const codes = pre.querySelectorAll("code");
    const from = codes.length === 1 ? codes[0] : pre;
    const language = /(?:^|\s)(?:lang(?:uage)?-|brush:\s*)([\w+#.-]+)/.exec(
      `${codes[0]?.className ?? ""} ${pre.className}`,
    )?.[1];
    const code = root.ownerDocument.createElement("code");
    if (language) {
      code.className = `language-${language}`;
      const label = beside(pre, true);
      if (isLabel(label, language) && label.parentElement !== root) label.remove();
    }
    code.textContent = codeText(from).replace(/\n$/, "");
    pre.replaceChildren(code);
  }
}

// --- lists ----------------------------------------------------------------

/** Google Docs goes nine levels deep. */
const MAX_LEVEL = 9;

function levelOf(list: Element): number {
  const level = Number(list.querySelector(":scope > li")?.getAttribute("aria-level"));
  return level >= 1 ? Math.min(Math.floor(level), MAX_LEVEL) : 1;
}

/** What stands before or after `list`, past the breaks that draw blank lines between lists. */
function besideList(list: Element, before: boolean): Node | null {
  let next = beside(list, before);
  while (isBreak(next)) next = beside(next, before);
  return next;
}

/** Takes away the breaks that stand straight after `list`. */
function dropBreaksAfter(list: Element): void {
  let next = list.nextSibling;
  while (isBreak(next) || (isText(next) && BLANK.test(next.data))) {
    next.remove();
    next = list.nextSibling;
  }
}

const isList = (n: Node | null | undefined): n is HTMLUListElement | HTMLOListElement =>
  isElement(n) && (n.tagName === "UL" || n.tagName === "OL");

/** Would the numbers of `next` be the same as items at the end of `list`? */
function countsOn(list: Element, next: Element): boolean {
  if (next.tagName !== "OL") return true;
  const items = Array.from(list.children).filter((el) => el.tagName === "LI").length;
  const startOf = (el: Element): number => Number(el.getAttribute("start") ?? 1);
  return startOf(next) === startOf(list) + items;
}

/** Puts the items of `next` at the end of `list`, when they go on where it stopped. */
function goesOn(list: Element | null, next: Element): boolean {
  const same = isList(list) && list.tagName === next.tagName && levelOf(list) === levelOf(next);
  if (!same || !countsOn(list, next)) return false;
  while (next.firstChild) list.append(next.firstChild);
  next.remove();
  return true;
}

/**
 * Google Docs closes a checklist where plain bullets start below one of its items,
 * and says how deep those are only in `aria-level`. They go back below that item,
 * and the checklist goes on after them.
 */
function nestLooseLists(root: Element): void {
  for (const list of root.querySelectorAll("ul,ol")) {
    if (levelOf(list) < 2) continue;
    const before = besideList(list, true);
    if (!isList(before) || levelOf(before) >= levelOf(list)) continue;
    if (isList(list.parentElement)) continue;
    let into = before;
    for (let depth = levelOf(list) - 1; depth > levelOf(before); depth--) {
      const last = into.lastElementChild;
      const deeper = isList(last) ? last : last?.lastElementChild;
      if (!isList(deeper)) break;
      into = deeper;
    }
    const after = besideList(list, false);
    dropBreaksAfter(before);
    // A list straight inside a list is how Google Docs writes a deeper level.
    if (!goesOn(into.lastElementChild, list)) into.append(list);
    if (isList(after) && goesOn(before, after)) dropBreaksAfter(before);
  }
}

/** Task lists as Google Docs, GitHub and most web editors write them. */
function readTasks(root: Element): void {
  for (const li of root.querySelectorAll('li[role="checkbox"][aria-checked]')) {
    li.setAttribute("data-checked", String(li.getAttribute("aria-checked") === "true"));
    li.querySelector('img[aria-roledescription="checkbox"]')?.remove();
  }
  const seen = new Set<Element>();
  for (const box of root.querySelectorAll('input[type="checkbox" i]')) {
    const li = box.closest("li");
    if (li && !seen.has(li) && !li.hasAttribute("data-checked") && startsWith(li, box)) {
      li.setAttribute("data-checked", String(box.hasAttribute("checked")));
    }
    if (li) seen.add(li);
    box.remove();
  }
}

/** Is `el` the first thing `block` shows? */
function startsWith(block: Element, el: Element): boolean {
  for (let n: Node = el; n !== block; n = n.parentNode as Node) {
    for (let prev = n.previousSibling; prev; prev = prev.previousSibling) {
      if (!BLANK.test(prev.textContent ?? "")) return false;
    }
  }
  return true;
}

// --- line breaks and spacing ----------------------------------------------

/** In text drawn with `white-space: pre`, a newline is a line break. */
function keepDrawnNewlines(root: Element): void {
  const drawn = new Map<Element, boolean>();
  const keeps = (el: Element | null): boolean => {
    if (!el || el === root) return false;
    const known = drawn.get(el);
    if (known !== undefined) return known;
    const own = styleValue(el, "white-space");
    const keep = own ? /^(?:pre|break-spaces)/.test(own) : keeps(el.parentElement);
    drawn.set(el, keep);
    return keep;
  };
  for (const text of textNodes(root)) {
    if (
      !text.data.includes("\n") ||
      !keeps(text.parentElement) ||
      text.parentElement?.closest("pre")
    )
      continue;
    // Between two blocks it is the markup's own line end.
    if (BLANK.test(text.data) && (isBlock(text.previousSibling) || isBlock(text.nextSibling))) {
      continue;
    }
    const parts: (string | Element)[] = [];
    for (const [i, line] of text.data.split(/\r?\n/).entries()) {
      if (i > 0) parts.push(root.ownerDocument.createElement("br"));
      if (line) parts.push(line);
    }
    text.replaceWith(...parts);
  }
}

/**
 * The first or last thing inside `el` that is not blank text, however deep. The
 * blank text in front of it goes: at the edge of a block it draws nothing.
 */
function edgeLeaf(el: Node, last: boolean): Node | null {
  let at: Node | null = el;
  while (at) {
    let child: Node | null = last ? at.lastChild : at.firstChild;
    while (child && isText(child) && /^[ \t\n\r\f]*$/.test(child.data)) {
      child.remove();
      child = last ? at.lastChild : at.firstChild;
    }
    if (!child) return at === el ? null : at;
    if (!isElement(child) || child.childNodes.length === 0) return child;
    at = child;
  }
  return null;
}

/** Drops the breaks at either end of `el`: they draw nothing, or a blank line. */
function trimBreaks(el: Element): void {
  for (const last of [false, true]) {
    for (let leaf = edgeLeaf(el, last); isBreak(leaf); leaf = edgeLeaf(el, last)) leaf.remove();
  }
}

/** What stands before or after `n`, blank text aside. */
function beside(n: Node, before: boolean): Node | null {
  let next = before ? n.previousSibling : n.nextSibling;
  while (next && isText(next) && BLANK.test(next.data)) {
    next = before ? next.previousSibling : next.nextSibling;
  }
  return next;
}

/** The break straight after this one. */
function doubled(br: Element): Element | null {
  const next = beside(br, false);
  return isBreak(next) ? next : null;
}

/**
 * Takes away the inline boxes that hold blocks (`<span><div>`, `<font><p>`), so the
 * text beside those blocks can be read as text beside blocks. One that says how its
 * text looks stays.
 */
function unwrapBoxes(root: Element): void {
  const seen = new Set<Element>();
  for (const el of Array.from(root.querySelectorAll("*")).filter(isBlock)) {
    let box = el.parentElement;
    while (box && box !== root && isInline(box) && !seen.has(box)) {
      seen.add(box);
      box = box.parentElement;
    }
  }
  for (const box of seen) {
    const plain = /^(?:SPAN|FONT|LABEL|[A-Z]+-.*)$/.test(box.tagName);
    if (plain && !/font-weight|font-style|text-decoration/i.test(styleOf(box))) unwrap(box);
  }
}

/**
 * Puts the loose text of a container into paragraphs, so a line break at the end
 * of it, or a blank line made of two, can be read the way it is drawn.
 */
function wrapLooseText(container: Element): void {
  const children = Array.from(container.childNodes);
  if (!children.some((n) => isInline(n) && (n.tagName === "BR" || n.querySelector("br")))) return;
  let run: Node[] = [];
  const flush = () => {
    if (run.some((n) => !isText(n) || n.data.trim())) {
      const p = container.ownerDocument.createElement("p");
      run[0].parentNode?.insertBefore(p, run[0]);
      p.append(...run);
    }
    run = [];
  };
  for (const child of children) {
    if (isBlock(child)) flush();
    else run.push(child);
  }
  flush();
}

/** Splitting a block copies the marks around the break; past this many copies it is left whole. */
const MAX_COPIES = 50_000;

function copiesFor(breaks: Element[], p: Element): number {
  let n = 0;
  for (const br of breaks) {
    for (let el = br.parentElement; el && el !== p; el = el.parentElement) {
      if (++n > MAX_COPIES) return n;
    }
  }
  return n;
}

/** `<br><br>` is how mail and web editors write a new paragraph. */
function splitAtBlankLines(p: Element): void {
  const breaks = Array.from(p.querySelectorAll("br"));
  if (copiesFor(breaks, p) > MAX_COPIES) return;
  for (let i = breaks.length - 1; i > 0; i--) {
    // Only the last of a run splits; those before it go, being blank lines.
    if (doubled(breaks[i - 1]) !== breaks[i]) continue;
    let first = i - 1;
    while (first > 0 && doubled(breaks[first - 1]) === breaks[first]) first--;
    for (let k = first; k < i; k++) breaks[k].remove();
    splitBlockAt(breaks[i], p);
    i = first;
  }
}

/** The other ways a line break is written, as `<br>`. */
function plainBreaks(root: Element): void {
  for (const mark of root.querySelectorAll('[data-stringify-type="paragraph-break"]')) {
    mark.replaceWith(
      root.ownerDocument.createElement("br"),
      root.ownerDocument.createElement("br"),
    );
  }
  for (const br of root.querySelectorAll("br.Apple-interchange-newline")) br.remove();
  // `<span><br></span>` is only a break.
  for (const br of root.querySelectorAll("span > br:only-child")) {
    const span = br.parentElement;
    if (span && !span.textContent?.trim()) span.replaceWith(br);
  }
}

/** Is this blank text, a break or an empty mark, at the edge of a block? */
const drawsNothing = (n: Node): n is Text | Element =>
  isText(n) || isBreak(n) || (isInline(n) && !n.matches(SHOWS));

/** Takes the breaks, spaces and empty marks away that stand straight before or after `at`. */
function clearBeside(at: Element, before: boolean): void {
  for (;;) {
    const next = before ? at.previousSibling : at.nextSibling;
    const inMarks = isInline(next) && next.childNodes.length > 0;
    const leaf = inMarks ? edgeLeaf(next, before) : next;
    if (isText(leaf) && !BLANK.test(leaf.data)) {
      if (!leaf.parentElement?.closest("pre")) (before ? trimTail : trimLead)(leaf);
      return;
    }
    // Marks left with nothing in them are the next thing to go.
    if (inMarks && !leaf) continue;
    if (!leaf || !drawsNothing(leaf)) return;
    leaf.remove();
  }
}

/**
 * Drops the breaks and spaces on either side of an image, and moves one that opens a
 * paragraph out in front of it. An image is a block here, so they draw nothing (in the
 * file each break was a line with only a backslash), and the paragraph would leave an
 * empty one before the image.
 */
function trimBesideImages(root: Element): void {
  for (const img of root.querySelectorAll("img")) {
    // The other files a `<picture>` offers are for browsers to choose from.
    if (img.parentElement?.tagName === "PICTURE") img.parentElement.replaceWith(img);
    // The boxes that hold this image and nothing else stand where it does.
    let at: Element = img;
    for (;;) {
      clearBeside(at, true);
      clearBeside(at, false);
      const box: Element | null = at.parentElement;
      if (!isInline(box) || box === root || box.childNodes.length > 1) break;
      at = box;
    }
    const p = at.closest("p");
    if (p && root.contains(p) && !p.closest("li,td,th") && edgeLeaf(p, false) === img) p.before(at);
  }
}

function readBreaks(root: Element): void {
  plainBreaks(root);
  unwrapBoxes(root);
  const all = [root, ...root.querySelectorAll("*")];
  for (const el of all) {
    if (el === root || CONTAINERS.has(el.tagName)) wrapLooseText(el);
  }
  trimBesideImages(root);
  for (const el of root.querySelectorAll("p,li,td,th,dt,dd,figcaption,h1,h2,h3,h4,h5,h6")) {
    if (!el.querySelector("br")) continue;
    trimBreaks(el);
    if (el.tagName === "P" && !el.closest("li,td,th")) splitAtBlankLines(el);
    else {
      for (const br of el.querySelectorAll("br")) {
        // One beside a block (a list in this item) ends a line that ends anyway.
        if (doubled(br) || isBlock(beside(br, false)) || isBlock(beside(br, true))) br.remove();
      }
    }
  }
}

/** Empty paragraphs are how other programs leave space; a file's own spacing does that here. */
function dropBlankBlocks(root: Element): void {
  // Children come after their parents, so walking back sees them first.
  const all = Array.from(root.querySelectorAll("*"));
  const blank = new Set<Node>();
  for (let i = all.length - 1; i >= 0; i--) {
    const el = all[i];
    if (el.matches(SHOWS) || el.matches("td,th,li")) continue;
    const empty = Array.from(el.childNodes).every(
      (n) => blank.has(n) || n.nodeType === 8 || (isText(n) && BLANK.test(n.data)),
    );
    if (!empty) continue;
    if (el.tagName === "P" || CONTAINERS.has(el.tagName)) el.remove();
    else blank.add(el);
  }
}

/** A no-break space at the edge of a block is what its editor put there to keep a space. */
function trimBlockEdges(root: Element): void {
  const edges = new Map<Element, { first: Text; last: Text }>();
  for (const text of textNodes(root)) {
    const block = text.parentElement?.closest("p,li,td,th,dt,dd,h1,h2,h3,h4,h5,h6,div,pre");
    if (!block || block.tagName === "PRE" || !root.contains(block)) continue;
    const seen = edges.get(block);
    if (seen) seen.last = text;
    else edges.set(block, { first: text, last: text });
  }
  for (const { first, last } of edges.values()) {
    trimLead(first);
    trimTail(last);
  }
}

// --- images, bold, tables -------------------------------------------------

/** An image is a block of its own here, so a paragraph or link holding only one would stay behind empty. */
function freeImages(root: Element): void {
  // The inner ones first, so what is left of them is what the outer one holds.
  for (const box of Array.from(root.querySelectorAll("p,a,span,picture")).reverse()) {
    const images: Element[] = [];
    const only = Array.from(box.childNodes).every((n) => {
      if (isText(n)) return BLANK.test(n.data);
      if (!isElement(n)) return false;
      if (n.tagName === "IMG") images.push(n);
      return n.tagName === "IMG" || n.tagName === "SOURCE";
    });
    if (only && images.length > 0) box.replaceWith(...images);
  }
}

const BOLD_WEIGHT = /^(?:bold|bolder|[6-9]00)$/;
const isBold = (el: Element): boolean =>
  el.tagName === "B" ||
  el.tagName === "STRONG" ||
  BOLD_WEIGHT.test(styleValue(el, "font-weight") ?? "");

/** A heading or header cell that is bold all through is bold already. */
function dropImpliedBold(root: Element): void {
  for (const block of root.querySelectorAll("h1,h2,h3,h4,h5,h6,th")) {
    const inside = (n: Text): boolean => {
      for (let el = n.parentElement; el; el = el.parentElement) {
        if (isBold(el)) return true;
        if (el === block) return false;
      }
      return false;
    };
    const texts = textNodes(block).filter((n) => !BLANK.test(n.data));
    if (texts.length === 0 || !texts.every(inside)) continue;
    for (const el of [block, ...block.querySelectorAll("*")]) {
      if (styleValue(el, "font-weight")) {
        el.setAttribute("style", styleOf(el).replace(/(^|;)\s*font-weight\s*:[^;]*/gi, "$1"));
      }
      if (el.tagName === "B" || el.tagName === "STRONG") unwrap(el);
    }
  }
}

function cellAlign(cell: Element): string | null {
  const only = cell.childElementCount === 1 ? cell.firstElementChild : null;
  for (const el of only && isBlock(only) ? [cell, only] : [cell]) {
    const align = styleValue(el, "text-align") ?? el.getAttribute("align")?.toLowerCase();
    if (align) return align === "right" || align === "center" ? align : null;
  }
  return null;
}

const MERGED_CELL = '[colspan]:not([colspan="1"]), [rowspan]:not([rowspan="1"])';

/** A Markdown table has a header row, and one alignment for each column. */
function readTables(root: Element): void {
  for (const table of root.querySelectorAll("table")) {
    if (table.querySelector("table")) continue; // a page's layout
    const rows = Array.from(table.querySelectorAll("tr"));
    if (rows.length === 0) continue;
    if (!table.querySelector("th")) {
      for (const cell of Array.from(rows[0].children)) if (cell.tagName === "TD") retag(cell, "th");
    }
    if (!table.querySelector(MERGED_CELL)) setAlign(table, rows);
  }
}

function setAlign(table: Element, rows: Element[]): void {
  if (table.hasAttribute("data-align")) return;
  const columns: (string | null | undefined)[] = rows[0]
    ? Array.from(rows[0].children, () => undefined)
    : [];
  for (const row of rows.slice(1)) {
    for (const [i, cell] of Array.from(row.children).entries()) {
      if (i >= columns.length || BLANK.test(cell.textContent ?? "")) continue;
      const align = cellAlign(cell);
      columns[i] = columns[i] === undefined || columns[i] === align ? align : null;
    }
  }
  if (columns.some((c) => c)) {
    table.setAttribute("data-align", JSON.stringify(columns.map((c) => c ?? null)));
  }
}

// --------------------------------------------------------------------------

export interface PastedHtmlOptions {
  /** Can the file hold LaTeX formulas? */
  math: boolean;
}

/** Rewrites pasted HTML as described at the top of this file. */
export function cleanPastedHtml(html: string, options: PastedHtmlOptions): string {
  try {
    return rewrite(html, options);
  } catch (err) {
    // A throw here would lose the paste, and the markup as it came is still readable.
    console.warn("[paste] could not tidy the pasted HTML:", err);
    return html;
  }
}

function rewrite(html: string, { math }: PastedHtmlOptions): string {
  const root = parsePastedHtml(html);
  if (!root) return html;
  if (isEditorHtml(root)) {
    // Copied out of an editor like this one: exactly what it was, less what a
    // copy adds for other programs.
    const added = root.querySelectorAll(`[${COPY_ONLY_ATTR}]`);
    for (const el of added) el.remove();
    return added.length > 0 ? root.innerHTML : html;
  }

  for (const comment of comments(root)) comment.remove();
  readFormulas(root, math);
  for (const el of root.querySelectorAll("style,script,template,svg,title,meta,link")) {
    el.remove();
  }
  dropButtons(root);
  for (const b of root.querySelectorAll("b,strong")) {
    if (/^(?:normal|[1-4]00)$/.test(styleValue(b, "font-weight") ?? "")) unwrap(b);
  }
  rebuildWordLists(root);
  plainCodeBlocks(root);
  nestLooseLists(root);
  readTasks(root);
  keepDrawnNewlines(root);
  readBreaks(root);
  dropBlankBlocks(root);
  freeImages(root);
  readTables(root);
  dropImpliedBold(root);
  trimBlockEdges(root);
  return root.innerHTML;
}

/**
 * Reads the pasted HTML with its `style` attributes in force. The desktop app's
 * content policy ignores them in parsed HTML, though not a style set by code, so
 * bold, italic and struck text written as a style was lost there: ProseMirror's
 * rules read `el.style`. Every rule on the way here reads the attribute's text.
 */
export const clipboardParser = {
  parseSlice(dom: Element, options: ParseOptions): Slice {
    for (const el of dom.querySelectorAll<HTMLElement>("[style]")) {
      if (el.style?.length === 0) el.style.cssText = styleOf(el);
    }
    const schema = options.context?.parent.type.schema;
    if (!schema) throw new Error("a paste has a place in the document");
    return DOMParser.fromSchema(schema).parseSlice(dom, options);
  },
} as unknown as DOMParser;
