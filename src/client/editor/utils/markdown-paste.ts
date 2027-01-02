// Convert pasted raw markdown text into formatted rich-text ProseMirror nodes.
//
// Tandem's editor uses Tiptap's StarterKit schema (node/mark names like
// `paragraph`, `heading`, `bulletList`, `bold`). The CommonMark schema shipped
// with `prosemirror-markdown` uses different names (`bullet_list`, `strong`,
// `em`, ...), so we cannot reuse `defaultMarkdownParser` directly. Instead we
// build a `MarkdownParser` over the editor's *live* schema with a token map
// keyed to Tiptap's node/mark names.
//
// Why this lives in a util (not the Editor component): it is pure, schema-in /
// node-out, and unit-testable without a DOM. The Editor wires it into
// `editorProps.clipboardTextParser` and dispatches a normal ProseMirror
// transaction so y-prosemirror's sync plugin captures the change — we never
// write to the Y.Doc directly (CLAUDE.md gotcha).

import type { Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import { Slice } from "@tiptap/pm/model";
import MarkdownIt, { type StateBlock, type StateInline } from "markdown-it";
import type { ParseSpec } from "prosemirror-markdown";
import { MarkdownParser } from "prosemirror-markdown";
import {
  escapesToKeep,
  formatHasMath,
  hasMathBlock,
  indexMathBlocks,
  mathAt,
  readFormula,
  readMathShape,
} from "../../../shared/math/scan";
import {
  attrString,
  countLabels,
  inlineTag,
  keepLineEnds,
  type MdCoreState,
  type MdToken,
  readListSpacing,
  readTableAttrs,
  readTaskItems,
  unusedDefinition,
} from "./markdown-paste-rules";
import { splitSliceHardBreaks } from "./paste-breaks";
import { textForLoneTags } from "./paste-source";
import { keepsLineEnds, type PlainPasteTarget } from "./plain-paste";
import { sanitizeHrefForPaste, sanitizeImageSrcForPaste } from "./url-safety";

// Link-href sanitization uses the shared ALLOWLIST in ./url-safety.ts
// (http://, https://, mailto:, ftp://, //, plus fragments and relative
// paths). The Editor's click-time anchor intercept uses the same allowlist
// via isSafeExternalHref — one source of truth means a new XSS-relevant
// scheme rejected by the click-time check is automatically rejected at
// paste time too (no drift between the two defense layers). Image sources
// go through the sibling allowlist `sanitizeImageSrcForPaste` (same file) —
// see `normalizeImagesForPaste` below.

/**
 * `ordered_list`'s `start` as a number. markdown-it stores it as a number
 * today, but the declared type admits a string, so both are read explicitly;
 * anything absent, non-numeric or zero falls back to 1, as before.
 */
function orderedListStart(value: string | number | null): number {
  const n =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return n || 1;
}

/**
 * Core-ruler plugin: wraps each table cell's flat `inline` token in a
 * `paragraph_open`/`paragraph_close` pair.
 *
 * Tiptap's `tableHeader`/`tableCell` nodes are `block+` (they must contain
 * block nodes, e.g. `paragraph`), but markdown-it's table rule emits inline
 * content directly inside `th`/`td` — `th_open, inline, th_close` with no
 * wrapping block. Handed straight to `MarkdownParser`, `createAndFill` can't
 * place inline content into a `block+` node and returns null, silently
 * dropping the cell. GFM pipe-table cells are always single-line (no nested
 * block content is possible in the syntax), so `th_open`/`td_open` is always
 * immediately followed by exactly one `inline` token — a fixed pattern safe
 * to pattern-match without a general tree walk.
 *
 * Registered on the `core` ruler (not `block`) so it runs once over the
 * final flat token stream, after the default `inline` core rule has already
 * decided token boundaries — flat-array splicing is simplest to do as a
 * dedicated pass rather than threading paragraph-wrapping into the table
 * block rule itself (which we don't own).
 */
function wrapCellParagraphs(state: MdCoreState): void {
  const tokens = state.tokens;
  const out: MdToken[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    out.push(tok);
    if ((tok.type === "th_open" || tok.type === "td_open") && tokens[i + 1]?.type === "inline") {
      const open = new state.Token("paragraph_open", "p", 1);
      const close = new state.Token("paragraph_close", "p", -1);
      out.push(open, tokens[i + 1], close);
      i += 1; // the inline token was consumed directly above; don't re-push it
    }
  }
  state.tokens = out;
}

/**
 * What a paste into this file may keep. Off by default, which is what a file
 * whose format is not known gets.
 */
interface MarkdownPasteRules {
  /** LaTeX formulas. */
  math: boolean;
  /**
   * A line end inside a paragraph: a space, the soft line end the source has, or
   * a line of its own, unless the paragraph was wrapped by hand.
   */
  lineEnds: "space" | "soft" | "break";
  /** An image within a line, as its source. */
  inlineImages: boolean;
  /** `<br>`, `<kbd>`, `<sub>` and `<sup>`, as their source. */
  inlineTags: boolean;
}

/** True when an inline `image` token's `src` passes the paste-time allowlist. */
function isSafeImageToken(tok: MdToken): boolean {
  return sanitizeImageSrcForPaste(attrString(tok, "src")) != null;
}

/**
 * Build a plain-text fallback token carrying an image's alt text, for images
 * we can't render as-is (unsafe src, or mixed with other inline content — see
 * `normalizeImagesForPaste`). `tok.content` is the image's raw label source
 * (markdown-it stores it pre-inline-parse on the `image` token itself), which
 * is exactly the `alt` text for the common case of a plain-text label.
 */
function imageFallbackToken(state: MdCoreState, tok: MdToken, source: boolean): MdToken {
  const written = source && isSafeImageToken(tok) ? imageSource(tok) : null;
  if (written) {
    const raw = new state.Token("raw_inline", "", 0);
    raw.content = written;
    return raw;
  }
  const fallback = new state.Token("text", "", 0);
  fallback.content = tok.content || attrString(tok, "alt") || "";
  return fallback;
}

/**
 * An image within a line, written as the Markdown it was: the editor has no node
 * for one, and holds a file's own as source too. It is saved unescaped, so it is
 * `null` for any text that could end the image early, start a tag or (as a decoded
 * `&#13;`) a block of its own, or end a table cell. The address and the title are
 * decoded ones, so an `&` that would start an entity is written out, or the file
 * would decode them again into an address nobody checked.
 */
function imageSource(tok: MdToken): string | null {
  const src = attrString(tok, "src");
  const title = attrString(tok, "title");
  const alt = tok.content;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: those are what it refuses.
  if (!src || /[\u0000-\u001f\u007f<>|`]/.test(alt + src + (title ?? ""))) return null;
  // Behind a `<`, `![CDATA[` would open an HTML block that runs to the end of the file.
  if (/^CDATA\[/i.test(alt)) return null;
  const written = (text: string): string => text.replace(/&(?=#?\w+;)/g, "&amp;");
  const words = title ? ` "${written(title).replace(/["\\]/g, "\\$&")}"` : "";
  const address = written(src);
  return `![${alt}](${/[()\s]/.test(address) ? `<${address}>` : address}${words})`;
}

/**
 * Core-ruler plugin: makes pasted markdown images renderable against a
 * schema where the `image` node is BLOCK-level (`editor-extensions.ts`,
 * `Image.configure({ allowBase64: true })` — default `inline: false`) while
 * markdown-it emits `image` as an INLINE token nested inside `inline`
 * tokens' `children` arrays.
 *
 * A paragraph whose ENTIRE inline content is a single SAFE image (passes
 * {@link isSafeImageToken}) is promoted — mirroring the server's
 * `splitParagraphImages`, `src/server/file-io/mdast-ydoc.ts` — from
 * `paragraph_open, inline({children:[image]}), paragraph_close` to a bare
 * block-level `image` token, UNLESS that paragraph sits inside a table cell
 * (`cellDepth > 0`, tracked below). A hoisted `tableCell > image` is a shape
 * the server's save path silently drops: `cellToPhrasingContent`
 * (`src/server/file-io/mdast-ydoc.ts`) discards any non-`paragraph` cell
 * child whose plain text is empty, so `plainTextFromElement` sees nothing
 * and the whole cell chunk is dropped — the image would paste correctly and
 * then vanish from the file on the very next save. Inside a cell we instead
 * fall through to the same downgrade-to-alt-text path used for a
 * mixed-content paragraph: it survives save, which the hoisted shape does
 * not. Every other image — unsafe src, or sitting alongside other inline
 * content in its paragraph — is downgraded in place to its alt-text
 * fallback: our `image` node can't be a paragraph's inline child, so
 * leaving it in place would make `createAndFill` return null and silently
 * drop the WHOLE paragraph — a regression versus "drop the image, keep the
 * text" (see the #885 follow-up test in markdown-paste.test.ts). Per-child
 * safety only matters for the solo-hoist decision: a mixed paragraph
 * downgrades its images regardless of safety either way.
 *
 * F5, no longer a limitation (#1664): a solo image hoisted inside a `listItem`
 * used to yield `listItem(paragraph(empty), image)`, because the client
 * `listItem` required a `paragraph` head and `createAndFill` supplied one. The
 * note here reasoned that the server's importer independently produces a
 * bare `listItem > image` and the two "converge after a save/reload anyway".
 * They did not converge: that bare shape was the one the schema REJECTED, and a
 * rejection is answered by deleting the node out of the shared Y.Doc. `listItem`
 * is now `block+`, so no filler is inserted and paste produces the same bare
 * `listItem > image` the importer does — the convergence is real, and this path
 * needs no special case.
 */
function normalizeImagesForPaste(state: MdCoreState, source: boolean): void {
  const tokens = state.tokens;
  const out: MdToken[] = [];
  // Tracks whether the token currently being visited is nested inside a
  // table cell (`th`/`td`). Incremented/decremented on the cell open/close
  // tokens themselves, before the paragraph_open hoist check below, so by
  // the time we reach a cell's paragraph_open the depth already reflects
  // "inside a cell." GFM cells never nest (no cell-within-cell), so a plain
  // counter — rather than a stack — is sufficient.
  let cellDepth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type === "th_open" || tok.type === "td_open") {
      cellDepth++;
    } else if (tok.type === "th_close" || tok.type === "td_close") {
      cellDepth--;
    }
    if (tok.type === "paragraph_open" && cellDepth === 0) {
      const inlineTok = tokens[i + 1];
      const closeTok = tokens[i + 2];
      if (inlineTok?.type === "inline" && closeTok?.type === "paragraph_close") {
        const children = inlineTok.children ?? [];
        if (
          children.length === 1 &&
          children[0].type === "image" &&
          isSafeImageToken(children[0])
        ) {
          out.push(children[0]);
          i += 2; // consumed inline + paragraph_close along with paragraph_open
          continue;
        }
      }
    }
    if (tok.type === "inline" && tok.children) {
      for (let j = 0; j < tok.children.length; j++) {
        if (tok.children[j].type === "image") {
          tok.children[j] = imageFallbackToken(state, tok.children[j], source);
        }
      }
    }
    out.push(tok);
  }
  state.tokens = out;
}

/**
 * Inline rule: a formula is kept as the text it is, so no other rule reads the
 * LaTeX inside it (`\\,` lost its backslash, `_y_` became italics). The same
 * scanner as the file parser and the save (`shared/math/scan.ts`).
 */
function mathInline(state: StateInline, silent: boolean): boolean {
  const span = state.src[state.pos] === "$" ? mathAt(state.src, state.pos) : null;
  if (!span || span.to > state.posMax) return false;
  if (!silent) {
    // Its line ends stay (as a space, one after a `%` would comment out the rest), and it is
    // not `text` until `text_join`, so linkify makes no link of the address in a `\href`.
    const token = state.push("text_special", "", 0);
    token.content = readFormula(state.src.slice(span.from, span.to));
    token.markup = token.content;
    token.info = "math";
  }
  state.pos = span.to;
  return true;
}

/**
 * Core rule, before markdown-it joins the pieces of a text: a dollar the source
 * escaped stays escaped where the text would otherwise hold a formula, as the
 * file loader has it (`keepEscapes` in `md-math.ts`).
 */
function keepEscapedDollars(state: MdCoreState): void {
  for (const { children } of state.tokens) {
    if (!children?.some((t) => t.type === "text_special" && t.content === "$")) continue;
    let text = "";
    let escapes = new Map<number, MdToken>();
    const settle = (): void => {
      for (const at of escapesToKeep(text, new Set(escapes.keys()))) {
        const token = escapes.get(at);
        if (token) Object.assign(token, { type: "raw_dollar", content: "\\$" });
      }
      text = "";
      escapes = new Map();
    };
    for (const token of children) {
      if (token.type === "text_special" && token.content === "$") escapes.set(text.length, token);
      if (token.type === "softbreak") text += "\n";
      else if (token.type === "text" || token.type === "text_special") text += token.content;
      else settle();
    }
    settle();
  }
}

/** Block rule: a `$$` block becomes the code block the file loader makes of it. */
function mathBlock(state: StateBlock, start: number, end: number, silent: boolean): boolean {
  const from = state.bMarks[start] + state.tShift[start];
  if (!state.src.startsWith("$$", from) || state.sCount[start] - state.blkIndent >= 4) return false;
  // The block's own lines: up to the next `$$`, or where its quote or list item ends.
  let last = start;
  for (let at = from + 2; last < end; at = state.bMarks[last]) {
    if (!state.isEmpty(last) && state.sCount[last] < state.blkIndent) break;
    if (/(?<!\\)(?:\\\\)*\$\$/.test(state.src.slice(at, state.eMarks[last++]))) break;
  }
  const text = state.getLines(start, last, state.blkIndent, false).trimStart();
  const close = indexMathBlocks(text).closerOf(0);
  if (close === null) return false;
  if (silent) return true;
  const { text: content, shape } = readMathShape(text.slice(2, close));
  const token = state.push("math_block", "code", 0);
  token.content = content;
  token.meta = { shape };
  state.line = start + text.slice(0, close).split("\n").length;
  // Its lines, as every block token has them: list spacing reads them.
  token.map = [start, state.line];
  return true;
}

/**
 * markdown-it token -> Tiptap schema entity map.
 *
 * Scope (per issue #788, extended by the #885 follow-up): paragraphs,
 * headings, bold/italic/code/strike, links, bullet/ordered lists,
 * blockquotes, fenced code blocks, GFM tables, and images. Tables and images
 * need the core-ruler plugins registered in `createMarkdownParser` (see
 * `wrapCellParagraphs` / `normalizeImagesForPaste` above) to reshape the raw
 * markdown-it token stream into something `MarkdownParser` can place against
 * Tandem's schema — without them, both would either throw
 * `Token type '...' not supported by parser` or silently drop content via
 * `createAndFill` returning null. Any other unmapped block-level token is
 * still silently dropped via `ignore: true` — without an explicit `ignore`,
 * the parser throws and the caller falls back to plain text, losing ALL the
 * user's surrounding formatting just because the pasted snippet happens to
 * mention the unmapped construct.
 */
/**
 * Split a fence info string into the two attributes the codeBlock schema
 * carries: the language (first token) and mdast's `meta` (the rest).
 *
 * markdown-it hands the whole info string over as one blob. Keeping it that
 * way put a value with spaces in it into `language`, which Tiptap renders as
 * the code element's class and reads back off `classList` — so the meta was
 * lost the moment the block went through the DOM, and the paste path disagreed
 * with what the file loader stores (#1799). `meta` reaches the Y.Doc because
 * `CodeBlockFenceMeta` declares it.
 */
function splitFenceInfo(info: string | undefined): {
  language: string | null;
  meta: string | null;
} {
  const trimmed = info?.trim() ?? "";
  const sep = trimmed.search(/\s/);
  return sep === -1
    ? { language: trimmed || null, meta: null }
    : { language: trimmed.slice(0, sep), meta: trimmed.slice(sep).trim() || null };
}

function buildTokenSpec(schema: Schema): { [name: string]: ParseSpec } {
  const tokens: { [name: string]: ParseSpec } = {
    blockquote: { block: "blockquote" },
    paragraph: { block: "paragraph" },
    list_item: {
      block: "listItem",
      getAttrs: (tok) => ({
        checked: tok.meta?.checked ?? null,
        spread: tok.meta?.spread ?? null,
      }),
    },
    bullet_list: { block: "bulletList", getAttrs: (tok) => ({ spread: tok.meta?.spread ?? null }) },
    ordered_list: {
      block: "orderedList",
      getAttrs: (tok) => ({
        start: orderedListStart(tok.attrGet("start")),
        spread: tok.meta?.spread ?? null,
      }),
    },
    heading: {
      block: "heading",
      getAttrs: (tok) => ({ level: +tok.tag.slice(1) }),
    },
    code_block: {
      block: "codeBlock",
      noCloseToken: true,
      getAttrs: (tok) => splitFenceInfo(tok.info),
    },
    fence: {
      block: "codeBlock",
      noCloseToken: true,
      getAttrs: (tok) => splitFenceInfo(tok.info),
    },
    math_block: {
      block: "codeBlock",
      noCloseToken: true,
      getAttrs: (tok) => ({ language: "math", mathFence: tok.meta?.shape ?? null }),
    },
    hr: { node: "horizontalRule" },
    hardbreak: { node: "hardBreak" },
    // `softbreak` is left to prosemirror-markdown's own handler, which writes a
    // space, wherever `keepLineEnds` has not made something else of it.
    // `html: false` causes markdown-it to emit raw HTML as text tokens — but
    // some plugins still surface html_block/html_inline tokens for things
    // like comments. Ignore them defensively so the parser doesn't throw.
    html_block: { ignore: true, noCloseToken: true },
    html_inline: { ignore: true, noCloseToken: true },
    // GFM table (enabled via `.enable(["table"])` in createMarkdownParser).
    // `thead`/`tbody` are paired wrapper tokens with no Tiptap equivalent —
    // NOT `noCloseToken` (they DO have separate `_open`/`_close` tokens; that
    // flag is only for markdown-it's single-token constructs like `image` or
    // `html_inline`). `th`/`td` map to Tiptap's `block+` cell nodes; their
    // inline content is paragraph-wrapped by the `wrapCellParagraphs`
    // core-ruler plugin before this spec ever sees them.
    table: {
      block: "table",
      getAttrs: (tok) => ({
        align: tok.meta?.align ?? null,
        separator: tok.meta?.separator ?? null,
      }),
    },
    thead: { ignore: true },
    tbody: { ignore: true },
    tr: { block: "tableRow" },
    th: { block: "tableHeader" },
    td: { block: "tableCell" },
    // Images are reshaped from markdown-it's inline token into a flat
    // block-level token by the `normalizeImagesForPaste` core-ruler plugin
    // before parsing reaches this spec (see that function's doc comment for
    // the full block-vs-inline schema mismatch and the sanitize-before-hoist
    // ordering). `src` has already passed `sanitizeImageSrcForPaste` by this
    // point — any image that failed was replaced with a text fallback token
    // upstream, so this handler only ever sees safe sources.
    image: {
      node: "image",
      noCloseToken: true,
      getAttrs: (tok) => ({
        src: attrString(tok, "src"),
        alt: tok.content || null,
        title: attrString(tok, "title") || null,
      }),
    },
    em: { mark: "italic" },
    strong: { mark: "bold" },
    s: { mark: "strike" },
    code_inline: { mark: "code", noCloseToken: true },
    raw_dollar: { mark: "rawMarkdown", noCloseToken: true },
    raw_inline: { mark: "rawMarkdown", noCloseToken: true },
    link: {
      mark: "link",
      getAttrs: (tok) => ({
        // sanitizeHrefForPaste rejects any unknown scheme (allowlist-based)
        // so a crafted markdown link can't smuggle an XSS payload through
        // paste. `html: false` on the tokenizer is the inline-HTML guard;
        // this is the link-target guard. Both are load-bearing.
        href: sanitizeHrefForPaste(attrString(tok, "href")),
        title: attrString(tok, "title") || null,
      }),
    },
  };

  // Only keep mappings whose target node/mark actually exists in the schema.
  // StarterKit always provides these, but guarding keeps the parser from
  // throwing if the editor schema is ever trimmed.
  const filtered: { [name: string]: ParseSpec } = {};
  for (const [name, spec] of Object.entries(tokens)) {
    if (spec.node && !schema.nodes[spec.node]) continue;
    if (spec.block && !schema.nodes[spec.block]) continue;
    if (spec.mark && !schema.marks[spec.mark]) continue;
    filtered[name] = spec;
  }
  return filtered;
}

/**
 * Create a `MarkdownParser` bound to the given editor schema. The markdown-it
 * tokenizer enables GFM-ish features (strikethrough via `~~`, autolinks,
 * pipe tables) while disabling HTML passthrough so pasted `<script>`-style
 * markup is treated as literal text rather than raw HTML.
 *
 * `table` is disabled by the `commonmark` preset by default — without
 * `.enable(["table"])` no table tokens are ever emitted and `| a | b |`
 * pastes as a plain paragraph of pipe-delimited text.
 *
 * Two of the core-ruler plugins depend on their order, and all run AFTER markdown-it's
 * default `inline` core rule (so `children` arrays are already populated):
 * `wrapCellParagraphs` first, so every `th`/`td`'s inline content is
 * paragraph-wrapped before `normalizeImagesForPaste` walks the stream —
 * that wrapping is required for ALL cell content, text or image, to satisfy
 * Tiptap's `block+` cell schema (see `wrapCellParagraphs`'s own doc
 * comment). `normalizeImagesForPaste` runs second and deliberately does
 * NOT hoist a solo cell image into a bare `image` child the way it hoists a
 * solo top-level paragraph image — see its `cellDepth` guard and doc
 * comment for why (the server's save path silently drops that shape). The
 * ordering still matters for cells even without hoisting: without
 * `wrapCellParagraphs` running first, a cell's un-wrapped `inline` token
 * would still have its image downgraded to alt text, but would remain bare
 * `inline` content directly inside `th`/`td` — which `createAndFill` can't
 * place against the `block+` schema — so the cell would still be dropped,
 * just for a different reason.
 */
function createMarkdownParser(
  schema: Schema,
  { math, lineEnds, inlineImages, inlineTags }: MarkdownPasteRules,
  uses: ReadonlyMap<string, number>,
): MarkdownParser {
  const tokenizer = MarkdownIt("commonmark", { html: false }).enable([
    "strikethrough",
    "linkify",
    "table",
  ]);
  if (math) {
    tokenizer.inline.ruler.before("escape", "tandem-math", mathInline);
    tokenizer.block.ruler.before("fence", "tandem-math-block", mathBlock, {
      alt: ["paragraph", "reference", "blockquote", "list"],
    });
    if (schema.marks.rawMarkdown) {
      tokenizer.core.ruler.before("text_join", "tandem-escaped-dollars", keepEscapedDollars);
    }
  }
  const hasSource = !!schema.marks.rawMarkdown;
  if (hasSource && inlineTags) {
    tokenizer.inline.ruler.before("autolink", "tandem-inline-tag", inlineTag);
  }
  tokenizer.block.ruler.before("reference", "tandem-definition", unusedDefinition(uses));
  // Before the cells' paragraphs are made: a cell holds no line end.
  if (lineEnds !== "space") {
    tokenizer.core.ruler.push("tandem-line-ends", keepLineEnds(lineEnds));
  }
  tokenizer.core.ruler.push("tandem-tasks", readTaskItems);
  tokenizer.core.ruler.push("tandem-list-spacing", readListSpacing);
  tokenizer.core.ruler.push("tandem-table-attrs", readTableAttrs);
  tokenizer.core.ruler.push("tandem-wrap-cell-paragraphs", wrapCellParagraphs);
  tokenizer.core.ruler.push("tandem-normalize-images", (state: MdCoreState) =>
    normalizeImagesForPaste(state, hasSource && inlineImages),
  );
  return new MarkdownParser(schema, tokenizer, buildTokenSpec(schema));
}

/**
 * Split a single table row line into cell strings, mirroring markdown-it's
 * own `escapedSplit` (verified against markdown-it 15.0.3
 * `lib/rules_block/table.mjs`) closely enough to match its CELL COUNT for
 * every input this file cares about — the cell text itself is only ever
 * used for a delimiter-row regex check (see `isTableDelimiterLine`), never
 * rendered.
 *
 * Escape-aware: a `|` immediately preceded by `\` is NOT a cell separator.
 * This mirrors markdown-it's `isEscaped` check exactly — it looks only at
 * the immediately-preceding character, not at backslash-run parity, so
 * `\\|` (two backslashes then a pipe) is STILL not treated as a separator.
 * Do not be cleverer than markdown-it here; a simple char-walk is correct.
 *
 * Leading/trailing empty cells (a `|` at the very start/end of the trimmed
 * line) are dropped, down to a floor of one cell — this deliberately
 * diverges from markdown-it's real (sequential shift-then-pop) behavior for
 * a degenerate bare `"|"` line, where markdown-it ends up at 0 cells and
 * this helper ends up at 1. That divergence is an accepted, documented
 * false-positive path (see `hasMarkdownTable`'s doc comment) rather than a
 * bug: a bare `"|"` header is a pathological input, not a realistic one. Do
 * NOT replace this with `.replace(/^\|/, "").replace(/\|$/, "")`-style
 * stripping — that counts `||`-edge cases differently than markdown-it's
 * shift/pop-on-empty-cell approach, which this mirrors instead.
 */
function splitTableRowCells(line: string): string[] {
  const str = line.trim();
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "|" && str[i - 1] !== "\\") {
      cells.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current);
  if (cells.length > 1 && cells[0] === "") cells.shift();
  if (cells.length > 1 && cells[cells.length - 1] === "") cells.pop();
  return cells;
}

/**
 * True when `line` is a valid GFM table delimiter row: pipe-separated cells
 * (split via {@link splitTableRowCells}, escape-aware and cell-count
 * compatible with markdown-it) that each contain only dashes and optional
 * leading/trailing colons (e.g. `---`, `:--`, `--:`, `:-:`), with at least
 * one non-empty cell. An empty MIDDLE cell is rejected implicitly — the
 * `/^:?-+:?$/` pattern requires at least one dash, so `""` never matches it.
 * Mirrors the validation markdown-it's own table rule performs, kept
 * independent so `looksLikeMarkdown` can stay a cheap heuristic that never
 * invokes the tokenizer. The delimiter row can never contain a `\`
 * (markdown-it's own charcode pre-scan only allows `|`, `-`, `:`, and
 * whitespace on this line), so escape-awareness is a no-op for this
 * caller — the shared helper exists for `hasMarkdownTable`'s header-row
 * count, where it matters.
 */
function isTableDelimiterLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  const cells = splitTableRowCells(trimmed);
  if (cells.length === 0) return false;
  return cells.every((c) => /^:?-+:?$/.test(c.trim())) && cells.some((c) => c.trim().length > 0);
}

/**
 * True when `text` contains a GFM pipe table: a header row (any line with a
 * `|`) immediately followed by a delimiter row, WHOSE CELL COUNTS MATCH
 * (both via {@link splitTableRowCells}). Requiring both the row pair AND a
 * matching column count (not just a lone pipe-containing line, and not just
 * any delimiter row underneath it) errs toward NOT converting — a line like
 * `| just | pipes |` with no delimiter row underneath stays plain text,
 * matching `looksLikeMarkdown`'s overall bias.
 *
 * The column-count check mirrors markdown-it, which refuses to parse a
 * table when the header and delimiter row cell counts differ. Without it, a
 * hand-typed table with a column-count typo (e.g. a header cell the author
 * forgot to close with `|`) would still route through the markdown path,
 * where every source line runs together into one paragraph
 * instead of leaving the text alone.
 */
function hasMarkdownTable(text: string): boolean {
  const lines = text.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length - 1; i++) {
    if (!lines[i].includes("|")) continue;
    if (!isTableDelimiterLine(lines[i + 1])) continue;
    const headerCells = splitTableRowCells(lines[i]);
    const delimiterCells = splitTableRowCells(lines[i + 1]);
    if (headerCells.length > 0 && headerCells.length === delimiterCells.length) return true;
  }
  return false;
}

// Inline markers: bold/italic, inline code, strikethrough, a markdown link
// [text](url), or an image ![alt](url) — alt may be empty (`![]`), unlike the
// link-text bracket which requires at least one character. Emphasis markers
// require a non-space character adjacent to the delimiter (CommonMark
// flanking rule) so spaced asterisks like "a * b * c" are NOT mistaken for
// emphasis.
//
// The link/image bracket classes (`[^\]\n]`, `[^)\n]`) don't exclude their own
// delimiter (`[`/`(` respectively), unlike the emphasis classes which exclude
// their own marker char. That self-overlap makes an unbounded `*`/`+` here
// quadratic: a paste of N unmatched `[` (or `(`) chars retries the
// greedy-then-backtrack scan from every position, ~O(n^2). Capping both to a
// generous-but-finite length keeps real links/images matching (no realistic
// link text or URL approaches this) while bounding worst-case paste time.
//
// Built once at module load (not per `looksLikeMarkdown` call, which runs on
// every paste) since `MAX_INLINE_SPAN` is fixed — a `new RegExp` from a
// template string can't use the literal-regex per-call-site cache a `/.../`
// literal gets, so rebuilding it per call would re-parse the pattern on every
// paste for no reason.
const MAX_INLINE_SPAN = 2000;
const INLINE_MARKDOWN_PATTERN = new RegExp(
  `(\\*\\*\\S(?:[^*\\n]{0,${MAX_INLINE_SPAN}}\\S)?\\*\\*|` +
    `__\\S(?:[^_\\n]{0,${MAX_INLINE_SPAN}}\\S)?__|` +
    // Not `2*3*4`, and underscores inside a word or a name in code are part of it.
    `(?<![\\p{L}\\p{N}*])\\*\\S(?:[^*\\n]{0,${MAX_INLINE_SPAN}}\\S)?\\*|` +
    `(?<![\\p{L}\\p{N}_.:/\\\\$>#@-])_[^\\s_](?:[^_\\n]{0,${MAX_INLINE_SPAN}}[^\\s_])?_(?![\\p{L}\\p{N}_(/])|` +
    `\`[^\`\\n]{1,${MAX_INLINE_SPAN}}\`|` +
    `~~\\S(?:[^~\\n]{0,${MAX_INLINE_SPAN}}\\S)?~~|` +
    `!?\\[[^\\]\\n]{0,${MAX_INLINE_SPAN}}\\]\\([^)\\n]{1,${MAX_INLINE_SPAN}}\\))`,
  "u",
);

/**
 * Heuristic: does this pasted text look like markdown worth converting?
 *
 * We deliberately err toward NOT converting: plain prose should paste as
 * plain text. We only treat text as markdown when it contains a structural
 * or inline marker that markdown-it would meaningfully transform. Single-line
 * text with no markers returns false so ordinary paste behavior is preserved.
 */
export function looksLikeMarkdown(text: string, math = true): boolean {
  return !!text && (hasMarkdownBlocks(text, math) || INLINE_MARKDOWN_PATTERN.test(text));
}

/** Does the text have the shape of a Markdown document, beyond marks within a line? */
function hasMarkdownBlocks(text: string, math: boolean): boolean {
  // Block-level markers (anchored to line starts).
  const blockPattern =
    /^\s{0,3}(#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|```|~~~|-{3,}\s*$|\*{3,}\s*$|_{3,}\s*$)/m;
  if (blockPattern.test(text)) return true;

  // A `$$` block: as plain text each of its lines would become a paragraph.
  if (math && hasMathBlock(text)) return true;

  return hasMarkdownTable(text);
}

/**
 * Parse markdown `text` into a ProseMirror `Slice` against `schema`, suitable
 * for `editorProps.clipboardTextParser`. Returns `null` when the text does not
 * look like markdown OR when parsing produces nothing meaningful, signaling the
 * caller to fall back to normal plain-text paste.
 *
 * The slice is created with `Slice.maxOpen(doc.content, false)`, which opens
 * both ends as far as the content allows WITHOUT descending into isolating
 * nodes. This is what makes inline-only markdown merge into the surrounding
 * paragraph (pasting `**bold**` mid-sentence yields inline bold, not a new
 * paragraph) while block-level markdown (headings, lists, ...) still pastes
 * as its own blocks. A fully-closed slice would instead split the paragraph
 * at the cursor for every paste.
 *
 * `openIsolating` (prosemirror-model's `Slice.maxOpen` second parameter,
 * default `true`) must be `false` here: Tiptap's `table` node is
 * `isolating: true` (`@tiptap/extension-table`), and the default `true`
 * descends straight through that boundary — pasting a table produces a slice
 * open ~4 levels deep (table > tableRow > tableHeader > paragraph), which
 * then mangles a paste that lands mid-paragraph in unrelated content. No
 * other token in this file's map targets an isolating node, so passing
 * `false` unconditionally is safe for every other case too.
 */
export function markdownToSlice(
  text: string,
  schema: Schema,
  { format, inside }: PlainPasteTarget = {},
): Slice | null {
  // Elsewhere a `$$` block would be saved as a code block, or lose its dollars.
  const math = formatHasMath(format);
  if (!looksLikeMarkdown(text, math)) return null;

  // A document's own line ends are soft. Without any block syntax the text is
  // ordinary lines with a mark or two in them, and they are kept as lines.
  const lined = keepsLineEnds(format) && !inside;
  const lineEnds = !lined ? "space" : hasMarkdownBlocks(text, math) ? "soft" : "break";

  let doc: ProseMirrorNode;
  try {
    const rules = {
      math,
      lineEnds,
      inlineImages: keepsLineEnds(format),
      inlineTags: format === "md",
    } as const;
    const parser = createMarkdownParser(schema, rules, countLabels(text));
    const parsed = parser.parse(text);
    if (!parsed) return null;
    doc = parsed;
  } catch {
    // Malformed markdown / tokenizer error — fall back to plain text.
    return null;
  }

  // Empty parse (e.g. text that was all whitespace) — nothing to paste; let
  // the default plain-text path handle it.
  if (doc.childCount === 0) return null;

  const slice = textForLoneTags(Slice.maxOpen(doc.content, false));
  // As plain text has it: without a blank line anywhere, each line is a paragraph,
  // unless the text asks for a line break itself.
  const ownBreaks = /(?: {2}|\\)\r?\n/.test(text);
  return lineEnds === "break" && doc.childCount === 1 && !ownBreaks
    ? splitSliceHardBreaks(slice)
    : slice;
}
