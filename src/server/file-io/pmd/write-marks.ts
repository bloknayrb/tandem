/**
 * The writer's view of `*` and `~` flanking (SPEC 3.3, Emphasis, Struck
 * text): which marks would
 * not open or close where they stand, and so are written as their text, and
 * the escapes a piece needs where it meets its neighbours. Split from
 * write.ts for size.
 */

import type { PhrasingContent } from "mdast";
import { matchLabel } from "../../../shared/pmd/refs.js";
import { isAnySpace } from "../../../shared/pmd/space.js";

/**
 * Do the written parts end in a `!` that no backslash escapes? An even run of
 * backslashes before it escapes only itself. Reads back from the end of the
 * parts only (a joined string would be flattened at every check), so checking
 * before every link stays linear in the paragraph.
 */
export function endsWithBareBang(parts: string[]): boolean {
  let p = parts.length - 1;
  while (p >= 0 && parts[p] === "") p--;
  if (p < 0 || !parts[p].endsWith("!")) return false;
  let slashes = 0;
  let k = parts[p].length - 2;
  while (p >= 0) {
    const part = parts[p];
    while (k >= 0 && part[k] === "\\") {
      slashes++;
      k--;
    }
    if (k >= 0) break;
    p--;
    k = p >= 0 ? parts[p].length - 1 : -1;
  }
  return slashes % 2 === 0;
}

const WS = /^[\t\n\f\r\p{Zs}]$/u;
const PUNCT = /^[\p{P}\p{S}]$/u;

/** Can a run of `*` between `before` and `after` open (or, with the sides swapped, close)? */
function flanks(before: string | undefined, after: string | undefined): boolean {
  const ws = (c: string | undefined) => c === undefined || WS.test(c);
  const punct = (c: string | undefined) => c !== undefined && PUNCT.test(c);
  return !ws(after) && (!punct(after) || ws(before) || punct(before));
}

function lastChar(s: string): string | undefined {
  if (s === "") return undefined;
  // A surrogate pair is one character: take both halves.
  const pair = s.length > 1 && /[\uDC00-\uDFFF]/.test(s[s.length - 1]);
  const at = pair && /[\uD800-\uDBFF]/.test(s[s.length - 2]) ? s.length - 2 : s.length - 1;
  return String.fromCodePoint(s.codePointAt(at) as number);
}

function firstChar(s: string): string | undefined {
  return s === "" ? undefined : String.fromCodePoint(s.codePointAt(0) as number);
}

/**
 * Emphasis whose `*` runs would not open or close where they stand (SPEC 3.3:
 * `a*"b"*` holds none) is written as its text, and the loss reported.
 */
export function unflankedMarks(
  out: string[],
  inners: (string | null)[],
  nodes: PhrasingContent[],
  report: { droppedMarks: boolean },
  edges?: Edges,
  rejoins: (k: number) => boolean = () => false,
): void {
  // The text on either side of each piece, as far as flanking looks: the
  // last few characters before it (as already decided) and the first after
  // it. Kept as they go, since joining the rest per piece is quadratic.
  const after = edgesAfter(out, edges?.after);
  let tail = edges?.before ?? "";
  out.forEach((w, k) => {
    const inner = inners[k];
    const ch = nodes[k]?.type === "delete" ? "~" : "*";
    if (inner === null || inner === w) {
      tail = (tail + w).slice(-TAIL);
      return;
    }
    const stands = (before: string, next = after[k]) => {
      const fit = markFit(w, ch, before, next);
      return fit.opens && fit.closes && (!fit.joins || rejoins(k));
    };
    const spelled = stands(tail) ? tail : spellBeside(out, nodes, k, tail, stands);
    if (spelled === undefined) {
      out[k] = escapeJoins(inner as string, nodes, k);
      escapeBangBefore(out, k);
      report.droppedMarks = true;
    } else tail = spelled;
    // Enough characters to judge the last one and the escapes before it.
    if (out[k] !== "") tail = (tail + out[k]).slice(-TAIL);
  });
}

/**
 * What JavaScript counts as white space and SPEC 3.3 does not (`\v`, U+2028,
 * U+2029, U+FEFF). The hoisting in `normalize.ts` moves it out of a mark, and there
 * a run of `*` against punctuation does not flank (`<U+FEFF>**(a)**`). Written by its
 * number it does: the `;` or `&` is punctuation. A letter there is left for the save
 * to refuse, which tells the user to put a space in; this they could not see. Not so
 * where the mark holds a form field or a highlight at that side (`Add**:field{...}**`):
 * the editor shows no reason why a letter can't stand there.
 */
const isOddSpace = (c: string) => isAnySpace(c) && !WS.test(c);
const byNumber = (c: string) => `&#x${c.charCodeAt(0).toString(16).toUpperCase()};`;

/** What a mark holds at one of its sides, looking into the marks in it. */
function leaf(node: PhrasingContent, side: 0 | -1): PhrasingContent | undefined {
  let at: PhrasingContent | undefined = node;
  while (at && isMark(at)) at = at.children.at(side);
  return at;
}

const isMark = (n: PhrasingContent) =>
  n.type === "emphasis" || n.type === "strong" || n.type === "delete";

/** May the text `node`, whose character beside a mark is `c`, have it spelled by its number? */
const canSpell = (node: PhrasingContent | undefined, c: string, besideDirective: boolean) =>
  node?.type === "text" && (isOddSpace(c) || (besideDirective && /^[\p{L}\p{N}]$/u.test(c)));

/**
 * Write such a character straight before or after mark `k` by its number, if the mark
 * `stands` there then. The end of the text before the mark, or `undefined` if it does not.
 */
function spellBeside(
  out: string[],
  nodes: PhrasingContent[],
  k: number,
  tail: string,
  stands: (before: string, next?: string) => boolean,
): string | undefined {
  const [prev, next] = [out[k - 1] ?? "", out[k + 1] ?? ""];
  // Or the mark starts with what `spellBeforeDirective` wrote.
  const opens = isInlineDirective(leaf(nodes[k], 0)) || /^[*~]+&#x/.test(out[k]);
  const last = canSpell(nodes[k - 1], prev.slice(-1), opens);
  const first = canSpell(nodes[k + 1], next.slice(0, 1), isInlineDirective(leaf(nodes[k], -1)));
  const spelledPrev = last ? prev.slice(0, -1) + byNumber(prev.slice(-1)) : undefined;
  const spelledNext = first ? byNumber(next[0]) + next.slice(1) : undefined;
  // One of them if that will do. In place first, as `stands` may read the pieces.
  for (const [p, n] of [
    [spelledPrev, undefined],
    [undefined, spelledNext],
    [spelledPrev, spelledNext],
  ]) {
    if (p !== undefined) out[k - 1] = p;
    if (n !== undefined) out[k + 1] = n;
    const end = p?.slice(-TAIL) ?? tail;
    if (stands(end, n?.[0])) return end;
    if (p !== undefined) out[k - 1] = prev;
    if (n !== undefined) out[k + 1] = next;
  }
  return undefined;
}

/** Characters of the text before a piece that flanking looks at. */
const TAIL = 16;

/** Does the text end in a `ch` that no backslash escapes (an even run of them before it)? */
function endsWithBare(text: string, ch: string): boolean {
  if (!text.endsWith(ch)) return false;
  let k = text.length - 2;
  while (k >= 0 && text[k] === "\\") k--;
  return (text.length - 2 - k) % 2 === 0;
}

/** How a mark's runs stand where they are written (`markFit`). */
interface Fit {
  opens: boolean;
  closes: boolean;
  joins: boolean;
}

/**
 * Do a mark's `ch` runs (`*`, or `~` for struck text) open and close where
 * they stand, with `tail` the text before it and `next` the first character
 * after it? `joins` when one touches a neighbour's run (`**a***b*`): the two
 * then read as one run, which may still split as written, so the caller reads
 * them back.
 */
function markFit(w: string, ch: string, tail: string, next: string | undefined): Fit {
  // Flanking is judged on whole delimiter runs: a mark around a mark
  // (`***x***`) is one run of three on each side.
  const lead = w.indexOf(ch);
  let open = lead;
  while (w[open] === ch) open++;
  const end = w.lastIndexOf(ch);
  let close = end;
  while (close > open && w[close] === ch) close--;
  // Characters are judged whole, as the reader does: an emoji is one.
  const before = lead === 0 ? lastChar(tail) : lastChar(w.slice(0, lead));
  const after = end === w.length - 1 ? next : firstChar(w.slice(end + 1));
  // A run that touches a neighbour's run (`*a***b**`) is one run with it.
  const joinsBefore = lead === 0 && endsWithBare(tail, ch);
  const joinsAfter = end === w.length - 1 && next === ch;
  const inside = firstChar(w.slice(open));
  const insideEnd = lastChar(w.slice(0, close + 1));
  return {
    opens: flanks(before, inside),
    closes: flanks(after, insideEnd),
    joins: joinsBefore || joinsAfter,
  };
}

/**
 * A mark's text written in its place, with the escapes `writeChildren` gives
 * a piece where it meets its neighbours: the marks around it no longer stand
 * between it and a link after it, or an inline directive before it.
 */
function escapeJoins(inner: string, nodes: PhrasingContent[], k: number): string {
  let w = inner;
  const next = nodes[k + 1];
  if (next && isLinkLike(next) && endsWithBareBang([w])) w = `${w.slice(0, -1)}\\!`;
  if (isInlineDirective(nodes[k - 1]) && w.startsWith("{")) w = `\\${w}`;
  return w;
}

/**
 * A dropped mark whose text starts as a link (`[`) now meets a `!` written
 * just before the mark, which would make that link an image: escape the `!`.
 */
function escapeBangBefore(out: string[], k: number): void {
  if (!out[k].startsWith("[")) return;
  let p = k - 1;
  while (p >= 0 && out[p] === "") p--;
  if (p >= 0 && endsWithBareBang([out[p]])) out[p] = `${out[p].slice(0, -1)}\\!`;
}

/** A raw run that is a link or image by reference in its shortest form, `[name]` or `![name]`. */
export function isShortcutRef(n: PhrasingContent | undefined): boolean {
  if (n?.type !== "html" || !n.value.endsWith("]")) return false;
  const open = n.value.startsWith("![") ? 1 : 0;
  return n.value[open] === "[" && matchLabel(n.value, open) === n.value.length;
}

/** A link, or a raw run that starts as one: a `!` before it makes an image. */
export function isLinkLike(n: PhrasingContent): boolean {
  return n.type === "link" || (n.type === "html" && n.value.startsWith("["));
}

/** An inline directive, which a `{` right after takes as its attribute block. */
export function isInlineDirective(n: PhrasingContent | undefined): boolean {
  return n?.type === "html" && n.value.startsWith(":");
}

/** Does an odd run of backslashes, one that escapes, stand before `at`? */
function isEscaped(s: string, at: number): boolean {
  let k = at;
  while (k > 0 && s[k - 1] === "\\") k--;
  return (at - k) % 2 === 1;
}

/**
 * Written text that stands straight before an inline directive. After a letter,
 * digit or colon a `:` starts no directive (SPEC 3.3), so the field or highlight
 * would be text. That character by its number reads the same, and its `;` lets
 * the directive start. The `&` is not what stood there, though: a backslash
 * before it would escape it, and a `_` before it could close emphasis.
 */
export function spellBeforeDirective(s: string): string {
  const last = s.slice(-1);
  if (!/^[A-Za-z0-9:]$/.test(last)) return s;
  const at = s.length - 1;
  let head = s.slice(0, at);
  // Before a colon that backslash is its escape; before a letter it is text.
  if (isEscaped(s, at)) head = last === ":" ? head.slice(0, -1) : `${head}\\`;
  let run = head.length;
  while (head[run - 1] === "_") run--;
  const bare = head.length - run;
  if (bare > 0) {
    const marks = "\\_".repeat(bare);
    head = head.slice(0, run) + (isEscaped(head, run) ? marks.slice(1) : marks);
  }
  return head + byNumber(last);
}

/** The characters just outside a run of pieces, which flanking at its edges sees. */
export interface Edges {
  before?: string;
  after?: string;
}

/** Link text sits between `[` and `]`. */
export const BRACKETS: Edges = { before: "[", after: "]" };

/** For each piece, the first character of all the pieces after it. */
function edgesAfter(out: string[], end = ""): (string | undefined)[] {
  const res: (string | undefined)[] = new Array(out.length);
  let head = end;
  for (let k = out.length - 1; k >= 0; k--) {
    res[k] = firstChar(head);
    if (out[k] !== "") head = (out[k] + head).slice(0, 2);
  }
  return res;
}
