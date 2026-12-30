import type { Node as PmNode } from "@tiptap/pm/model";

/** Position of the first `word` in the document. Throws when it is not there. */
export function posOfWord(doc: PmNode, word: string): number {
  let found = -1;
  doc.descendants((node, pos) => {
    const i = node.isText && found < 0 ? (node.text ?? "").indexOf(word) : -1;
    if (i >= 0) found = pos + i;
  });
  if (found < 0) throw new Error(`no "${word}" in ${JSON.stringify(doc.textContent)}`);
  return found;
}
