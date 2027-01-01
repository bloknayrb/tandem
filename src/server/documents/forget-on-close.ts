/**
 * What is held in memory about an open document and goes when it is closed, and
 * only then. `clearFileSyncContext` also runs on `tandem_open force`, which must
 * keep the alias ledger for its re-merge, so none of this belongs there.
 */
import type * as Y from "yjs";
import { docHash } from "../annotations/doc-hash.js";
import { dropAliasLedger, forgetKeyMismatchReports } from "../annotations/key-identity.js";
import { forgetAnswers } from "./pmd-kept-answers.js";

export function forgetOnClose(doc: Y.Doc | undefined, filePath: string): void {
  if (doc) {
    // The key-identity alias ledger, with its deduplicated warnings below.
    dropAliasLedger(doc);
    // A `.pmd`'s answers: the same Y.Doc may serve the file's next opening.
    forgetAnswers(doc);
  }
  forgetKeyMismatchReports(docHash(filePath));
}
