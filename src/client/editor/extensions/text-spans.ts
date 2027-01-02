import type { Node as PmNode } from "@tiptap/pm/model";

/**
 * What a reader of one textblock finds (a link, marked words), for the whole
 * document: in order, positions counted from the document's start. Kept for each
 * block and document, since they are asked for at every paint. Every number in an `S` is a
 * position.
 */
export function documentSpans<S extends object>(
  read: (block: PmNode) => readonly S[],
): (doc: PmNode) => readonly S[] {
  const blocks = kept(read);
  return kept((doc) => {
    const spans: S[] = [];
    doc.descendants((node, pos) => {
      if (!node.isTextblock) return true;
      if (!node.type.spec.code && !node.attrs.markdownHtml && !node.attrs.markdownRaw) {
        for (const s of blocks(node)) spans.push(moved(s, pos + 1));
      }
      return false;
    });
    return spans;
  });
}

const NONE: readonly never[] = [];

/** `read`, asked once for each node: a node never changes. */
export function kept<S>(read: (node: PmNode) => readonly S[]): (node: PmNode) => readonly S[] {
  const cache = new WeakMap<PmNode, readonly S[]>();
  return (node) => {
    const known = cache.get(node);
    if (known) return known;
    const found = read(node);
    const spans = found.length > 0 ? found : NONE;
    cache.set(node, spans);
    return spans;
  };
}

/** `span`, further on in the document. For every span at every edit, so without `Object.entries`. */
export function moved<S extends object>(span: S, by: number): S {
  const copy = { ...span } as Record<string, unknown>;
  for (const key in copy) {
    const value = copy[key];
    if (typeof value === "number") copy[key] = value + by;
  }
  return copy as S;
}
