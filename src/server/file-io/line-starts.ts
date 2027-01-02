/**
 * Line ends next to what is kept as source (a tag, a footnote mark, a picture or a
 * link by reference, all `html` nodes), and hard breaks at a paragraph's end.
 *
 * The stringifier makes the line end before any `html` node a space, in case a tag
 * there would start a block. That joined lines that may well stand apart, and of a
 * hard break it took the line end and left the backslash, as text. A hard break at
 * the end of a paragraph left one too, and so did one before another line end.
 *
 * And one at the end of a callout's first line, where other apps want no backslash.
 *
 * Each function changes the tree for one `stringify` and gives back what undoes it:
 * a reload applies the same tree twice.
 */
import type { Root } from "mdast";
import { SKIP, visit } from "unist-util-visit";
import { calloutOf } from "../../shared/callout.js";
import { htmlBlockStart } from "../../shared/pmd/html.js";

/** The type an `html` node goes by while its line is kept: the library joins only `html`. */
export const LINE_SOURCE = "lineSource";

interface Inline {
  type: string;
  value?: string;
  children?: Inline[];
}
type Undo = () => void;

/** Run `each` on every list of siblings in a paragraph that has lines to look after. */
function inParagraphs(
  tree: Root,
  each: (siblings: Inline[], inMark: boolean, parent: Inline) => void,
): void {
  visit(tree, "paragraph", (paragraph) => {
    const stack: Inline[] = [paragraph];
    for (let node = stack.pop(); node; node = stack.pop()) {
      if (!node.children) continue;
      each(node.children, node !== paragraph, node);
      for (const child of node.children) stack.push(child);
    }
  });
}

/**
 * May a line of a paragraph start with the source at `at`? A run of source can hold
 * anything once someone has typed in it, so only what is known to stay in the paragraph
 * may. What follows counts too: typed text and a second run can finish a tag.
 */
function mayStartLine(siblings: Inline[], at: number, pmd: boolean): boolean {
  let line = "";
  for (let i = at; siblings[i]?.value !== undefined && !line.includes("\n"); i++) {
    line += siblings[i].value;
  }
  line = line.split("\n", 1)[0];
  if (pmd) return /^(?::[a-z]|!\[)/i.test(line);
  if (!/^(?:<\/?[a-z]|!?\[)/i.test(line)) return false;
  // `[^1]:` starts a footnote there, also where the colon is the text after the mark.
  return htmlBlockStart(line, true) === 0 && !/^\[\^[^\]]*\]:/.test(line);
}

const inTurn =
  (steps: readonly Undo[]): Undo =>
  () => {
    for (const step of steps) step();
  };

function breakAsText(node: Inline, value: string): Undo {
  Object.assign(node, { type: "text", value });
  return () => {
    node.type = "break";
    delete node.value;
  };
}

/**
 * Write a line end right after a hard break as a break too, which is as long. Written as
 * it stands, it would end the paragraph, and the break's backslash would be text.
 * Shift+Enter leaves none (`soft-wrap.ts`), but an edit by other means can. An empty line
 * in plain text stays: it comes back as two paragraphs, which is what it looks like.
 */
function breakEmptyLines(tree: Root): Undo {
  const undo: Undo[] = [];
  inParagraphs(tree, (children, _, parent) => {
    let afterBreak = false;
    const out = children.flatMap((node): Inline[] => {
      const [lines, rest] = afterBreak ? splitLines(node) : [0, node];
      afterBreak = node.type === "break" || (afterBreak && !rest);
      const breaks = Array.from({ length: lines }, (): Inline => ({ type: "break" }));
      return rest ? [...breaks, rest] : breaks;
    });
    if (out.every((node, i) => node === children[i])) return;
    parent.children = out;
    undo.push(() => {
      parent.children = children;
    });
  });
  return inTurn(undo);
}

/** How many line ends `node` starts with, in a mark too, and what is left without them. */
function splitLines(node: Inline): [number, Inline | undefined] {
  if (node.children?.length) {
    const [first, ...others] = node.children;
    const [lines, rest] = splitLines(first);
    if (lines === 0) return [0, node];
    const children = rest ? [rest, ...others] : others;
    if (children.length > 0) return [lines, { ...node, children }];
    // A link of nothing but line ends still holds its address.
    return node.type === "link" ? [0, node] : [lines, undefined];
  }
  const lines = node.type === "text" ? (/^\n*/.exec(node.value ?? "")?.[0].length ?? 0) : 0;
  if (lines === 0) return [0, node];
  const value = node.value?.slice(lines);
  return [lines, value ? { type: "text", value } : undefined];
}

/** May the line end or break right before the `html` node at `at` stay one? */
function keepsLine(siblings: Inline[], at: number, inMark: boolean, pmd: boolean): boolean {
  const { type, value = "" } = siblings[at - 1];
  // An empty line above would end the paragraph. A mark's own `**` stands on its line.
  const closesLine = value === "\n" ? at > 1 || inMark : /[^\n]\n$/.test(value);
  const ends = type === "break" || (type === "text" && closesLine);
  return ends && mayStartLine(siblings, at, pmd);
}

/**
 * A tag alone on a paragraph's first line would start a block, and take the paragraph
 * with it: no file is read so, only deleting what stood before the tag leaves it. Gives
 * the text whose line end has to go.
 */
function endOfLoneTag(siblings: Inline[]): Inline | undefined {
  if (siblings[0]?.type !== "html") return undefined;
  let line = "";
  for (const node of siblings) {
    if (node.value === undefined) return undefined;
    const [start, ...lines] = node.value.split("\n");
    line += start;
    if (lines.length === 0) continue;
    return node.type === "text" && htmlBlockStart(line, false) === 7 ? node : undefined;
  }
  return undefined;
}

/**
 * Write a hard break as a space where it cannot be one: at the end of a paragraph, and
 * before source that may not start a line. As long as the break, so that nothing after
 * it moves. The same for a line end there: the library would make it a space too, but a
 * bare one, and at the start of a line the source after that could still start a block.
 */
export function spaceLostBreaks(tree: Root, pmd: boolean): Undo {
  const undo: Undo[] = [breakEmptyLines(tree)];
  inParagraphs(tree, (siblings, inMark) => {
    const lone = inMark ? undefined : endOfLoneTag(siblings);
    if (lone) {
      const { value = "" } = lone;
      const end = value.indexOf("\n"); // the first line's only
      lone.value = `${value.slice(0, end)} ${value.slice(end + 1)}`;
      undo.push(() => {
        lone.value = value;
      });
    }
    siblings.forEach((node, i) => {
      const next = siblings[i + 1];
      const lost = next
        ? next.type === "html" && !keepsLine(siblings, i + 1, inMark, pmd)
        : !inMark;
      if (!lost) return;
      const { type, value = "" } = node;
      if (type === "break") {
        undo.push(breakAsText(node, " "));
      } else if (type === "text" && next) {
        node.value = value.replace(/\n$/, " ");
        undo.push(() => {
          node.value = value;
        });
      }
    });
  });
  return inTurn(undo.reverse());
}

/** The hard break that ends the first line of `nodes`, in a mark too, and the text before it. */
function firstBreak(nodes: readonly Inline[]): { text: string; end: Inline } | null {
  let text = "";
  for (const node of nodes.flatMap(leaves)) {
    if (node.type === "break") return { text, end: node };
    text += node.value ?? "";
    if (text.includes("\n")) return null;
  }
  return null;
}

const leaves = (node: Inline): Inline[] => node.children?.flatMap(leaves) ?? [node];

/**
 * Write a hard break at the end of a callout's first line as a plain line end, which is
 * as long: `[!note]\` is an ordinary quote to Obsidian, and a title would show the
 * backslash. After `spaceLostBreaks`, so that no empty line and no tag follows it.
 */
export function plainCalloutLine(tree: Root): Undo {
  const undo: Undo[] = [];
  visit(tree, (node) => {
    if (node.type === "paragraph") return SKIP; // no quote is in one
    const first = node.type === "blockquote" ? node.children[0] : undefined;
    if (first?.type !== "paragraph") return;
    const line = firstBreak(first.children as Inline[]);
    const marker = first.children[0];
    if (!line || marker.type !== "text") return;
    const callout = calloutOf(line.text);
    if (!callout || callout.bracket >= marker.value.length) return;
    undo.push(breakAsText(line.end, "\n"));
  });
  return inTurn(undo);
}

/** Keep the line end before source that may start a line. */
export function keepLineStarts(tree: Root, pmd: boolean): Undo {
  const kept: Inline[] = [];
  inParagraphs(tree, (siblings, inMark) => {
    for (let i = 1; i < siblings.length; i++) {
      const node = siblings[i];
      if (node.type !== "html" || !keepsLine(siblings, i, inMark, pmd)) continue;
      node.type = LINE_SOURCE;
      kept.push(node);
    }
  });
  return () => {
    for (const node of kept) node.type = "html";
  };
}
