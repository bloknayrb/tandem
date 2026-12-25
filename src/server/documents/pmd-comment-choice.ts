/** Shows the editor what is stored about a `.pmd`'s comments (`annotations/pmd-comment-store.ts`). */
import type * as Y from "yjs";
import { Y_MAP_DOCUMENT_META, Y_MAP_PMD_COMMENTS } from "../../shared/constants.js";
import { withInternal } from "../../shared/origins.js";
import type { PmdCommentsState } from "../../shared/pmd/comments-state.js";
import { commentChoice } from "../annotations/pmd-comment-store.js";

/**
 * Mirror the stored answer, and the question when `waiting` comments want one.
 * Without `waiting`, a question that is up stays as it is.
 */
export function mirrorCommentChoice(doc: Y.Doc, filePath: string, waiting?: number): void {
  const { answer = null, name } = commentChoice(filePath) ?? {};
  const meta = doc.getMap(Y_MAP_DOCUMENT_META);
  const now = meta.get(Y_MAP_PMD_COMMENTS) as PmdCommentsState | undefined;
  const next: PmdCommentsState = {
    answer,
    waiting: answer === null ? (waiting ?? now?.waiting ?? 0) : 0,
    ...(name === undefined ? {} : { name }),
  };
  if (now?.answer === next.answer && now.waiting === next.waiting && now.name === next.name) return;
  withInternal(doc, () => meta.set(Y_MAP_PMD_COMMENTS, next));
}
