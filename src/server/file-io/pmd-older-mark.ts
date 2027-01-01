/**
 * Where a document says that it may hold `.pmd` text read by older rules
 * (`pmd/older-forms.ts`), as its tree passes that on: a save and the pages read
 * nothing else of the document.
 */
import type { Root, RootContent } from "mdast";
import type * as Y from "yjs";
import { Y_MAP_DOCUMENT_META, Y_MAP_PMD_OLDER_FORMS } from "../../shared/constants.js";

/** A document's tree, with the model revision of its older text, if it says so. */
export interface YDocRoot extends Root {
  data?: Root["data"] & { pmdOlderForms?: number };
}

export function olderRevisionOf(doc: Y.Doc): number | undefined {
  const older = doc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_PMD_OLDER_FORMS);
  return typeof older === "number" ? older : undefined;
}

export function treeOf(doc: Y.Doc, children: RootContent[]): YDocRoot {
  const pmdOlderForms = olderRevisionOf(doc);
  return { type: "root", children, ...(pmdOlderForms && { data: { pmdOlderForms } }) };
}
