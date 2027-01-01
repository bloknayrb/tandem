import type { Nodes, Parents, Root } from "mdast";
import type { Info, State, Unsafe } from "mdast-util-to-markdown";
import { visit } from "unist-util-visit";
import { looseAddress } from "./bracket-names.js";

/**
 * Backslashes `mdast-util-to-markdown` adds that change nothing: `Alt+\[`,
 * `\#123`, `a\&b`, `2 \* 3`. It decides from the characters on each side, so it
 * escapes whatever could start a construct; what is freed here is freed only
 * where the rest of the block shows that no construct can form. When in doubt
 * the backslash stays: it reads the same, and a freed character that was needed
 * turns text into a link or emphasis for good.
 */

/** What stands around one text node in its block. */
interface TextFacts {
  /** A later node holds a `]` that a bare `[` here could pair with. */
  closesLater: boolean;
  /** A later `]` is followed by `(` or `:`, which make a link or a definition. */
  linksLater: boolean;
  /**
   * The two characters the next node in the block starts with, when that is text or
   * raw source. The library's `info.after` says `<` for every raw node, `[a]` too.
   */
  next: string;
  /** A footnote mark (`[^1]`) stands right before it, or right after. */
  afterMark: boolean;
  beforeMark: boolean;
  /** `_` runs in the whole block that could open or close emphasis. */
  underscores: number;
  /** The same for `*`, those that emphasis and strong are written with included. */
  asterisks: number;
  /** Two single `~` in the block strike out what is between them: GFM needs no `~~`. */
  strikes: boolean;
  /** First text of a list item with no box of its own: `[x] ` here would be one. */
  startsItem: boolean;
}

/** What `freeNoise` needs to know about the tree being written. */
export interface NoiseContext {
  facts: ReadonlyMap<Nodes, TextFacts>;
  /** The file may hold a link or footnote definition, so any `[label]` may be a link. */
  definitions: boolean;
}

export const NO_NOISE_CONTEXT: NoiseContext = { facts: new Map(), definitions: true };

/** Is every bracket in this raw source paired within it, so that none reaches a `[` before it? */
function bracketsPaired(source: string): boolean {
  let depth = 0;
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\\") i++;
    else if (source[i] === "[") depth++;
    else if (source[i] === "]" && --depth < 0) return false;
  }
  return depth === 0;
}

function count(source: string, runs: RegExp): number {
  return source.match(runs)?.length ?? 0;
}

/**
 * Read the tree once before it is written. `whole` is false for a piece of a
 * file, whose definitions are out of sight.
 */
export function noiseContext(tree: Root, whole: boolean): NoiseContext {
  const facts = new Map<Nodes, TextFacts>();
  let definitions = !whole;
  const itemStarts = new Set<Nodes>();
  visit(tree, (node) => {
    if (node.type === "definition" || node.type === "footnoteDefinition") definitions = true;
    if (node.type === "html") {
      const open = node.value.indexOf("[");
      if (open !== -1 && node.value.includes("]:", open)) definitions = true;
    }
    if (node.type === "listItem" && node.checked == null) {
      // A definition above it is raw text, which the reader takes out of the way.
      const first = node.children.find((child) => child.type !== "html");
      if (first?.type === "paragraph" && first.children[0]) itemStarts.add(first.children[0]);
    }
    if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
      addBlockFacts(node, itemStarts, facts);
    }
  });
  return { facts, definitions };
}

function addBlockFacts(block: Nodes, itemStarts: Set<Nodes>, facts: Map<Nodes, TextFacts>): void {
  const leaves: { node: Nodes; value: string; inLink: boolean; mail?: boolean }[] = [];
  /** An address written as typed, with no mark between it and the text beside it. */
  const bare = new Set<Nodes | undefined>();
  let marks = 0;
  const walk = (node: Nodes, inLink: boolean, parent?: Parents): void => {
    if (node.type === "emphasis" || node.type === "strong") marks++;
    if (node.type === "link" && node.url.startsWith("mailto:")) {
      if (looseAddress(node, parent) === "bare") bare.add(node).add(node.children[0]);
      leaves.push({ node, value: "", inLink, mail: true });
    }
    if ("children" in node) {
      for (const child of node.children) walk(child, inLink || node.type === "link", node);
    } else if (node.type === "text" || node.type === "html") {
      leaves.push({ node, value: node.value, inLink });
    } else {
      leaves.push({ node, value: "", inLink });
    }
  };
  walk(block, false);
  // The separator keeps runs in neighbouring nodes apart, which counts too many
  // rather than too few.
  const all = leaves.map((l) => l.value).join("\0");
  const underscores = count(all, /(?<!\w)_+|(?<=[^\W_])_+(?!\w)/g);
  const asterisks = count(all, /\*+/g) + marks;
  const strikes = singleTildesPair(
    leaves
      .map(({ node, value }, i) =>
        i === 0 || bare.has(node) || bare.has(leaves[i - 1].node) ? value : `\0${value}`,
      )
      .join(""),
  );
  let closesLater = false;
  let linksLater = false;
  let next = "";
  for (let i = leaves.length - 1; i >= 0; i--) {
    const { node, value, inLink, mail } = leaves[i];
    // A bare address is no link after an open `[`.
    if (mail) closesLater = linksLater = true;
    if (node.type === "text") {
      const startsItem = itemStarts.has(node);
      facts.set(node, {
        closesLater,
        linksLater,
        next: next.slice(0, 2),
        afterMark: isFootnoteMark(leaves[i - 1]?.node),
        beforeMark: isFootnoteMark(leaves[i + 1]?.node),
        underscores,
        asterisks,
        strikes,
        startsItem,
      });
    }
    // A link's own brackets pair up: whatever its text holds stays inside them.
    if (!inLink && !(node.type === "html" && bracketsPaired(value)) && value.includes("]")) {
      closesLater = true;
      if (/\]\\?:/.test(value) || (node.type === "html" && value.includes("]("))) linksLater = true;
      if (value.endsWith("]") && /^[(:]/.test(next)) linksLater = true;
    }
    next = value;
  }
}

/** A footnote's mark, which the document holds as raw source. */
function isFootnoteMark(node: Nodes | undefined): boolean {
  return (
    node?.type === "footnoteReference" ||
    (node?.type === "html" && /^\[\^[^[\]]+\]$/.test(node.value))
  );
}

/**
 * Would a lone `~` in `text` open a strikethrough that a later one closes? Each is
 * judged by its neighbors as GFM does, so `~5 to ~6` strikes nothing. A `\0` stands
 * where another node begins, which is written with a `*`, a `[` or the like.
 */
function singleTildesPair(text: string): boolean {
  let opened = false;
  for (const { index, 0: run } of text.matchAll(/~+/g)) {
    if (run.length > 1) continue;
    const before = text[index - 1];
    const after = text[index + 1];
    if (opened && flanks(before, after)) return true;
    opened ||= flanks(after, before);
  }
  return false;
}

/** Can a `~` with `inner` on the side of the struck text, and `outer` on the other, be its edge? */
function flanks(inner: string | undefined, outer: string | undefined): boolean {
  if (inner === undefined || /\s/.test(inner)) return false;
  return !isPunctuation(inner) || !outer || /\s/.test(outer) || isPunctuation(outer);
}

const isPunctuation = (char: string): boolean => char === "\0" || /[\p{P}\p{S}]/u.test(char);

/** `s` without the backslash before a `~` that no other touches, unless two single ones pair up. */
export function freeTildes(s: string, info: Info, strikes: boolean): string {
  if (strikes) return s;
  return s.replace(/\\~/g, (match, at: number) => {
    const end = at + match.length;
    const after = end === s.length ? info.after : s.slice(end);
    const before = at === 0 ? info.before : s.slice(0, at);
    return /^\\?~/.test(after) || before.endsWith("~") ? match : "~";
  });
}

/** Does this text, still escaped, begin with what would be a live task box if it were not? */
export function opensTaskBox(escaped: string, facts: TextFacts | undefined): boolean {
  return facts?.startsItem === true && /^\\\[(?:[xX]|\s+)\]/.test(escaped);
}

/**
 * Does this text come right after what may be a reference? In `[a]\[b]` a bare
 * second bracket makes `[a][b]`, which is no link when only `[a]` is defined.
 */
export function followsReference(info: Info, context: NoiseContext): boolean {
  return info.before === "]" && context.definitions;
}

/**
 * `escaped` (from `state.safe`) without the backslashes that change nothing.
 * `source` is the text node's own text; `shielded` says formulas were taken out
 * of `escaped`, so that a bracket may be missing from it.
 */
export function freeNoise(
  escaped: string,
  node: Nodes,
  state: State,
  info: Info,
  context: NoiseContext,
  shielded: boolean,
): string {
  const facts = context.facts.get(node);
  if (!facts || !escaped.includes("\\")) return escaped;
  let s = escaped;

  // A bare `[` inside a link's own text would take the `]` that ends it.
  if (s.includes("\\[") && !state.stack.includes("label")) {
    s = freeBrackets(s, info, facts, context, shielded);
  }

  // Between two spaces neither can open or close anything. The first on a line
  // may be a bullet or a rule.
  s = s.replace(/(?<=[^\s][ \t])\\([*_])(?=[ \t])/g, "$1");

  // The only run in its block has no partner. At the start of a line it may be
  // a bullet or a rule instead.
  if (facts.underscores === 1) s = freeRun(s, "_", info);
  if (facts.asterisks === 1) s = freeRun(s, "*", info);
  return s;
}

function freeBrackets(
  s: string,
  info: Info,
  facts: TextFacts,
  context: NoiseContext,
  shielded: boolean,
): string {
  // A formula taken out of `s` may hold either, so assume the last thing in it does.
  const lastClose = shielded ? s.length : s.lastIndexOf("]");
  const lastColon = shielded ? s.length : Math.max(s.lastIndexOf("]:"), s.lastIndexOf("]\\:"));
  const joinsNext = s.endsWith("]") && /[(:]/.test(info.after.slice(0, 1) + facts.next.slice(0, 1));
  const mayLink = context.definitions || facts.linksLater || joinsNext;
  return s.replace(/\\([\s\S])/g, (pair, char: string, at: number) => {
    if (char !== "[") return pair;
    if (at === 0 && followsReference(info, context)) return pair;
    if (lastClose < at && !facts.closesLater) return "[";
    if (mayLink || lastColon > at) return pair;
    return at === 0 && opensTaskBox(s, facts) ? pair : "[";
  });
}

/**
 * `[[Note]]` and `![[picture.png]]` without the backslashes `s` has in them. To
 * Markdown they are plain text, and to Obsidian and other note apps a link and a
 * picture, which one backslash breaks. The last step: what it judges is the label
 * as it will stand in the file.
 *
 * Safe wherever it applies, because a label can hold no bare bracket: the outer
 * pair can only be the text of a link, which needs `(` or `[label]` right after it, and
 * the inner pair, with a `]` after it, is a link only if its label is defined. A
 * footnote mark or another `[[` after it is no such label. Before it, a `[a]` may be a
 * reference that any bare bracket would undo, but a footnote mark is not. (1.6.1 kept
 * the backslash in both places: `asIn161`.)
 */
export function freeDoubleBrackets(
  s: string,
  node: Nodes,
  state: State,
  info: Info,
  context: NoiseContext,
  isDefined: (label: string) => boolean,
  asIn161: boolean,
): string {
  if (!s.includes("\\[") || state.stack.includes("label")) return s;
  const { next = "", afterMark = false, beforeMark = false } = context.facts.get(node) ?? {};
  const takesLabel = asIn161
    ? /[([]/.test(info.after.slice(0, 1) + next.slice(0, 1))
    : !beforeMark && (/^[([]/.test(info.after) || /^(?:\(|\[(?!\[))/.test(next));
  const pairs = asIn161 ? DOUBLE_BRACKETS_161 : DOUBLE_BRACKETS;
  // A pair at a time, so that `C:\\[[a]]` keeps the backslash that is text.
  return s.replace(pairs, (match, label: string | undefined, at: number) => {
    if (label === undefined) return match;
    if (at === 0 && !(afterMark && !asIn161) && followsReference(info, context)) return match;
    if (at + match.length === s.length && takesLabel) return match;
    return isDefined(label) ? match : `[[${label}]]`;
  });
}

const DOUBLE_BRACKETS = /\\\[\\?\[((?:\\[^\n[\]]|[^\\[\]\n`])+)\]\](?!\(|\[(?![[^]))|\\[\s\S]/g;
const DOUBLE_BRACKETS_161 = /\\\[\\?\[((?:\\[^\n[\]]|[^\\[\]\n`])+)\]\](?![([])|\\[\s\S]/g;

function freeRun(s: string, char: "_" | "*", info: Info): string {
  const run = char === "_" ? /(?<!\\)(?:\\_)+(?!\w)|(?<![\w\\])(?:\\_)+/g : /(?<!\\)(?:\\\*)+/g;
  return s.replace(run, (match, at: number) => {
    const line = s.slice(s.lastIndexOf("\n", at) + 1, at);
    const startsLine = line.trim() === "" && (line.length < at || !/\S/.test(info.before));
    if (startsLine && (char === "*" || match.length >= 6)) return match;
    return match.replaceAll("\\", "");
  });
}

/**
 * The library's table of characters to escape, with three rules narrowed to what
 * CommonMark reads:
 * - `&` starts a character reference only as `&name;`, `&#1;` or `&#x1;`. One
 *   that runs to the end of the text may go on in the next node.
 * - `#` starts a heading only as one to six of them before a space, a tab or the
 *   end of the line.
 * - `=` underlines a heading only when the rest of its line is `=` and blanks, so
 *   `==marked== text` is written as typed. Where the text ends first, the next
 *   node may go on with either; `<` is what the library says for a raw one.
 *   Versions up to 1.6.0 escaped every one that starts a line (`everyEquals`).
 *
 * Every `after` also becomes a lookahead. The library's own form takes the
 * character in, so of two lines starting alike (`\+` over `\+ x`) the second
 * lost its backslash and came back as a bullet.
 */
export function narrowUnsafe(unsafe: Unsafe[], everyEquals = false): Unsafe[] {
  return unsafe.map((pattern) => {
    if (everyEquals && pattern.character === "=") return pattern;
    let narrowed = NARROWED.get(pattern);
    if (!narrowed) {
      let { after } = pattern;
      if (pattern.character === "&") {
        after = "#?[A-Za-z0-9]+;|#?[A-Za-z0-9]*$";
      } else if (pattern.character === "#" && pattern.atBreak) {
        after = "#{0,5}(?:[ \\t\\r\\n]|$)";
      } else if (pattern.character === "=" && pattern.atBreak) {
        after = "=*[ \\t]*(?:[\\r\\n]|<?$)";
      }
      // `_compiled` is the library's cache of the pattern it was made from.
      narrowed = after ? { ...pattern, after: `(?=${after})`, _compiled: undefined } : pattern;
      NARROWED.set(pattern, narrowed);
    }
    return narrowed;
  });
}

const NARROWED = new WeakMap<Unsafe, Unsafe>();
