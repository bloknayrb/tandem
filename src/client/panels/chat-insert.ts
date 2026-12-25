import type { Editor } from "@tiptap/core";
import { isPlaintextFormat } from "../../shared/plaintext-format";
import type { AuthorshipRange } from "../../shared/types";
import { AUTHORSHIP_ORIGIN_META } from "../editor/extensions/authorship";
import { stepBelowFrontmatter } from "../editor/extensions/frontmatter-guard";
import { ranChange } from "../editor/utils/applied-run";
import { markdownToSlice } from "../editor/utils/markdown-paste";
import { buildPlainTextSlice, pasteTarget } from "../editor/utils/plain-paste";

/**
 * Insert one chat body through the sanitized paste parser in one history
 * transaction, attributed to whoever wrote the message.
 *
 * `author` is threaded from the message rather than hardcoded to `"claude"`:
 * the Insert affordance in `ChatPanel.svelte` is rendered for every message,
 * the user's own included, so a hardcoded value would fix #1388's inversion by
 * introducing its mirror image.
 *
 * False when a plugin refused the change, so nothing was inserted.
 */
export function insertChatMarkdown(
  editor: Editor,
  markdown: string,
  author: AuthorshipRange["author"],
  format?: string,
): boolean {
  // At the edge of a note's front matter, where the caret is when a note opens,
  // the text goes to a paragraph below it.
  const transaction = stepBelowFrontmatter(editor.state) ?? editor.state.tr;
  const { $from } = transaction.selection;
  const target = { format, inside: pasteTarget($from), atStart: $from.parentOffset === 0 };
  // A code block holds lines of text and nothing else.
  if ($from.parent.type.spec.code) transaction.insertText(markdown.replace(/\r\n?/g, "\n"));
  else {
    const slice =
      // A plain-text file's text is never read as Markdown, as in a paste.
      (isPlaintextFormat(format) ? null : markdownToSlice(markdown, editor.schema, target)) ??
      // Plain text bypasses Tiptap's HTML-string content path.
      buildPlainTextSlice(markdown, editor.schema, $from.marks(), target);
    transaction.replaceSelection(slice);
  }
  transaction
    .setMeta("addToHistory", true)
    .setMeta(AUTHORSHIP_ORIGIN_META, author)
    .scrollIntoView();
  const inserted = ranChange(editor, () => {
    editor.view.dispatch(transaction);
    return true;
  });
  editor.view.focus();
  return inserted;
}
