import { Fragment, type Slice } from "@tiptap/pm/model";
import { asMathShape, mathBlockSource } from "../../../shared/math/scan";
import { isMathBlock } from "../extensions/math-items";

function withDollars(content: Fragment): Fragment {
  const out = [];
  for (const node of content.content) {
    const shape = isMathBlock(node) ? asMathShape(node.attrs.mathFence) : undefined;
    const source = shape && mathBlockSource(node.textContent, shape);
    if (source) out.push(node.copy(Fragment.from(node.type.schema.text(source))));
    else
      out.push(node.isBlock && node.childCount > 0 ? node.copy(withDollars(node.content)) : node);
  }
  return Fragment.from(out);
}

/**
 * What a copy puts on the plain-text clipboard: a math block with the `$$`
 * that its text leaves out. A selection inside one block copies only what was
 * selected; one that runs on past the block gets its `$$` even where it starts
 * part way in, because the slice cannot tell that from the whole of it.
 */
export function copiedContent({ content, openStart }: Slice): Fragment {
  // A block in a list, quote or cell comes wrapped in it, one open level each.
  let inner = content;
  for (let open = openStart; open > 0 && inner.childCount === 1; open--) {
    const only = inner.child(0);
    if (only.type.name === "codeBlock") return content;
    inner = only.content;
  }
  return withDollars(content);
}
