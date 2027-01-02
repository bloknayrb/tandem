// Tiptap `editorProps` factory for the Tandem editor (A5). Extracted from
// Editor.svelte so it's a plain, testable module: tests can exercise the
// exact production paste/link handlers instead of a hand-copied
// re-implementation (see tests/client/link-paste.test.ts and
// tests/client/editor-smart-typography.test.ts).

import { TextSelection } from "@tiptap/pm/state";
import type { EditorProps, EditorView } from "@tiptap/pm/view";
import { formatHasMath } from "../../shared/math/scan";
import { isPlaintextFormat } from "../../shared/plaintext-format";
import { lastPressWasTouch } from "../input-mode";
import { isRaw } from "./extensions/markdown-html";
import { isMarkdown } from "./extensions/wikilink-items";
import { catchUp } from "./read-selection-now";
import { copiedText } from "./utils/copy-text";
import { markdownToSlice } from "./utils/markdown-paste";
import { splitPastedHardBreaks } from "./utils/paste-breaks";
import { cleanPastedHtml, clipboardParser } from "./utils/paste-html";
import { normalizePastedHtmlWhitespace } from "./utils/paste-whitespace";
import { buildPlainTextSlice, keepsLineEnds, pasteAsText, pasteTarget } from "./utils/plain-paste";
import { clipboardSerializer, keepCopy, noteCopyId, readTandemCopy } from "./utils/tandem-copy";
import { isSafeExternalHref } from "./utils/url-safety";

/**
 * The Tiptap paste rules that stay on (`enablePasteRules`): an address becomes a
 * link. The others read `*x*` as Markdown in ANY pasted text, so `2*3*4` copied
 * from a page or pasted as plain text became `234`. Text that is Markdown is read
 * by `markdownToSlice` instead.
 */
export const PASTE_RULES = ["link"];

/** Text pasted into a plain-text file goes in as it is, line for line. */
function pasteLiteral(view: EditorView, text: string): boolean {
  const { state } = view;
  const { $from } = state.selection;
  if ($from.parent.type.spec.code) return false;
  const slice = buildPlainTextSlice(text, state.schema, $from.marks(), { format: "txt" });
  view.dispatch(
    state.tr
      .replaceSelection(slice)
      .scrollIntoView()
      .setMeta("paste", true)
      .setMeta("uiEvent", "paste"),
  );
  return true;
}

/**
 * VS Code says what language it copied from, and Tiptap makes a code block of
 * anything it says. Prose is not code, though, and neither is one name pasted
 * into a sentence: both go in as the text they are.
 */
function pasteFromVsCode(view: EditorView, data: DataTransfer): boolean {
  const vscode = data.getData("vscode-editor-data");
  const text = data.getData("text/plain");
  const { parent } = view.state.selection.$from;
  if (!vscode || !text || parent.type.spec.code) return false;
  let mode: unknown;
  try {
    mode = JSON.parse(vscode)?.mode;
  } catch {
    // Unreadable, and Tiptap's own handler would throw on it: the text is still good.
  }
  if (typeof mode === "string" && mode !== "markdown" && mode !== "plaintext") {
    if (/[\r\n]/.test(text.trim()) || parent.content.size === 0) return false;
    pasteAsText(view, text.trim() || text);
    return true;
  }
  // Again as an ordinary paste of text, so whatever handles one still does.
  const plain = new DataTransfer();
  plain.setData("text/plain", text);
  view.dom.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: plain, bubbles: true, cancelable: true }),
  );
  return true;
}

/** Links the selected text to `text`, when that is an address, instead of replacing it; else false. */
function linkSelection(view: EditorView, text: string, format: string | undefined): boolean {
  if (!text || /\s/.test(text)) return false;
  if (!isSafeExternalHref(text)) return false;

  const { selection } = view.state;
  if (selection.empty || !(selection instanceof TextSelection)) return false;
  // A raw block saves as its text, so a link there would be lost, and the
  // URL with it: it goes in as text. Returning false would only hand the
  // paste to Link's own handler, which adds the same link. A .pmd has its
  // own paste handler (pmd-marks.ts).
  if (isRaw(selection.$from.parent)) {
    if (format === "pmd") return false;
    if (selection.$from.sameParent(selection.$to)) {
      // Without the `uiEvent: "paste"` mark, which Link's paste rule acts on.
      view.dispatch(view.state.tr.insertText(text).scrollIntoView());
      return true;
    }
  }

  const linkType = view.state.schema.marks.link;
  if (!linkType) return false;

  // Build the transaction first and only claim the event if it actually
  // did something. `addMark` only produces steps for text nodes whose
  // parent `allowsMarkType(link)` — e.g. a selection inside a code block
  // yields zero steps, since the codeBlock schema forbids the link mark
  // entirely. We check `tr.steps.length` rather than pre-checking
  // `selection.$from.parent` because that also correctly handles mixed
  // multi-block selections: if ANY part of the range can carry the link
  // mark, `addMark` still applies it there (partial application is
  // normal ProseMirror behavior), and we should still dispatch and claim
  // the event in that case.
  //
  // When we return false, control passes on: Link's own `pasteHandler`
  // plugin runs next and (verified empirically) ALSO falls through
  // inside a code block — its `setMark` call hits the same
  // `canSetMark` === false wall — so it doesn't intercept either. Only
  // then does `clipboardTextParser` get a shot at the pasted slice,
  // which inserts the URL as plain text into the code block. That's the
  // same fallthrough chain the `javascript:`-scheme rejection above
  // already relies on.
  //
  // Corollary: re-pasting a URL that's already the link's href over the
  // same range also produces zero steps (the mark is already applied,
  // so `addMark` is a no-op) — we return false, and Link's plugin claims
  // the event and no-ops too.
  const tr = view.state.tr.addMark(selection.from, selection.to, linkType.create({ href: text }));
  if (tr.steps.length === 0) return false;
  view.dispatch(tr);
  return true;
}

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock"]);

/** Does this editor draw a paragraph's soft line ends as spaces? */
function drawsLinesJoined(view: EditorView, format: string | undefined): boolean {
  return format === "pmd" || (format === "md" && !view.dom.closest(".show-soft-breaks"));
}

// Full `editorProps` factory (A5). Tiptap's `editor.setOptions({ editorProps
// })` replaces `editorProps` wholesale — it is NOT a shallow merge — so
// toggling spellcheck without recreating the editor requires re-supplying
// every existing prop (attributes, clipboardTextParser, clipboardTextSerializer,
// handlePaste) plus the new `spellcheck` attribute, not just the changed piece.
// `getFormat` is a GETTER, not a value, and that is the whole point. Save-As
// promotes a document in place — same docId, same Y.Doc, same provider — so this
// props object outlives a `.md` scratchpad becoming a `.txt` file on disk. A
// format read once at call time would keep letting `<br>` through for the rest
// of that editor's life, which is the guard failing in the exact case it exists
// for. Defaults to `undefined`, which `isPlaintextFormat` reads as "not
// plaintext", leaving the transform inert for every existing caller.
export function makeEditorProps(
  spellcheckOnValue: boolean,
  getFormat: () => string | undefined = () => undefined,
): EditorProps {
  return {
    attributes: {
      class: "tandem-editor",
      // `min-height` lives in editor.css (`.tandem-editor` = 500px,
      // `.tandem-paged .tandem-editor` = 1056px). Inline `min-height` here
      // would beat the paged-layout selector via specificity and silently
      // lose the 11in sheet height for .pmd.
      style: "outline: none; font-size: var(--tandem-editor-font-size, 16px); line-height: 1.6;",
      // Emitted explicitly in both directions (not omitted when on) so the
      // attribute is symmetric and testable.
      spellcheck: String(spellcheckOnValue),
    },
    handleDOMEvents: {
      // The browser reports a moved caret up to a frame after the key or click that moved
      // it, and every key command acts on the caret ProseMirror knows. Home then Backspace
      // with no pause acted where the caret had been, and took a heading's fold arrow into
      // its text. This runs before ProseMirror's own key handling. 229 is an input method's.
      keydown: (view, e) => {
        if (e.keyCode !== 229 && !MODIFIER_KEYS.has(e.key)) catchUp(view);
        return view.isDestroyed; // What it read in can close the editor.
      },
      // By finger, Chromium starts a drag only from a long press on selected text, and
      // then the right-click menu never comes. A press can't do both: the menu wins. The
      // same goes for a picture.
      dragstart: (_view, e) => {
        if (!lastPressWasTouch()) return false;
        e.preventDefault();
        return true;
      },
    },
    // Collapse whitespace in pasted HTML the way the browser would have. The
    // paragraph node declares `whitespace: "pre"` (#1448), and that setting
    // overrides the paste-level `preserveWhitespace: false` once parsing enters
    // a `<p>` — so without this, pretty-printed markup imports its own source
    // indentation as content. See utils/paste-whitespace.ts for the mechanism.
    //
    // Before that, one of two rewrites, by what the document can store. Both have
    // to run first: the whitespace pass trims each BLOCK's edges, and collapsing
    // `<p>\n  a<br>\n  b\n</p>` before it is split leaves a second half of `" b"`,
    // a leading space the user never pasted.
    //
    //  - `.md` and `.pmd`: what Word, Google Docs, mail programs and web pages
    //    write is turned into what it stands for (`paste-html.ts`).
    //  - A plaintext document cannot store a `<br>` (#1460), so it splits the
    //    block. When the clipboard has text of its own that result is not used:
    //    `handlePaste` below puts the text in.
    transformPastedHTML: (html) => {
      const format = getFormat();
      noteCopyId(html);
      const read = isPlaintextFormat(format)
        ? splitPastedHardBreaks(html)
        : keepsLineEnds(format)
          ? cleanPastedHtml(html, { math: formatHasMath(format) })
          : html;
      return normalizePastedHtmlWhitespace(read);
    },
    // Paste raw markdown as formatted rich text (#788). We return a parsed
    // ProseMirror Slice so y-prosemirror's sync plugin captures it via the
    // normal paste transaction — we never touch the Y.Doc directly. When the
    // user requests plain-text paste (Ctrl+Shift+V → `plain === true`), or the
    // text isn't markdown-ish, we fall through to plain-text parsing.
    //
    // A plaintext document's text is never read as Markdown: `# x` and `2*3*4`
    // are what the file says, and it cannot store a hard break (#1460).
    clipboardTextParser: (text, $context, plain, view) => {
      const target = {
        format: getFormat(),
        inside: pasteTarget($context),
        atStart: $context.parentOffset === 0,
      };
      const { schema } = view.state;
      return (
        (!plain && !isPlaintextFormat(target.format) && markdownToSlice(text, schema, target)) ||
        // Carries the context's active marks. Shared with every other plain
        // paste, the context menu's included (#923), so they never diverge.
        buildPlainTextSlice(text, schema, $context.marks(), target)
      );
    },
    // Last, on what either parser made: a copy made in Tandem comes back whole,
    // and every image is checked. `tandem-copy.ts` has both.
    transformPasted: (slice, view, plain) => readTandemCopy(slice, view.state, plain, getFormat()),
    transformCopied: (slice, view) => {
      keepCopy(slice, view.state, getFormat());
      return slice;
    },
    clipboardParser,
    clipboardSerializer,
    // Copy out with single newlines between blocks (#1365). ProseMirror's
    // default serializer is `textBetween(…, "\n\n")`, which puts a blank line
    // between EVERY block — including consecutive list items — so a bulleted
    // list pasted anywhere plain arrives double-spaced, and prose arrives with
    // a blank line after every paragraph.
    //
    // Only the `text/plain` flavor is affected. ProseMirror writes `text/html`
    // on every copy too, and rich targets (Word, Google Docs, Outlook) read
    // that instead — so real paragraph structure survives there regardless of
    // what we do here. A single `\n` is what those apps themselves put on
    // `text/plain`. The tradeoff is deliberate: pasting into a markdown file,
    // which needs a blank line to separate paragraphs, now merges them.
    clipboardTextSerializer: (slice, view) =>
      copiedText(slice, {
        joinLines: drawsLinesJoined(view, getFormat()),
        drawsCallouts: isMarkdown(getFormat()),
        plaintext: isPlaintextFormat(getFormat()),
        from: view.state.selection.$from,
      }),
    // ProseMirror has already parsed the clipboard when it calls this: everything
    // above ran first. Returning true drops what they made, and keeps Link's own
    // `pasteHandler` plugin, which runs after, from seeing the paste. Ctrl+Shift+V
    // comes here too: none of these three has formatting to strip.
    handlePaste: (view, event) => {
      const pasted = event.clipboardData?.getData("text/plain");
      if (pasted && isPlaintextFormat(getFormat())) return pasteLiteral(view, pasted);
      if (event.clipboardData && pasteFromVsCode(view, event.clipboardData)) return true;
      return linkSelection(view, pasted?.trim() ?? "", getFormat());
    },
  };
}
