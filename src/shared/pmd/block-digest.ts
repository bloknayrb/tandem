/**
 * The identity of an editor block's text, shared by the pages worker and the
 * window (ADR-063 rule 3): a layout's runs carry the digest of the block text
 * they were matched against, and the window applies them only to a block
 * whose digest is the same now.
 *
 * Both sides describe a block in one neutral shape (`NeutralBlock`), built
 * from a `Y.XmlElement` on the server (`server/file-io/pmd-block-text.ts`)
 * and from a ProseMirror node in the window (`client/utils/pmd-runs.ts`).
 * This module imports neither yjs nor ProseMirror, so the pages worker can
 * load it.
 *
 * The two sides do not hold the same attributes for the same block:
 * ProseMirror drops undeclared attributes and fills defaults (a link mark is
 * `{href, title?}` on the server and gains `target`, `rel` and `class` in the
 * window), and once the window edits a block y-tiptap writes its full set
 * back to Y. So the canonical form keeps only what changes the text drawn:
 * - the block's type, and a heading's `level` (default 1);
 * - mark names, without the `--<hash>` suffix y-tiptap gives overlapping
 *   marks; no mark attribute (a link draws as a link whatever its `href`);
 * - text, and inline leaves by name;
 * and null, absent and default all count the same. Neighbouring text parts
 * with the same marks are merged, as ProseMirror merges its text nodes.
 *
 * `text` here is the block's own text, an inline leaf counting one character
 * (U+FFFC), so `blockOffset + 1` is a position inside the top-level block.
 * It never mixes with annotation offsets (`extractText`, which counts
 * heading prefixes and writes a hard break as `\n`). No Unicode
 * normalisation is applied: an NFD text and its NFC twin differ.
 */

import { parseAttrBlock } from "./attrs.js";
import { trimBlanks } from "./space.js";

/** A run of text with the names of its marks, or an inline leaf node. */
export type NeutralPart = { text: string; marks: readonly string[] } | { leaf: string };

export interface NeutralBlock {
  type: string;
  /** The node's attributes as either side holds them; only the allowlist is read. */
  attrs: Readonly<Record<string, unknown>>;
  parts: readonly NeutralPart[];
}

/** One merged part of a block's text, with where it starts in `text`. */
export interface BlockPart {
  from: number;
  /** Mark names, sorted; empty for a leaf. */
  marks: string[];
  /** The leaf's node name, for an inline leaf (one character of `text`). */
  leaf?: string;
}

export interface BlockText {
  type: "paragraph" | "heading";
  /** A heading's level, 1 to 6; 0 for a paragraph. */
  level: number;
  /** The block's text, each inline leaf as U+FFFC. */
  text: string;
  parts: BlockPart[];
  /** 16 hex digits. */
  digest: string;
}

/** What an inline leaf stands as in `BlockText.text`. */
export const LEAF_CHAR = "\ufffc";

/**
 * Where a heading's trailing attribute block starts (its last part, marked
 * `rawMarkdown`, holding one whole attribute block), or the text's length when it has
 * none. The server's word walk stops here, and the window draws what follows
 * with no width. A heading that is only an attribute block (`# {.cover}`) has
 * no tail: the editor shows it as text (`whole` in pmd-view.ts), so it is paired
 * as text.
 */
export function headingIdTail(block: BlockText): number {
  const last = block.parts[block.parts.length - 1];
  const tail =
    block.type === "heading" &&
    last !== undefined &&
    last.from > 0 &&
    last.leaf === undefined &&
    last.marks.includes("rawMarkdown") &&
    isAttrBlock(block.text.slice(last.from));
  return tail ? last.from : block.text.length;
}

/**
 * Whether a raw run is one whole attribute block (`{#top .title}`, `{.title}`,
 * `{}`), by the parser the editor reads it with (`readHeadingAttrs`): raw
 * source, in the editor's text, never drawn by the layout.
 */
function isAttrBlock(s: string): boolean {
  // The space before it is in the raw run too (` {#id}`).
  const t = trimBlanks(s);
  return parseAttrBlock(t, 0)?.end === t.length;
}

/** Paragraph attributes that make the block raw source, never laid-out runs. */
const RAW_BLOCK_ATTRS = ["markdownHtml", "markdownRaw", "markdownFrontmatter"] as const;

/** y-tiptap's own pattern for an overlapping mark's attribute key (`name--<8 chars>`). */
const HASHED = /^(.*)(--[a-zA-Z0-9+/=]{8})$/;

/** A mark's name as both sides agree on it. */
export function markName(key: string): string {
  return HASHED.exec(key)?.[1] ?? key;
}

/** Whether a block holds no text and no inline node (what a save drops). */
export function isEmptyBlock(block: NeutralBlock): boolean {
  return block.parts.every((p) => "text" in p && p.text === "");
}

function level(attrs: Readonly<Record<string, unknown>>): number | null {
  const v = attrs.level ?? 1;
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 6 ? v : null;
}

/**
 * The block's text and digest, or null when it is not a paragraph or heading
 * that can carry runs (a raw-source paragraph, a heading with a bad level).
 */
export function blockText(block: NeutralBlock): BlockText | null {
  let lvl = 0;
  if (block.type === "heading") {
    const l = level(block.attrs);
    if (l === null) return null;
    lvl = l;
  } else if (block.type === "paragraph") {
    if (RAW_BLOCK_ATTRS.some((a) => block.attrs[a])) return null;
  } else return null;
  const parts: BlockPart[] = [];
  let text = "";
  for (const p of block.parts) {
    if ("leaf" in p) {
      parts.push({ from: text.length, marks: [], leaf: p.leaf });
      text += LEAF_CHAR;
      continue;
    }
    if (p.text === "") continue;
    const marks = [...new Set(p.marks.map(markName))].sort();
    const last = parts[parts.length - 1];
    if (!last || last.leaf !== undefined || last.marks.join(" ") !== marks.join(" "))
      parts.push({ from: text.length, marks });
    text += p.text;
  }
  const canonical = JSON.stringify([
    block.type,
    lvl,
    text,
    parts.map((p) => [p.from, p.leaf ?? null, p.marks]),
  ]);
  return { type: block.type, level: lvl, text, parts, digest: digestOf(canonical) };
}

/**
 * A 64-bit digest of `s` (two 32-bit lanes, multiplicative mixing over UTF-16
 * units), as 16 hex digits. Not cryptographic: a collision can only misplace
 * one block's look until the next layout, and Web Crypto's hash is async.
 */
export function digestOf(s: string): string {
  let h1 = 0xdeadbeef ^ s.length;
  let h2 = 0x41c6ce57 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return hex(h2) + hex(h1);
}
