/** One recorded direct edit, without the MCP tool around it. */

import type * as Y from "yjs";
import { recordTextEdit } from "../../src/server/mcp/direct-edit-recording.js";
import { extractText, replaceFlatRangeInElement } from "../../src/server/mcp/document-model.js";
import { withMcp } from "../../src/shared/origins.js";
import { toFlatOffset } from "../../src/shared/positions/types.js";
import { elementAtPath, resolveToTextblock } from "../../src/shared/positions/ydoc.js";

/** Replace `target`, which lies in one text block, as `tandem_edit` does. */
export function aiEdit(doc: Y.Doc, target: string, newText: string): void {
  const flat = extractText(doc).indexOf(target);
  if (flat === -1) throw new Error(`No "${target}" in the document`);
  const fragment = doc.getXmlFragment("default");
  const start = resolveToTextblock(fragment, toFlatOffset(flat));
  const block = start && elementAtPath(fragment, start.path);
  if (!start || !block) throw new Error("Not in a text block");
  const to = start.textOffset + target.length;
  const recorded = recordTextEdit(doc, start, block, to, newText);
  withMcp(doc, () => replaceFlatRangeInElement(block, start.textOffset, to, newText));
  recorded();
}
