/**
 * Control characters that an edit put in a `.pmd`'s text: a paste from a
 * terminal or from Word holds some. Nobody sees one, and a file that holds any
 * is not valid (SPEC 4, `hidden-text`), so a save leaves them out. A text that
 * the file has as it is keeps its own: a file changes only where it is edited.
 */
import type { Nodes, Root, RootContent } from "mdast";
import { holdsControl, withoutControls } from "../../../shared/pmd/hidden.js";
import type { ParseBodyResult } from "./blocks.js";
import { canonicalize } from "./canon.js";

/** The texts of a node that a save writes. */
const TEXTS = ["value", "url", "title", "alt", "lang", "meta"] as const;
type Texts = Partial<Record<(typeof TEXTS)[number], unknown>>;

/** Each text in `nodes` with a control character in it. */
function withControls(nodes: readonly Nodes[], out = new Set<string>()): Set<string> {
  for (const n of nodes) {
    for (const k of TEXTS) {
      const text = (n as Texts)[k];
      if (typeof text === "string" && holdsControl(text)) out.add(text);
    }
    if ("children" in n) withControls(n.children, out);
  }
  return out;
}

function cleared<T extends Nodes>(node: T, kept: ReadonlySet<string>): T {
  const out = { ...node } as T & Texts;
  for (const k of TEXTS) {
    const text = out[k];
    if (typeof text === "string" && !kept.has(text))
      Object.assign(out, { [k]: withoutControls(text) });
  }
  if ("children" in out)
    Object.assign(out, { children: out.children.map((c) => cleared(c, kept)) });
  return out;
}

export function withoutTypedControls(edited: Root, disk: ParseBodyResult): Root {
  const held = withControls(edited.children);
  if (held.size === 0) return edited;
  const nodes = disk.blocks.map((b) => b.node) as RootContent[];
  // As the editor holds them, which is slow: only where a text is not in them as read.
  const read = withControls(nodes);
  const asRead = [...held].every((text) => read.has(text));
  return asRead ? edited : cleared(edited, withControls(canonicalize(nodes)));
}
