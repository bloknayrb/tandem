/**
 * Refuses an AI write that would take a document past `MAX_DOCUMENT_STATE_BYTES`
 * (#2618). Past it the browser's whole-document frame is over the WebSocket cap,
 * so the document stops syncing, and it cannot be opened again. Checked before
 * anything is written: Yjs cannot take a transaction back. This measures the
 * server's copy; a browser's can be larger by its Undo history, which the 4 MB
 * between this limit and the frame cap is for, and which it warns about itself.
 *
 * Every tool in `document.ts` that puts content into a document asks here first;
 * `tests/server/content-room.test.ts` pins that.
 */

import type { Root } from "mdast";
import * as Y from "yjs";
import { MAX_FILE_SIZE } from "../../shared/constants.js";
import { withInternal } from "../../shared/origins.js";
import { sizeIfOver, stateSizeOf } from "../../shared/yjs-state-size.js";
import { appendMdast, buildListItemsFromTree } from "../file-io/mdast-ydoc.js";
import { MAX_DOCUMENT_STATE_BYTES } from "../yjs/provider.js";
import { stampClaudeAuthorshipWholeDoc } from "./authorship-stamp.js";
import { attachItems } from "./list-edit.js";
import { type McpToolResult, mcpError } from "./response.js";

/**
 * Most state one byte of Markdown can turn into, its authorship stamps
 * included. Measured worst: one-character paragraphs, about 107.
 */
const MAX_STATE_PER_MARKDOWN_BYTE = 256;
/** One authorship entry, and the runs an insertion splits. */
const PER_WRITE_OVERHEAD = 1024;

/** `tandem_edit`: literal text over `[from, to)`. One that does not lengthen the text always fits:
 *  the block an edit across two merges away is collected, so moving its text adds next to nothing. */
export function noRoomForText(
  doc: Y.Doc,
  newText: string,
  from: number,
  to: number,
): McpToolResult | null {
  if (newText.length <= to - from) return null;
  return refuse(doc, Buffer.byteLength(newText, "utf-8") + PER_WRITE_OVERHEAD);
}

/** `tandem_appendContent`: Markdown parsed into blocks, each stamped as Claude's. */
export function noRoomForBlocks(doc: Y.Doc, markdown: string, tree: Root): McpToolResult | null {
  return noRoomForMarkdown(doc, markdown, (scratch) => {
    appendMdast(scratch, tree);
    stampClaudeAuthorshipWholeDoc(scratch);
  });
}

/** `tandem_editList`: Markdown parsed into items of one list. */
export function noRoomForItems(doc: Y.Doc, markdown: string, tree: Root): McpToolResult | null {
  return noRoomForMarkdown(doc, markdown, (scratch) => {
    const list = new Y.XmlElement("bulletList");
    scratch.getXmlFragment("default").insert(0, [list]);
    const { items, deferred } = buildListItemsFromTree(scratch, tree);
    attachItems(list, 0, items, deferred);
  });
}

function noRoomForMarkdown(
  doc: Y.Doc,
  markdown: string,
  build: (scratch: Y.Doc) => void,
): McpToolResult | null {
  const most = Buffer.byteLength(markdown, "utf-8") * MAX_STATE_PER_MARKDOWN_BYTE;
  if (stateSizeOf(doc).upperBound() + most <= MAX_DOCUMENT_STATE_BYTES) return null;
  // Too close to judge by length: build it apart from the document, and weigh it.
  const scratch = new Y.Doc();
  try {
    withInternal(scratch, () => build(scratch));
    return refuse(doc, Y.encodeStateAsUpdate(scratch).byteLength + PER_WRITE_OVERHEAD);
  } finally {
    scratch.destroy();
  }
}

function refuse(doc: Y.Doc, added: number): McpToolResult | null {
  const size = sizeIfOver(doc, added, MAX_DOCUMENT_STATE_BYTES);
  if (size === null) return null;
  const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return mcpError(
    "FILE_TOO_LARGE",
    `Nothing was written: this would take the document to ${mb(size)}, over the ` +
      `${mb(MAX_DOCUMENT_STATE_BYTES)} Tandem can keep in sync. That size counts editing history ` +
      "as well as text. Tell the user to split the document into smaller files. If the file itself is " +
      `under ${mb(MAX_FILE_SIZE)}, saving it, closing its tab and opening it again also makes ` +
      "room, because that drops the history.",
  );
}
