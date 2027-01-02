import type {
  Association,
  Html,
  Image,
  ImageReference,
  Link,
  Nodes,
  Parents,
  PhrasingContent,
  Root,
  RootContent,
  Text,
} from "mdast";
import {
  defaultHandlers,
  type Handle,
  type Info,
  type Options,
  type State,
} from "mdast-util-to-markdown";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkStringify from "remark-stringify";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import * as Y from "yjs";
import { startsWithFrontmatter } from "../../shared/frontmatter.js";
import { mathBlockSource } from "../../shared/math/scan.js";
import { joinTightItemBlocks } from "./block-join.js";
import { freeNames, looseAddress, plainNames } from "./bracket-names.js";
import {
  followsReference,
  freeDoubleBrackets,
  freeNoise,
  freeTildes,
  NO_NOISE_CONTEXT,
  narrowUnsafe,
  noiseContext,
  opensTaskBox,
} from "./escape-noise.js";
import {
  normalizeAndRecordLineEnding,
  restoreBom,
  restoreLineEndings,
  stripAndRecordBom,
  stripBom,
  toLf,
} from "./line-endings.js";
import { keepLineStarts, LINE_SOURCE, plainCalloutLine, spaceLostBreaks } from "./line-starts.js";
import { crossNodeDollars, settleMaybeBlocks, shieldMath } from "./math-save.js";
import { FRONTMATTER_FLAVOURS, mdParser } from "./md-parser.js";
import { FRONTMATTER_ATTR, mdastToYDoc, yDocToMdast } from "./mdast-ydoc.js";
import { escapePmdMarks } from "./pmd/backup.js";
import { isInlineDirective, spellBeforeDirective } from "./pmd/write-marks.js";
import { withSeparator } from "./table-separator.js";

/**
 * Normalize a reference label the way micromark compares labels: whitespace
 * collapsed, trimmed, lowercased and then uppercased, which also makes `ß` match
 * `SS`. An mdast `identifier` is only lowercase, so it goes through here too.
 */
function normalizeLabel(s: string): string {
  const lower = s
    .replace(/[\t\n\r ]+/g, " ")
    .trim()
    .toLowerCase();
  return writer === "1.2.1" ? lower : lower.toUpperCase();
}

/**
 * Host shape (anchored at the char after `@`) that can re-form a GFM email
 * autolink-literal: a run of host chars (`[A-Za-z0-9._-]`) containing a dot
 * followed by a letter-bearing final label. Deliberately conservative — it
 * KEEPS the `\@` escape for anything host-shaped and only un-escapes positions
 * that provably cannot autolink:
 *   - no dot at all (`user@host`)            -> safe to un-escape
 *   - numeric-only final label (`user@a.1`)  -> safe to un-escape
 *   - `@` not followed by a host run         -> safe to un-escape
 * It intentionally matches a few non-autolinking shapes (e.g. `host..com`,
 * which has an empty middle label) — over-keeping leaves harmless escape noise,
 * whereas under-keeping would re-form a link. Verified zero false-negatives
 * (no autolink-forming host is un-escaped) against the GFM autolink boundary,
 * including the leading-dot host case `user@.com`. See the `text` handler step
 * 5. The classes don't nest with overlapping quantifiers, so matching is linear
 * on adversarial input.
 */
const HOST_AFTER_AT = /^[A-Za-z0-9._-]*\.[A-Za-z0-9_-]*[A-Za-z]/;

// `FRONTMATTER_FLAVOURS` and `mdParser` live in `md-parser.ts` so the parse
// worker's bundle carries the parser alone (#2610); re-exported for callers.
export { FRONTMATTER_FLAVOURS, mdParser };
/** mdast's `Root`, re-exported so new modules need no unlisted `mdast` import. */
export type MarkdownRoot = Root;

const stringifyOptions = {
  bullet: "-",
  emphasis: "*",
  strong: "*",
  listItemIndent: "one",
  rule: "-",
} as const;

/**
 * Parse markdown string and populate a Y.Doc's XmlFragment.
 *
 * Line endings are normalized to LF for the model and the file's own ending is
 * recorded on the doc for `saveMarkdown` to restore — see `line-endings.ts`.
 */
export function loadMarkdown(doc: Y.Doc, markdown: string): void {
  loadMarkdownTree(doc, markdown, mdParser.parse(stripBom(toLf(markdown))) as Root);
}

/**
 * `loadMarkdown` for a tree already parsed from `markdown` (the md adapter's
 * `parse`, possibly off the main thread, #2610). Records the line ending and
 * BOM exactly as `loadMarkdown` does; `tree` must be the parse of
 * `stripBom(toLf(markdown))`. `mdastToYDoc` does not mutate it, so one tree
 * can be applied more than once (a reload measures, then swaps); `plainNames` does,
 * and is the same after any number of times.
 * `as` keeps footnotes, references and images in a sentence as an older version
 * wrote them (`stale-session-anchors.ts`).
 */
export function loadMarkdownTree(
  doc: Y.Doc,
  markdown: string,
  tree: Root,
  { as = "now" }: { as?: Writer } = {},
): void {
  stripAndRecordBom(doc, normalizeAndRecordLineEnding(doc, markdown));
  try {
    writer = as;
    if (since162()) plainNames(tree);
    fileRefDefs = as === "1.2.1" ? NO_LABELS : treeRefDefs(tree);
    mdastToYDoc(doc, tree);
  } finally {
    fileRefDefs = NO_LABELS;
    writer = "now";
  }
}

/**
 * Run `add`, which puts `tree` into `doc`, with the labels both define in sight:
 * a footnote added to an open file is kept as its source too, and `\[a]` in it is
 * a link if the file defines `[a]:`. The file is gone through only for a footnote
 * that holds a bracket: nothing else with text in it is kept as source.
 */
export function withLabelsOf<T>(doc: Y.Doc, tree: Root, add: () => T): T {
  let bracket = false;
  visit(tree, "footnoteDefinition", (note) => {
    visit(note, "text", (node) => {
      bracket ||= node.value.includes("[");
    });
  });
  if (!bracket) return add();
  try {
    fileRefDefs = new Set([...treeRefDefs(yDocToMdast(doc)), ...treeRefDefs(tree)]);
    return add();
  } finally {
    fileRefDefs = NO_LABELS;
  }
}

/**
 * Serialize a Y.Doc's XmlFragment back to markdown, in the doc's own endings.
 * `math: false` is for a format whose reader knows no formulas: `$*a*$` is
 * escaped there like any other text.
 */
export function saveMarkdown(doc: Y.Doc, options?: { math?: boolean }): string {
  const tree = yDocToMdast(doc);
  const markdown = guardFirstLine(doc, tree, serializeMdast(tree, options));
  return restoreBom(doc, restoreLineEndings(doc, markdown));
}

/** The text of a `.pmd`'s unsaved-edits backup: `pmd/backup.ts`. */
export function pmdBackupText(doc: Y.Doc): string {
  try {
    pmdMarks = true;
    return saveMarkdown(doc, { math: false }); // SPEC has no math: `$*a*$` is text.
  } finally {
    pmdMarks = false;
  }
}

/**
 * Saved Markdown whose first block only looks like the start of front matter: a
 * rule spelled `---` with another one further down, a paragraph `+++`, or a raw
 * block that is not marked as front matter. The next open would read everything
 * between as properties, so the first line is spelled another way, or, in a raw
 * block, moved down one. Any other file keeps its bytes.
 */
function guardFirstLine(doc: Y.Doc, tree: Root, markdown: string): string {
  if (!startsWithFrontmatter(markdown)) return markdown;
  const first = tree.children[0]?.type;
  if (first === "thematicBreak") return `***${markdown.slice(3)}`;
  if (first === "paragraph") return `\\${markdown}`;
  const top = doc.getXmlFragment("default").get(0);
  if (first === "html" && top instanceof Y.XmlElement && !top.getAttribute(FRONTMATTER_ATTR)) {
    return `\n${markdown}`;
  }
  return markdown;
}

/**
 * Ref-def identifiers for the tree currently being serialized. Module-level so
 * the frozen `mdStringifier` below can be built once (not rebuilt per call — the
 * serializer is invoked per raw-construct node on document load, #981); set
 * synchronously before each `mdStringifier.stringify(...)` call. Safe because
 * stringify is synchronous, single-threaded, and never re-entrant.
 */
let activeRefDefs = new Set<string>();
/**
 * The labels defined in the Markdown file being loaded or added to, set and safe
 * on the same terms. A construct kept as its source (a footnote's text) is serialized by
 * itself on load, and `\[a]` in it is a link if `[a]:` stands elsewhere in the
 * file. Empty while a `.pmd` is opened, which sees only its own.
 */
const NO_LABELS: ReadonlySet<string> = new Set();
let fileRefDefs = NO_LABELS;
/**
 * Whose rules to write by. The older ones only read a file as such a version did:
 * - `1.2.1`: that version and those before it. No math, and no rule added since.
 * - `1.6.0`: 1.3 to 1.6.0. `[[Note]]` and `==marked==` could get a backslash.
 * - `1.6.1`: that version. `[[a@b.example]]` held a link.
 * - `1.6.2`: that version. A line starting with source was joined to the one above, and the
 *   rules asking `isNow()` are newer.
 */
export type Writer = "now" | "1.6.2" | "1.6.1" | "1.6.0" | "1.2.1";
let writer: Writer = "now";
const isNow = (): boolean => writer === "now";
/** 1.6.2 or later: the rules that came with document model 10. */
const since162 = (): boolean => writer === "now" || writer === "1.6.2";
/** 1.6.1 or later: the rules that came with document model 9. */
const since161 = (): boolean => since162() || writer === "1.6.1";
/** Escape what a `.pmd` reads as a mark of its own, set and safe on the same terms. */
let pmdMarks = false;
/** Dollars to escape in that tree, set and safe on the same terms (`math-save.ts`). */
let activeDollars: ReadonlyMap<Nodes, readonly number[]> = new Map();
/** What surrounds each text in that tree, on the same terms (`escape-noise.ts`). */
let activeNoise = NO_NOISE_CONTEXT;
/** Takes the formulas out of a text, or nothing out of it where there is no math. */
let shield: typeof shieldMath = shieldMath;

/**
 * A reference/footnote definition inside a raw-carrier `html` node's value
 * (#1753), anywhere in it: one nested in a footnote sits behind an indent, a `>`
 * or a bullet.
 *
 * Bounded quantifier over a backslash pair or a character that is no `\`, `[` or
 * `]`, so each start has one way to match. Footnote labels (`[^1]`) match and
 * are added; that is strictly conservative, since an extra member can only KEEP
 * an escape, never strip one.
 */
const RAW_REF_DEF = /\[((?:\\[^\n]|[^\\[\]\n]){1,999})\]:/g;
/** As 1.3 to 1.6.0 read one: no label with a backslash (the `1.6.0` writer). */
const RAW_REF_DEF_16 = /\[([^\\[\]\n]{1,999})\]:/g;
/** Where 1.2.1 looked for one: at the start of a line (the `1.2.1` writer). */
const RAW_REF_DEF_12 = /^ {0,3}\[([^\\[\]\n]{1,999})\]:/gm;
const RAW_REF_DEFS: Record<Writer, RegExp> = {
  now: RAW_REF_DEF,
  "1.6.2": RAW_REF_DEF,
  "1.6.1": RAW_REF_DEF,
  "1.6.0": RAW_REF_DEF_16,
  "1.2.1": RAW_REF_DEF_12,
};

const GFM = {
  // `tablePipeAlign: false` MUST go on remarkGfm, not on remarkStringify below.
  // Tables are a GFM extension and it owns their serialization, so the option
  // placed on remarkStringify — which is where this repo puts every other
  // serializer option, and therefore the natural place to reach for — is a
  // silent no-op. Verified:
  //
  //   baseline / on remarkStringify   "| :--- | :----: | ----: |\n| a    |    b   |     c |"
  //   on remarkGfm                    "| :- | :-: | -: |\n| a | b | c |"
  //
  // Width-padding every cell to the widest value in its column is what made a
  // one-word edit produce a 262-line diff: change any cell and every row in the
  // table reflows. This decouples the delimiter and body rows from cell width.
  // The delimiter row the file came with is put back by `withSeparator`.
  tablePipeAlign: false,
};

/** GFM's own way to write `type`, for a handler here that only adds to it. */
function gfmHandler(type: "table" | "inlineCode"): Handle {
  const find = (extensions: readonly Options[]): Handle | undefined => {
    for (const extension of extensions) {
      const own = extension.handlers?.[type] ?? find(extension.extensions ?? []);
      if (own) return own;
    }
  };
  const handler = find(unified().use(remarkGfm, GFM).freeze().data().toMarkdownExtensions ?? []);
  if (!handler) throw new Error(`remark-gfm no longer says how to write ${type}`);
  return handler;
}
const gfmTable = gfmHandler("table");
const gfmInlineCode = gfmHandler("inlineCode");

/**
 * Source kept as it stood, a picture's or a tag's. One written outside a table has its
 * bars bare, and in a cell each of those would start another column.
 */
const writeSource = Object.assign(
  (node: Html, _: unknown, state: State) =>
    state.stack.includes("tableCell")
      ? node.value.replace(/\\[\s\S]|\|/g, (m) => (m === "|" ? "\\|" : m))
      : node.value,
  { peek: () => "<" },
);

/**
 * The project's configured markdown stringifier, frozen once (mirrors the
 * `mdParser` pattern). The custom `text` handler reads `activeRefDefs` at call
 * time, so the same frozen processor serves every tree.
 */
const mdStringifier = unified()
  .use(remarkFrontmatter, FRONTMATTER_FLAVOURS)
  .use(remarkGfm, GFM)
  .use(remarkStringify, {
    ...stringifyOptions,
    join: [
      (left, right, parent) =>
        writer === "1.2.1" ? undefined : joinTightItemBlocks(left, right, parent),
    ],
    handlers: {
      root(node, parent, state, info) {
        if (writer !== "1.2.1") {
          state.unsafe = narrowUnsafe(state.unsafe, writer === "1.6.0");
        }
        return defaultHandlers.root(node, parent, state, info);
      },
      table(node, parent, state, info) {
        const table = gfmTable(node, parent, state, info);
        return since162() ? withSeparator(table, node) : table;
      },
      // A line feed in code is a space, and in a cell it would end the row.
      inlineCode(node, parent, state, info) {
        const value =
          since162() && state.stack.includes("tableCell")
            ? node.value.replace(/\r\n?|\n/g, " ")
            : node.value;
        return gfmInlineCode({ ...node, value }, parent, state, info);
      },
      html: writeSource,
      // No type mdast knows, so none the options' type allows.
      ...({ [LINE_SOURCE]: writeSource } as object),
      link: Object.assign(
        (node: Link, parent: Parents | undefined, state: State, info: Info) => {
          const form = linkForm(node, parent, state);
          if (form === "bare") return (node.children[0] as Text).value;
          const { resourceLink } = state.options;
          try {
            if (form) state.options.resourceLink = true;
            return defaultHandlers.link(node, parent, state, info);
          } finally {
            state.options.resourceLink = resourceLink;
          }
        },
        {
          peek: (node: Link, parent: Parents | undefined, state: State) => {
            const form = linkForm(node, parent, state);
            if (form === "bare") return (node.children[0] as Text).value.charAt(0);
            return form ? "[" : defaultHandlers.link.peek(node, parent, state);
          },
        },
      ),
      image: withAltMath(defaultHandlers.image),
      imageReference: withAltMath(defaultHandlers.imageReference),
      // Call state.safe() first (mirroring the default text handler) so
      // block-context escapes (line-leading `# `, `- `, `> `, fence runs,
      // table pipes, setext underlines) remain intact, then selectively
      // un-escape intra-text noise that the default `unsafe` table over-flags.
      //
      // GFM extensions (autolink-literal `@`/`.`/`:`, strikethrough `~~`,
      // table `|`) register no `text` handler and contribute `unsafe` entries
      // that flow through safe(). Of those, `~` and (conditionally) `@` are
      // un-escaped below — `~` unless two of them strike text out, and
      // `@` only when the following text cannot re-form an email autolink.
      text(node, parent, state, info) {
        // Nothing is an escape between `<` and `>`: a doubled backslash there
        // would be part of the address, and double again on every save.
        if (state.stack.includes("autolink") && writer !== "1.2.1") return node.value;
        // A formula is taken out first and put back verbatim last: every rule
        // below, and `safe` itself, would rewrite the LaTeX inside it.
        const math = shield(
          node.value,
          {
            inCell: state.stack.includes("tableCell"),
            startsBlock: parent?.type === "paragraph" && parent.children[0] === node,
            startsLine: !info.before || info.before === "\n",
            endsLine: !info.after || info.after === "\n",
          },
          activeDollars.get(node),
        );
        const shielded = math.text !== node.value;
        let s = state.safe(math.text, info);

        // Will the next sibling's serialized output start with `[`? If yes,
        // a `\[label]` at the end of our text node must stay escaped — the
        // un-escaped `[label][...]` would be parsed as a full reference link.
        const nextStartsBracket =
          info.after.startsWith("[") || activeNoise.facts.get(node)?.next.startsWith("[") === true;

        // 1. `\[label]`: un-escape only when `label` does NOT match any
        //    `definition` identifier in this tree (otherwise the un-escaped
        //    form would re-parse as a collapsed/full reference link).
        //    `label` is normalized per CommonMark before comparison.
        //    Negative lookahead also rejects an immediately following `[`
        //    inside this text node.
        //    The label character class excludes `\` to keep matching linear
        //    on adversarial input like `\[\[\[\[\[…`.
        //    A formula in the label is compared as its source.
        s = s.replace(/\\\[([^\\\]\n`]+)\](?!\s*[:([])/g, (match, label, offset) => {
          const atEnd = offset + match.length === s.length;
          if (atEnd && nextStartsBracket) return match;
          // `[a][b]`: a bare one would stop `[a]` before it from being a reference.
          if (offset === 0 && followsReference(info, activeNoise)) return match;
          // A task box the author escaped would become a live one.
          if (offset === 0 && opensTaskBox(match, activeNoise.facts.get(node))) return match;
          return isDefined(math.restore(label)) ? match : `[${label}]`;
        });

        // 2. `\_` runs strictly between word chars: intra-word underscores never
        //    open emphasis in CommonMark/GFM. Punctuation-flanked `_` (e.g.
        //    `(\_foo\_)`) stays escaped — those flanks CAN form emphasis.
        const inWord = writer === "1.2.1" ? /(?<=\w)\\_(?=\w)/g : /(?<=\w)(?:\\_)+(?=\w)/g;
        s = s.replace(inWord, (run) => run.replaceAll("\\", ""));

        // 3. NO backtick un-escaping. There used to be a rule here that
        //    stripped `\` from a backtick judged "standalone"; it was removed in
        //    #1448 after it was shown to CORRUPT two real documents, in two
        //    different ways, and after two attempts to narrow it failed.
        //
        //    A bare backtick is a code-span delimiter and an escaped one is not
        //    (verified: `a \` b \` c` parses as a single text node). So
        //    un-escaping one turns an inert character into a live delimiter, and
        //    whether that is safe depends on every other backtick REACHABLE FROM
        //    IT — including ones in sibling nodes this handler never sees:
        //
        //      "`x ?? ``y```"          -> code("x ?? \") + text
        //          the survivor pairs with the next escaped backtick, which the
        //          backslash no longer shields once its partner is bare
        //
        //      "…-resize-handle`" + inlineCode("in the snapshot…")
        //          -> the freed backtick merges with the SIBLING span's opening
        //             fence, shifting every code-span boundary in the paragraph
        //             and gluing words together (docs/design-system-impl/
        //             testid-manifest.md)
        //
        //    Both are one-way: the mangled form reparses to different marks, so
        //    the second save serializes something else again. An
        //    idempotency-only assertion — which is what every pre-#1448 suite
        //    was — cannot see either.
        //
        //    Narrowing this to "only when it is the sole backtick in the run"
        //    fixes the first case and not the second: the paragraph's other
        //    backticks live in sibling nodes, and `info.before`/`info.after`
        //    reach only the immediate neighbour. Since the escape renders
        //    identically and the un-escape buys nothing but tidier source, the
        //    correct trade is the same one rules 1 and 5 make — keep the escape
        //    wherever safety is not provable.

        // 4. `\~` with no tilde adjacent to it on EITHER side, in either form.
        //    One such `~` is prose (`~4500 tokens`) and the escape is noise,
        //    unless another one in the block can pair with it: GFM also strikes
        //    out `~two~`. Up to 1.6.1 that went unseen, so `\~two\~` came back
        //    struck out.
        //
        //    The guard used to be a `(?!~)` lookahead, which was structurally
        //    dead: `safe()` escapes EVERY tilde, so an authored `~~` reaches
        //    here as `\~\~` and the character after the first `\~` is a
        //    backslash, never a tilde. The lookahead therefore passed on both
        //    halves and un-escaped them, turning an author's escaped literal
        //    `\~\~two\~\~` into a live strikethrough — the rendered document
        //    gains formatting nobody asked for and loses four visible
        //    characters. Verified against the real serializer; a passing
        //    idempotency suite could never see it, because the corrupted output
        //    is itself stable.
        //
        //    Looking at the neighbours instead of a fixed-width lookahead is
        //    what makes the guard reachable: `\` is what sits between two
        //    escaped tildes, so the test has to admit the escaped form.
        //    `info.before` / `info.after` extend it across the node boundary,
        //    where an adjacent `delete` node's own `~~` lives — same reason
        //    rule 1 consults `info.after` for a following `[`.
        s = looseTildes(s, node, info);

        // 5. `\@` only where the following text is NOT host-shaped. remark-gfm
        //    escapes `@` whenever a word-ish local-part char precedes it
        //    (`user\@host.tld`, `user\@host`), so the local side is implicit
        //    and the decision turns on what FOLLOWS `@` (see HOST_AFTER_AT).
        //    Where a host shape follows, keep the escape — that is the
        //    position a GFM email autolink-literal occupies, so un-escaping
        //    there would re-emit prose that *appears* to invite the autolink,
        //    mirroring the chain's conservative posture for `\[`/`\_`.
        //    (CommonMark un-escapes `\@`→`@` at parse time and the autolink
        //    forms from the bare `@` regardless, so the escape is cosmetic at
        //    parser level; the point is to strip escape noise only where it is
        //    unambiguously safe.)
        //    A pair at a time: in `\\@` the backslash is text.
        s = s.replace(since162() ? /\\[\s\S]/g : /\\@/g, (match, offset) =>
          match !== "\\@" || HOST_AFTER_AT.test(s.slice(offset + match.length)) ? match : "@",
        );

        // 6. What the rest of the block shows to be harmless: `escape-noise.ts`.
        s = freeNoise(s, node, state, info, activeNoise, shielded);

        // 7. `[[Note]]`: the same module.
        if (since161()) {
          const defined = (label: string): boolean => {
            const source = math.restore(label);
            // In a table cell the bar is escaped for the table, not for the label.
            return isDefined(source) || isDefined(source.replaceAll("\\|", "|"));
          };
          s = freeDoubleBrackets(s, node, state, info, activeNoise, defined, !since162());
          // 8. `[[logo@2x.png]]`: `bracket-names.ts`.
          if (since162()) s = freeNames(s, math.restore, defined);
        }

        if (pmdMarks) s = keepPmdMarks(s, parent, state, info);
        return math.restore(s);
      },
      // A `$$` block keeps the layout it was read with. Text that could not be
      // read back that way is written as a ```math fence instead.
      code(node, parent, state, info) {
        const shape = node.data?.mathFence;
        const source = shape && mathBlockSource(node.value, shape);
        return source ?? defaultHandlers.code(node, parent, state, info);
      },
    },
  })
  .freeze();

/** A text node's Markdown, with the `.pmd` marks around it, and no others, still marks. */
function keepPmdMarks(s: string, parent: Parents | undefined, state: State, info: Info): string {
  const out = escapePmdMarks(s, info.before, state.stack.includes("headingAtx"));
  const next = parent?.children[(state.indexStack.at(-1) ?? 0) + 1];
  return isInlineDirective(next as PhrasingContent | undefined) ? spellBeforeDirective(out) : out;
}

/** `freeTildes`, but to a `.pmd` reader `~x~` is struck text, so there they all stay. */
function looseTildes(s: string, node: Text, info: Info): string {
  if (pmdMarks) return s;
  return freeTildes(s, info, since162() && activeNoise.facts.get(node)?.strikes === true);
}

/** A link that `<...>` cannot hold, as `looseAddress` says to write it. */
function linkForm(
  node: Link,
  parent: Parents | undefined,
  state: State,
): "bare" | "full" | undefined {
  if (!since162()) return undefined;
  // Nothing can be escaped in `<...>`, so a bare bar there would end a table's cell.
  if (state.stack.includes("tableCell") && /(?<!\\)\|/.test(node.url)) return "full";
  return looseAddress(node, parent);
}

/**
 * A picture's alt text with its formulas verbatim, as in any other text: the reader
 * takes them so, and every backslash in one doubled on every save.
 */
function withAltMath<N extends Image | ImageReference>(
  write: ((node: N, parent: Parents | undefined, state: State, info: Info) => string) & {
    peek: () => string;
  },
) {
  const handle = (node: N, parent: Parents | undefined, state: State, info: Info): string => {
    // A `.pmd` has no formulas.
    if (!since162() || pmdMarks || !node.alt) return write(node, parent, state, info);
    const inCell = state.stack.includes("tableCell");
    const place = { inCell, startsBlock: false, startsLine: false, endsLine: false };
    const beside = "url" in node ? `${node.url}${node.title}` : `${node.label}`;
    const math = shield(node.alt, place, undefined, beside);
    return math.restore(write({ ...node, alt: math.text }, parent, state, info));
  };
  return Object.assign(handle, { peek: write.peek });
}

/**
 * Serialize an mdast Root tree to markdown using the project's configured
 * serializer. Exposed for tests and any future code path that has an mdast
 * tree but no Y.Doc. It changes the tree (`plainNames`), not what the tree says. Reuses the frozen `mdStringifier`; the per-tree ref-def
 * set is published to `activeRefDefs` before stringify (definition labels and
 * the labels of text nodes both go through `normalizeLabel`). `whole: false` says the
 * tree is a piece of a file, whose definitions it cannot see.
 */
export function serializeMdast(tree: Root, { math = true, whole = true } = {}): string {
  if (writer === "1.2.1") math = false;
  if (since162() && !pmdMarks) plainNames(tree);
  // Undone in the reverse order.
  const undo: (() => void)[] = [];
  if (isNow()) {
    undo.unshift(spaceLostBreaks(tree, pmdMarks));
    if (!pmdMarks) undo.unshift(plainCalloutLine(tree));
  }
  try {
    activeNoise =
      writer === "1.2.1" ? { ...NO_NOISE_CONTEXT, definitions: false } : noiseContext(tree, whole);
    activeRefDefs = treeRefDefs(tree);
    activeDollars = math ? crossNodeDollars(tree) : new Map();
    shield = math ? shieldMath : (text) => ({ text, restore: (s) => s });
    // Last: what reads the tree above looks for `html` nodes.
    if (isNow()) undo.unshift(keepLineStarts(tree, pmdMarks));
    return settleMaybeBlocks(mdStringifier.stringify(tree));
  } finally {
    for (const step of undo) step();
  }
}

/** Is this label, as it stands in the source, defined in the tree or the file being loaded? */
function isDefined(label: string): boolean {
  const target = normalizeLabel(label);
  return activeRefDefs.has(target) || fileRefDefs.has(target);
}

/**
 * A definition's labels: as its file spells it, and as it will be written. `[a\_b]:`
 * is written `[a_b]:`, and labels are compared by their source, so a text `[a_b]`
 * that was none before becomes a link to it.
 */
function definedAs({ identifier, label }: Association): string[] {
  if (!since161() || label == null) return [identifier];
  return [identifier, label.replace(/[[\]]|\\(?=[!-/:-@[-`{-~])/g, "\\$&")];
}

/** The labels this tree defines, normalized, a footnote's with its `^`. */
function treeRefDefs(tree: Root): Set<string> {
  const labels = new Set<string>();
  visit(tree, (node) => {
    if (node.type === "definition") {
      for (const label of definedAs(node)) labels.add(normalizeLabel(label));
    }
    if (node.type === "footnoteDefinition" && writer !== "1.2.1") {
      for (const label of definedAs(node)) labels.add(normalizeLabel(`^${label}`));
    }
  });
  // Reference and footnote definitions do NOT reach a Y.Doc-derived tree as
  // `definition` nodes: they are raw-carrier paragraphs (#981 / ADR-042)
  // re-emitted as `{ type: "html", value: "[label]: https://…" }`, so the visit
  // above finds nothing and rule 1 un-escapes a `\[label]` whose definition is
  // still live in the same file — turning it into a shortcut reference LINK
  // (#1753). The corrupt output is a stable fixed point, so an idempotency-only
  // suite is green on it. The `definition` visit stays: a tree built by
  // `appendMdast` from pasted markdown can still carry real definition nodes.
  visit(tree, "html", (node) => {
    for (const m of node.value.matchAll(RAW_REF_DEFS[writer])) labels.add(normalizeLabel(m[1]));
  });
  return labels;
}

/**
 * Serialize a single block-level MDAST node to its verbatim markdown source.
 * Used by the raw-construct passthrough path (#981): constructs Tandem has no
 * first-class editor node for (footnote/reference definitions, etc.) are stored
 * as their literal markdown text and re-emitted as an mdast `html` node, which
 * `remark-stringify` writes verbatim (bypassing the custom `text` escaper). The
 * block node is wrapped in a `root` directly. `trimEnd()` strips the trailing
 * newline the serializer appends so no stray `\n` enters the paragraph's
 * Y.XmlText (which would desync flat offsets).
 */
export function serializeMdastBlock(node: RootContent): string {
  return serializeMdast({ type: "root", children: [node] }, { whole: false }).trimEnd();
}

/**
 * Serialize a single inline/phrasing MDAST node (footnoteReference,
 * linkReference, imageReference, inline image, etc.) to its markdown source.
 * Phrasing nodes are not valid root children, so they are wrapped in a
 * `paragraph`. The result is the gfm-canonical form for the node's
 * `referenceType` (full `[t][ref]`, collapsed `[ref][]`, shortcut `[ref]`).
 */
export function serializeMdastInline(node: PhrasingContent): string {
  return serializeMdast(
    { type: "root", children: [{ type: "paragraph", children: [node] }] },
    { whole: false },
  ).trim();
}
