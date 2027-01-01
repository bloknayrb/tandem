/**
 * Line ends next to what is kept as source (a tag, a footnote mark, a picture or a
 * link by reference, all `html` nodes), and hard breaks at a paragraph's end.
 *
 * The stringifier makes the line end before any `html` node a space, in case a tag
 * there would start a block. That joined lines that may well stand apart, and of a
 * hard break it took the line end and left the backslash, as text. A hard break at
 * the end of a paragraph left one too.
 *
 * Both functions change the tree for one `stringify` and give back what undoes it:
 * a reload applies the same tree twice.
 */
import type { Root } from "mdast";
import { visit } from "unist-util-visit";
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
  pmd: boolean,
  each: (siblings: Inline[], inMark: boolean) => void,
): void {
  visit(tree, "paragraph", (paragraph) => {
    const siblings = paragraph.children as Inline[];
    // On lines of their own, pictures alone would read back as blocks.
    const pictures = siblings.some(isPicture) && siblings.every((s) => isPicture(s) || isGap(s));
    if (!pmd && pictures) return;
    const stack: Inline[] = [paragraph];
    for (let node = stack.pop(); node; node = stack.pop()) {
      if (!node.children) continue;
      each(node.children, node !== paragraph);
      for (const child of node.children) stack.push(child);
    }
  });
}

const isBlank = (text = ""): boolean => !/\S/.test(text);
const isPicture = ({ type, value }: Inline): boolean =>
  type === "html" && value?.startsWith("![") === true;
const isGap = ({ type, value }: Inline): boolean =>
  type === "break" || (type === "text" && isBlank(value));

/**
 * May a line of a paragraph start with `node`? A run of source can hold anything once
 * someone has typed in it, so only what is known to stay in the paragraph may.
 */
function mayStartLine(node: Inline, next: Inline | undefined, pmd: boolean): boolean {
  const line = `${node.value}${next?.value ?? ""}`.split("\n", 1)[0];
  if (pmd) return /^(?::[a-z]|!\[)/i.test(line);
  if (!/^(?:<\/?[a-z]|!?\[)/i.test(line)) return false;
  // `[^1]:` starts a footnote there, also where the colon is the text after the mark.
  return htmlBlockStart(line, true) === 0 && !/^\[\^[^\]]*\]:/.test(line);
}

/**
 * Write a hard break as a space where it cannot be one: at the end of a paragraph, and
 * before source that may not start a line. As long as the break, so that nothing after
 * it moves. The same for a line end there: the library would make it a space too, but a
 * bare one, and on an empty line the source after it would still start a block.
 */
export function spaceLostBreaks(tree: Root, pmd: boolean): Undo {
  const undo: Undo[] = [];
  inParagraphs(tree, pmd, (siblings, inMark) => {
    siblings.forEach((node, i) => {
      const next = siblings[i + 1];
      const lost = next
        ? next.type === "html" && !mayStartLine(next, siblings[i + 2], pmd)
        : !inMark;
      if (!lost) return;
      const { type, value = "" } = node;
      if (type === "break") {
        Object.assign(node, { type: "text", value: " " });
        undo.push(() => {
          node.type = type;
          delete node.value;
        });
      } else if (
        type === "text" &&
        (next || (isBlank(value) && siblings[i - 1]?.type === "break"))
      ) {
        // At the end only after a break, whose backslash would be all that is left.
        node.value = next ? value.replace(/\n$/, " ") : value.replaceAll("\n", " ");
        undo.push(() => {
          node.value = value;
        });
      }
    });
  });
  return () => {
    for (const step of undo) step();
  };
}

/** Is there anything on the line that the line end at the end of `siblings[at]` closes? */
function closesText(siblings: Inline[], at: number, inMark: boolean): boolean {
  const lines = (siblings[at].value ?? "").slice(0, -1).split("\n");
  if (!isBlank(lines[lines.length - 1])) return true;
  if (lines.length > 1) return false;
  // What stands before it: a mark's own `**`, or any node but a break.
  return at === 0 ? inMark : siblings[at - 1].type !== "break";
}

/** Keep the line end before source that may start a line. An empty line would end the paragraph. */
export function keepLineStarts(tree: Root, pmd: boolean): Undo {
  const kept: Inline[] = [];
  inParagraphs(tree, pmd, (siblings, inMark) => {
    for (let i = 1; i < siblings.length; i++) {
      const node = siblings[i];
      const before = siblings[i - 1];
      if (node.type !== "html" || !mayStartLine(node, siblings[i + 1], pmd)) continue;
      const own =
        before.type === "break" ||
        (before.type === "text" &&
          before.value?.endsWith("\n") === true &&
          closesText(siblings, i - 1, inMark));
      if (!own) continue;
      node.type = LINE_SOURCE;
      kept.push(node);
    }
  });
  return () => {
    for (const node of kept) node.type = "html";
  };
}
