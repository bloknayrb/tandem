import type { PhrasingContent } from "mdast";

type MarkNode = Extract<PhrasingContent, { type: "strong" | "emphasis" | "delete" }>;

const isMark = (node: PhrasingContent): node is MarkNode =>
  node.type === "strong" || node.type === "emphasis" || node.type === "delete";

const isBlankText = (node: PhrasingContent) => node.type === "text" && node.value.trim() === "";

/** Whether `node` holds nothing but whitespace, however deeply marked. */
function isBlank(node: PhrasingContent): boolean {
  return isMark(node) ? node.children.every(isBlank) : isBlankText(node);
}

function mergeText(nodes: PhrasingContent[]): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  for (const node of nodes) {
    const prev = out.at(-1);
    if (node.type === "text" && prev?.type === "text") {
      out[out.length - 1] = { type: "text", value: prev.value + node.value };
    } else {
      out.push(node);
    }
  }
  return out;
}

/** `node` with the whitespace at its edges moved out beside it. */
function hoistFrom(node: MarkNode, keep: { start: boolean; end: boolean }): PhrasingContent[] {
  const children = [...node.children];
  let before = "";
  let after = "";

  const first = children[0];
  if (!keep.start && first?.type === "text") {
    before = /^[^\S\r\n]*/.exec(first.value)?.[0] ?? "";
    children[0] = { type: "text", value: first.value.slice(before.length) };
  }
  const last = children.at(-1);
  if (!keep.end && last?.type === "text") {
    const kept = last.value.replace(/[^\S\r\n]+$/, "");
    after = last.value.slice(kept.length);
    children[children.length - 1] = { type: "text", value: kept };
  }
  if (!before && !after) return [node];

  const rest = children.filter((child) => child.type !== "text" || child.value !== "");
  const out: PhrasingContent[] = [];
  if (before) out.push({ type: "text", value: before });
  if (rest.length > 0) out.push({ ...node, children: rest } as MarkNode);
  if (after) out.push({ type: "text", value: after });
  return out;
}

/**
 * Move whitespace at the edge of a bold, italic or struck run out of the run.
 *
 * Double-clicking a word on Windows selects the space after it too, so Ctrl+B
 * marks "target " and Markdown can only write that as
 * `**target&#x20;**&#x77;ord`. The text is the same either way; only the extent
 * of the mark changes, and only in the file, not in the open document.
 *
 * Two things stay where they are, because moving them would lose text:
 * - A newline. Outside the mark it is a soft wrap, or half of a blank line.
 * - Whitespace at the edge of a table cell (`inCell`): a reader trims the cell,
 *   and the entity is what protects it. Strikethrough is the exception: its
 *   `~~a ~~` is not read back as strikethrough at all, so the space is the
 *   smaller loss.
 */
export function hoistEdgeWhitespace(
  nodes: PhrasingContent[],
  inCell: boolean | { start: boolean; end: boolean } = false,
): PhrasingContent[] {
  const edge = typeof inCell === "boolean" ? { start: inCell, end: inCell } : inCell;
  // Everything up to the first (from the last) non-blank node touches the edge.
  const solid = nodes.flatMap((node, i) => (isBlank(node) ? [] : [i]));
  const firstSolid = solid[0] ?? nodes.length;
  const lastSolid = solid.at(-1) ?? -1;

  return mergeText(
    nodes.flatMap((node, i) => {
      if (node.type === "link") {
        return [{ ...node, children: hoistEdgeWhitespace(node.children) } as PhrasingContent];
      }
      if (!isMark(node)) return [node];
      const start = edge.start && i <= firstSolid;
      const end = edge.end && i >= lastSolid;
      // A run of only spaces at one edge would leave through its other side.
      const atEdge = isBlank(node) ? { start: start || end, end: start || end } : { start, end };
      const inner = { ...node, children: hoistEdgeWhitespace(node.children, atEdge) } as MarkNode;
      const keep = node.type === "delete" ? { start: false, end: false } : atEdge;
      return hoistFrom(inner, keep);
    }),
  );
}

/**
 * Merge adjacent phrasing nodes that share the same wrapper (strong/emphasis/
 * delete, or a link with identical url+title) into one node, recursing into
 * children. Each delta segment is wrapped independently by `buildPhrasingTree`, so a bold run
 * containing a code span produces a `strong > text` node adjacent to a
 * `strong > inlineCode` node. Left un-merged, remark-stringify pads the two
 * adjacent emphasis runs with `&#x20;` / doubled `**`, corrupting the file on
 * save. Y.js `toDelta()` already collapses runs with identical attributes, so
 * the only adjacent same-wrapper nodes here differ in some inner mark.
 */
export function coalescePhrasing(nodes: PhrasingContent[]): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  for (const node of nodes) {
    const prev = out[out.length - 1];
    if (prev && sameWrapper(prev, node)) {
      const merged = prev as Extract<PhrasingContent, { children: PhrasingContent[] }>;
      merged.children = coalescePhrasing([...merged.children, ...(node as typeof merged).children]);
    } else {
      out.push(node);
    }
  }
  return out;
}

function sameWrapper(a: PhrasingContent, b: PhrasingContent): boolean {
  if (a.type !== b.type) return false;
  switch (a.type) {
    case "strong":
    case "emphasis":
    case "delete":
      return true;
    case "link": {
      const al = a as Extract<PhrasingContent, { type: "link" }>;
      const bl = b as Extract<PhrasingContent, { type: "link" }>;
      return al.url === bl.url && al.title === bl.title;
    }
    default:
      return false;
  }
}

/**
 * One delta run: its leaf content plus the wrapping marks it carries.
 * `null` content is a hardBreak, which carries no marks.
 */
export interface Segment {
  text: string | null;
  marks: Map<string, any>;
}

/** Identity for run-matching. `link` differs by target, not just by presence. */
export function markKey(name: string, value: any): string {
  if (name !== "link") return name;
  const attrs = value || {};
  return `link\u0000${attrs.href ?? ""}\u0000${attrs.title ?? ""}`;
}

/**
 * Give a mark-less hard break the marks its neighbours agree on.
 *
 * `buildPhrasingTree` decides nesting by how many consecutive segments carry a
 * mark, so a segment with an empty mark set TERMINATES every enclosing run.
 * A hard break in the middle of a bold span is exactly that segment, and the
 * result was one `strong` per line instead of one spanning the break:
 *
 *   "a **b\<newline>c** d"  ->  "a **b**\<newline>**c** d"
 *
 * Idempotent, and therefore invisible to every suite that asserts only
 * `pass2 === pass1` — the same blindness that hid the defect this function's
 * caller was written to fix.
 *
 * The `normalizeHardBreaks` representation is a SIBLING `Y.XmlElement`, which
 * has no delta attributes of its own, so for that form the marks genuinely are
 * not stored anywhere and the neighbours are the only evidence. Intersection,
 * not union: a break between a bold run and a plain one belongs to neither, and
 * widening a mark across it would ADD formatting rather than preserve it.
 */
export function inheritBreakMarks(segments: Segment[]): Segment[] {
  // In a row of breaks the neighbours are what stands around the row.
  const bare = (seg: Segment): boolean => seg.text === null && seg.marks.size === 0;
  const after: (Segment | undefined)[] = [];
  let beside: Segment | undefined;
  for (let i = segments.length - 1; i >= 0; i--) {
    after[i] = beside;
    if (!bare(segments[i])) beside = segments[i];
  }
  let prev: Segment | undefined;
  return segments.map((seg, i) => {
    if (!bare(seg)) {
      prev = seg;
      return seg;
    }
    const next = after[i];
    if (!prev || !next) return seg;

    const nextKeys = new Set([...next.marks].map(([n, v]) => markKey(n, v)));
    const shared = new Map<string, any>();
    for (const [name, value] of prev.marks) {
      if (nextKeys.has(markKey(name, value))) shared.set(name, value);
    }
    return shared.size > 0 ? { text: null, marks: shared } : seg;
  });
}
