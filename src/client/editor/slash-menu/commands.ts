import type { JSONContent, Editor as TiptapEditor } from "@tiptap/core";
import type { EditorState } from "@tiptap/pm/state";
import { formatHasMath, NEW_MATH_BLOCK } from "../../../shared/math/scan";
import { isMarkdown } from "../extensions/wikilink-items";
import { requestNewProperty } from "../properties/properties-commands";
import { PMD_COMMANDS } from "./pmd-commands";

export type SlashCommandId =
  | "paragraph"
  | "heading-1"
  | "heading-2"
  | "heading-3"
  | "bullet-list"
  | "numbered-list"
  | "task-list"
  | "quote"
  | "callout"
  | "code-block"
  | "math-block"
  | "diagram"
  | "horizontal-rule"
  | "table"
  | "property"
  | "pmd-page-break"
  | "pmd-box"
  | "pmd-figure"
  | "pmd-field"
  | "pmd-check"
  | "pmd-choice";

// One SVG primitive inside an icon badge. `attrs` are applied verbatim via
// setAttribute; the extension wraps these in a 16x16 stroke=currentColor svg.
export interface SvgIconElement {
  tag: "path" | "circle";
  attrs: Record<string, string>;
}

// Per-row icon for the menu. A `glyph` renders as text in the badge (e.g. "H¹",
// "—"); an `svg` renders 16x16 primitives via createElementNS in the extension
// (some B3 icons mix filled circles with stroke paths). Display-only — never
// enters `label`/`keywords`, so it cannot drift the filter set.
export type SlashCommandIcon =
  | { kind: "glyph"; glyph: string }
  | { kind: "svg"; els: SvgIconElement[] };

export interface SlashCommandItem {
  id: SlashCommandId;
  label: string;
  keywords: string[];
  // Short alias shown right-aligned in the row (e.g. "h1", "ul"). Display-only.
  hint: string;
  icon: SlashCommandIcon;
  /** The document formats the row is offered in; left out, all of them. */
  inFormat?: (format: string | undefined) => boolean;
  /** Why it can't go where the caret is, or null when it can; left out, it goes anywhere the menu opens. */
  whyNot?: (state: EditorState) => string | null;
  run: (editor: TiptapEditor) => void;
}

// Tiptap exposes StarterKit commands but doesn't generically type them on the
// chain -- keep the narrow surface we actually call here.
type SlashCommandChain = ReturnType<TiptapEditor["chain"]> & {
  setParagraph: () => SlashCommandChain;
  toggleHeading: (attributes: { level: 1 | 2 | 3 }) => SlashCommandChain;
  toggleBulletList: () => SlashCommandChain;
  toggleOrderedList: () => SlashCommandChain;
  updateAttributes: (typeOrName: string, attributes: Record<string, unknown>) => SlashCommandChain;
  toggleBlockquote: () => SlashCommandChain;
  toggleCodeBlock: () => SlashCommandChain;
  setCodeBlock: (attributes: typeof NEW_MATH_BLOCK) => SlashCommandChain;
  setHorizontalRule: () => SlashCommandChain;
  insertTable: (options: {
    rows: number;
    cols: number;
    withHeaderRow: boolean;
  }) => SlashCommandChain;
};

function chain(editor: TiptapEditor): SlashCommandChain {
  return editor.chain().focus() as SlashCommandChain;
}

/**
 * `/p`. On a block that is already a paragraph `setParagraph` has nothing to
 * retype and falls back to `clearNodes()`, which lifts out of EVERY wrapper: in
 * a nested list that took the outer list apart too (#1741). There it comes out
 * one level instead. `lift` moves the block, not the item (its type name only
 * has to be active), so later siblings keep their places and the outer list its
 * items; `liftListItem` would add an item to the outer list and nest the later
 * siblings under it. A quote inside the item is one level of its own.
 */
function runParagraph(editor: TiptapEditor): boolean {
  const { $from } = editor.state.selection;
  let listDepth = 0;
  for (let d = $from.depth; d > 0; d--) if ($from.node(d).type.name === "listItem") listDepth++;
  return $from.parent.type.name === "paragraph" && listDepth >= 2
    ? chain(editor).lift("listItem").run()
    : chain(editor).setParagraph().run();
}

/** Something to see at once, and to change. */
const NEW_DIAGRAM = "flowchart LR\n    A[Start] --> B[Finish]";

/**
 * On an empty line, in its place. Words that stand there are no part of what is new:
 * below them. The caret goes `caret` into it.
 */
function insertBlock(editor: TiptapEditor, block: JSONContent, caret: number): boolean {
  const { $from } = editor.state.selection;
  const to = $from.after();
  const from = $from.parent.content.size === 0 ? $from.before() : to;
  return chain(editor)
    .insertContentAt({ from, to }, block)
    .setTextSelection(from + caret) // selection-ok: collapsed caret, user command
    .run();
}

function runDiagram(editor: TiptapEditor): boolean {
  const content = [{ type: "text", text: NEW_DIAGRAM }];
  const block = { type: "codeBlock", attrs: { language: "mermaid" }, content };
  return insertBlock(editor, block, 1 + NEW_DIAGRAM.length);
}

const NEW_CALLOUT = "[!note]";

/** Its words go in a paragraph of their own, so that the first line stays the marker's. */
function runCallout(editor: TiptapEditor): boolean {
  const marker = { type: "paragraph", content: [{ type: "text", text: NEW_CALLOUT }] };
  const block = { type: "blockquote", content: [marker, { type: "paragraph" }] };
  return insertBlock(editor, block, 1 + (NEW_CALLOUT.length + 2) + 1);
}

// SVG primitives lifted verbatim from the B3 bundle mockup
// (`B3 - Slash Menu.html`). All render at viewBox 0 0 16 16.
const LIST_LINES: SvgIconElement = { tag: "path", attrs: { d: "M6 4.5h7M6 8h7M6 11.5h7" } };

export const SLASH_COMMANDS: SlashCommandItem[] = [
  // FIRST, and the position is load-bearing in two ways.
  //
  // WHAT `/p` RESOLVES TO. `hint` is display-only and excluded from the filter
  // haystack (see `filterSlashCommands` below), so the "p" alias does nothing
  // for matching. `filterSlashCommands` preserves array order, and the plugin
  // carries the PREVIOUS selectedIndex across a query change, clamped to the
  // new list length (`extension.ts` — `value.active?.selectedIndex ?? 0`, then
  // `Math.min(selectedIndex, items.length - 1)`). With no arrow-key input it
  // therefore stays 0, which is what makes position 0 the target. Measured: an
  // unqualified `/`, two ArrowDowns, then "p" leaves the index at 2 and inserts
  // a horizontal rule — order decides only for the arrow-free path, which is
  // the overwhelmingly common one. Appending Paragraph LAST would make `/p`
  // insert a code block (it sits earlier in this array and matches "p" via its
  // "pre" and "snippet" keywords) — the one outcome a reset command must never
  // have. `horizontal-rule` also matches "p", via "separator".
  //
  // WHAT A BARE `/` + ENTER DOES. Index 0 is also the pre-selected row for an
  // unqualified query, so this deliberately changes the menu's default action:
  // it used to insert a Heading 1, and now runs a paragraph reset, which on an
  // already-plain line is a visible no-op. That is the intended trade — Enter
  // with no query is an ambiguous input, and doing nothing beats inserting a
  // heading the user never asked for.
  //
  // `setParagraph()` is the whole command outside a nested list (see
  // `runParagraph` for that one case, #1741). Tiptap's `setNode` falls back to
  // `clearNodes()` internally when `setBlockType` is not applicable, so the
  // "already a paragraph inside a list item or blockquote" case is covered.
  // Do NOT "harden" this to `.clearNodes().setParagraph()`: that form throws
  // `RangeError: Invalid content for node type hardBreak` on any block that is
  // NOT the first child of its wrapper — a plain paragraph as readily as a
  // heading, and in a blockquote as readily as a list item. The explicit clear
  // is fine; it is setNode's internal one that breaks, because it reads a
  // position from the already-mutated chained doc and re-maps it through the
  // transaction's accumulated mapping. The double-mapped position lands inside
  // the paragraph's inline content, where `contentMatchAt().defaultType` is
  // `hardBreak`. Verified against @tiptap/core 2.27.2 and pinned by
  // `describe("paragraph slash command")` in tests/client/slash-command.test.ts.
  {
    id: "paragraph",
    label: "Paragraph",
    keywords: ["normal", "body", "text", "plain", "reset"],
    hint: "p",
    icon: { kind: "glyph", glyph: "¶" },
    run: runParagraph,
  },
  {
    id: "heading-1",
    label: "Heading 1",
    keywords: ["h1", "heading", "title"],
    hint: "h1",
    icon: { kind: "glyph", glyph: "H¹" },
    run: (editor) => chain(editor).toggleHeading({ level: 1 }).run(),
  },
  {
    id: "heading-2",
    label: "Heading 2",
    keywords: ["h2", "heading", "subtitle"],
    hint: "h2",
    icon: { kind: "glyph", glyph: "H²" },
    run: (editor) => chain(editor).toggleHeading({ level: 2 }).run(),
  },
  {
    id: "heading-3",
    label: "Heading 3",
    keywords: ["h3", "heading", "subheading"],
    hint: "h3",
    icon: { kind: "glyph", glyph: "H³" },
    run: (editor) => chain(editor).toggleHeading({ level: 3 }).run(),
  },
  {
    id: "bullet-list",
    label: "Bullet list",
    keywords: ["bullet", "ul", "list"],
    hint: "ul",
    icon: {
      kind: "svg",
      els: [
        {
          tag: "circle",
          attrs: { cx: "3", cy: "4.5", r: "0.7", fill: "currentColor", stroke: "none" },
        },
        {
          tag: "circle",
          attrs: { cx: "3", cy: "8", r: "0.7", fill: "currentColor", stroke: "none" },
        },
        {
          tag: "circle",
          attrs: { cx: "3", cy: "11.5", r: "0.7", fill: "currentColor", stroke: "none" },
        },
        LIST_LINES,
      ],
    },
    run: (editor) => chain(editor).toggleBulletList().run(),
  },
  {
    id: "numbered-list",
    label: "Numbered list",
    keywords: ["numbered", "ordered", "ol", "list"],
    hint: "ol",
    icon: {
      kind: "svg",
      els: [
        {
          tag: "path",
          attrs: { d: "M2 3.5h1V6M2 6h2M2 9.5c0-.5.5-1 1-1s1 .5 1 1c0 1-2 1.3-2 2.5h2" },
        },
        LIST_LINES,
      ],
    },
    run: (editor) => chain(editor).toggleOrderedList().run(),
  },
  {
    id: "task-list",
    label: "Task list",
    keywords: ["task", "todo", "checkbox", "check", "checklist"],
    hint: "todo",
    icon: {
      kind: "svg",
      els: [
        { tag: "path", attrs: { d: "M3 3h10v10H3z" } },
        { tag: "path", attrs: { d: "M5.5 8l2 2 3.5-4" } },
      ],
    },
    // GFM task list (#982): a bullet list whose first item is an unchecked
    // checkbox (`checked: false`). Subsequent items become checkboxes by typing
    // `[ ] ` or stay plain bullets — they coexist in one list.
    run: (editor) =>
      chain(editor).toggleBulletList().updateAttributes("listItem", { checked: false }).run(),
  },
  {
    id: "quote",
    label: "Quote",
    keywords: ["blockquote", "quote"],
    hint: "q",
    icon: {
      kind: "svg",
      els: [
        { tag: "path", attrs: { d: "M3 6c0-1.5 1-2.5 2-2.5" } },
        { tag: "path", attrs: { d: "M3 6v3h3V6z" } },
        { tag: "path", attrs: { d: "M9 6c0-1.5 1-2.5 2-2.5" } },
        { tag: "path", attrs: { d: "M9 6v3h3V6z" } },
      ],
    },
    run: (editor) => chain(editor).toggleBlockquote().run(),
  },
  {
    id: "callout",
    label: "Callout",
    keywords: ["callout", "note", "tip", "warning", "info", "alert", "admonition"],
    hint: "note",
    icon: {
      kind: "svg",
      els: [
        { tag: "path", attrs: { d: "M2.5 3h11v10h-11zM5 3v10" } },
        { tag: "path", attrs: { d: "M7.5 6.5h3.5M7.5 9.5h3.5" } },
      ],
    },
    inFormat: isMarkdown,
    run: runCallout,
  },
  {
    id: "code-block",
    label: "Code block",
    keywords: ["code", "pre", "snippet"],
    hint: "code",
    icon: {
      kind: "svg",
      els: [
        { tag: "path", attrs: { d: "M5 4l-3 4 3 4" } },
        { tag: "path", attrs: { d: "M11 4l3 4-3 4" } },
      ],
    },
    run: (editor) => chain(editor).toggleCodeBlock().run(),
  },
  {
    id: "math-block",
    label: "Math block",
    keywords: ["math", "latex", "formula", "equation", "tex"],
    hint: "$$",
    icon: { kind: "glyph", glyph: "∑" },
    inFormat: formatHasMath,
    run: (editor) => chain(editor).setCodeBlock(NEW_MATH_BLOCK).run(),
  },
  {
    id: "diagram",
    label: "Diagram",
    keywords: ["diagram", "mermaid", "flowchart", "chart", "graph", "sequence"],
    hint: "mermaid",
    icon: {
      kind: "svg",
      els: [
        { tag: "path", attrs: { d: "M2 3h5v3.5H2zM9 9.5h5V13H9z" } },
        { tag: "path", attrs: { d: "M4.5 6.5v4.75H9" } },
      ],
    },
    inFormat: isMarkdown,
    run: runDiagram,
  },
  {
    id: "horizontal-rule",
    label: "Horizontal rule",
    keywords: ["hr", "divider", "rule", "separator"],
    hint: "hr",
    icon: { kind: "glyph", glyph: "—" },
    run: (editor) => chain(editor).setHorizontalRule().run(),
  },
  {
    id: "table",
    label: "Table",
    keywords: ["table", "grid", "rows", "columns"],
    hint: "3x3",
    icon: {
      kind: "svg",
      els: [
        { tag: "path", attrs: { d: "M2.5 3.5h11v9h-11z" } },
        { tag: "path", attrs: { d: "M2.5 6.5h11M2.5 9.5h11M6.5 3.5v9M10.5 3.5v9" } },
      ],
    },
    // Fixed 3x3 with a header row (#995 decided scope). `rows` is the TOTAL
    // row count in Tiptap's Table extension, not "body rows added to a
    // header" -- rows:3 + withHeaderRow:true yields 1 header + 2 body rows.
    // Column alignment, row/column ops, header toggle, and cell merge are
    // deliberately out of scope for this command.
    run: (editor) => chain(editor).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
  },
  {
    id: "property",
    label: "Property",
    keywords: ["properties", "metadata", "front matter", "frontmatter", "yaml", "tags"],
    hint: "prop",
    icon: {
      kind: "svg",
      els: [
        { tag: "path", attrs: { d: "M2.5 4.5h3M2.5 8h3M2.5 11.5h3M8 4.5h5.5M8 8h5.5M8 11.5h5.5" } },
      ],
    },
    // The properties panel above the note, where the new one is named.
    inFormat: (format) => format === "md",
    run: requestNewProperty,
  },
  ...PMD_COMMANDS,
];

export interface SlashCommandMatch {
  fromOffset: number;
  query: string;
}

export function findSlashCommandMatch(textBeforeCursor: string): SlashCommandMatch | null {
  const match = /(?:^|\s)\/([A-Za-z0-9 -]*)$/.exec(textBeforeCursor);
  if (!match) return null;

  const query = match[1] ?? "";
  const slashOffset = textBeforeCursor.length - query.length - 1;
  return { fromOffset: slashOffset, query };
}

export function filterSlashCommands(
  query: string,
  format?: string,
  state?: EditorState,
): SlashCommandItem[] {
  const normalized = query.trim().toLowerCase();
  const found = SLASH_COMMANDS.filter((command) => {
    if (!(command.inFormat?.(format) ?? true)) return false;
    const haystack = [command.label, ...command.keywords].join(" ").toLowerCase();
    if (!haystack.includes(normalized)) return false;
    return !state || !command.whyNot?.(state);
  });
  // A row typed by its whole name comes first: `/box` is in "checkbox" too.
  const named = found.find((command) => command.label.toLowerCase() === normalized);
  return named ? [named, ...found.filter((command) => command !== named)] : found;
}
