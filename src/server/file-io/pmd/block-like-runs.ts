/**
 * Raw runs that would not stay inside their paragraph as written (split out
 * of normalize.ts).
 */
import type { PhrasingContent } from "mdast";
import { htmlBlockStart } from "../../../shared/pmd/html.js";
import type { RefMap } from "../../../shared/pmd/refs.js";
import { parseBody } from "./blocks.js";
import type { NormalizeReport } from "./normalize.js";

/**
 * A raw run that starts a paragraph line (`<!-- note -->`, `<div>`) would be
 * read as an HTML block there, not as part of the paragraph, and the writer
 * cannot escape a raw run: such a run is kept as text, reported. At the
 * paragraph's start any HTML block opens; after a line end, only one that
 * may interrupt a paragraph (types 1 to 6). A later line of a run counts too
 * (`breaksInside`), and so does a run inside a mark or link, whose own
 * delimiters are written before its first run and after its last. After a
 * box (`afterBox`) any text is a paragraph, so the first run opens nothing.
 */
export function blockLikeRunsAsText(
  nodes: PhrasingContent[],
  report: NormalizeReport,
  afterBox = false,
): PhrasingContent[] {
  return runsAsText(nodes, report, new Set(), !afterBox);
}

/** `around` names the marks and links these nodes are in, `atStart` whether the first starts a line. */
function runsAsText(
  nodes: PhrasingContent[],
  report: NormalizeReport,
  around: ReadonlySet<string>,
  atStart: boolean,
): PhrasingContent[] {
  const inMark = around.size > 0;
  // Whether what comes next starts a line, and whether anything is written before it.
  let next = { lineStart: atStart, interrupts: inMark };
  return nodes.map((n, k) => {
    const { lineStart, interrupts } = next;
    next = after(n, next);
    if (n.type !== "html" && !("children" in n)) return n;
    if (n.type !== "html") {
      // Emphasis in emphasis is one mark in the editor, and so as written: the
      // inner one has no delimiter to keep its first run off the line's start.
      const starts = lineStart && around.has(n.type);
      const kids = n.children as PhrasingContent[];
      const children = runsAsText(kids, report, new Set([...around, n.type]), starts);
      return { ...n, children } as PhrasingContent;
    }
    const opens =
      lineStart && htmlBlockStart(lineFrom(nodes, k, n.value, inMark), interrupts) !== 0;
    if (!opens && !breaksInside(nodes, k, report.refs, inMark)) return n;
    report.droppedMarks = true;
    return { type: "text", value: n.value };
  });
}

/** The place after `n`: text that is empty or only spaces, as one typed after a break is, starts no line's content. */
function after(n: PhrasingContent, at: { lineStart: boolean; interrupts: boolean }) {
  if (n.type !== "text") return { lineStart: n.type === "break", interrupts: true };
  const line = n.value.slice(n.value.lastIndexOf("\n") + 1);
  if (line.trim() !== "") return { lineStart: false, interrupts: true };
  return line.length < n.value.length ? { lineStart: true, interrupts: true } : at;
}

/**
 * Would a later line of this run, written without the indentation that kept
 * it a paragraph line on disk (`a <!--` then `    <div> -->`), start a block?
 */
function breaksInside(nodes: PhrasingContent[], k: number, refs: RefMap, inMark: boolean): boolean {
  const { value } = nodes[k] as { value: string };
  const last = value.lastIndexOf("\n");
  if (last === -1) return false;
  const end = lineFrom(nodes, k, value.slice(last + 1), inMark);
  const { blocks: back } = parseBody(`x ${value.slice(0, last + 1)}${end}`, { refs });
  return back.length !== 1 || back[0].node.type !== "paragraph";
}

/**
 * The written line that `line`, the start or end of node `k`, begins (a tag
 * alone on its line is HTML type 7).
 */
function lineFrom(nodes: PhrasingContent[], k: number, line: string, inMark: boolean): string {
  let out = line;
  for (let j = k + 1; !out.includes("\n"); j++) {
    const n = nodes[j];
    // The delimiter that ends the mark around, or the paragraph's end.
    if (n === undefined) return inMark ? `${out}x` : out;
    // A hard break is written as a backslash ending this line.
    if (n.type === "break") return `${out}\\`;
    // A mark, link or code span writes something on the line: a placeholder.
    out += n.type === "text" || n.type === "html" ? n.value : "x";
  }
  return out.split("\n", 1)[0];
}
