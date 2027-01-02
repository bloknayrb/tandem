import type { Node as PmNode } from "@tiptap/pm/model";
import { RAW_MARKDOWN_MARK } from "../../../shared/constants";
import { crossBasename } from "../../../shared/cross-basename";
import type { PictureTarget } from "../../../shared/note-pictures";
import { unescapeString } from "../../../shared/pmd/entities";
import { scanRawRun } from "../../../shared/pmd/view";
import { scanPictureEmbeds } from "../../../shared/wikilink";
import type { SourceItem } from "./drawn-source";
import { inPlainText } from "./wikilink-items";

/**
 * Where a Markdown document's pictures are, in every form one is loaded as: a
 * picture node, `![a](x.png)` kept as written (in a line, or with an address no
 * node may hold), and `![[x.png]]`, which is plain text.
 */
export interface PictureItem extends SourceItem {
  /** What the server is asked for; or the address leads to the web, or holds the picture itself. */
  target: PictureTarget | "web" | "inside";
  /** What it is called when it has no words: its file's name, or the web's for it. */
  name: string;
  alt: string;
  /** The size written beside it, in pixels. */
  w?: number;
  h?: number;
}

/** What is shown, read from the words a picture is written with. */
export type Words = Pick<PictureItem, "alt" | "w" | "h">;

const SIZE = /^\s*(\d{1,4})(?:x(\d{1,4}))?\s*$/;

/**
 * As Obsidian reads them: `words|300` or `words|300x200`. Without a bar a number is the
 * picture's words, `![1](step-1.png)`, unless a bar stood before it: `![[a.png|300]]`.
 */
export function readWords(text: string, isAfterBar = false): Words {
  const cut = text.lastIndexOf("|");
  if (cut < 0 && !isAfterBar) return { alt: text.trim() };
  const size = SIZE.exec(text.slice(cut + 1));
  if (!size || Number(size[1]) === 0 || Number(size[2] ?? 1) === 0) return { alt: text.trim() };
  const alt = text.slice(0, Math.max(cut, 0)).trim();
  return { alt, w: Number(size[1]), ...(size[2] ? { h: Number(size[2]) } : {}) };
}

/** Where an address leads. `//host/x` is a web address without its scheme. */
export function targetOf(url: string): PictureItem["target"] {
  if (/^\s*data:/i.test(url)) return "inside";
  return /^\s*(?:(?:https?|ftp):|\/\/)/i.test(url) ? "web" : { form: "path", text: url };
}

/** What the file at an address is called. Nothing for one that is its own address. */
export function nameOf(url: string): string {
  if (targetOf(url) === "inside") return "";
  const plain = url.trim().split(/[?#]/, 1)[0].replace(/\/+$/, "");
  return crossBasename(plain);
}

type Found = Omit<PictureItem, "marks">;

/** The pictures in Markdown kept as written; all of it must be one when `whole`. */
function inRaw(text: string, whole: boolean): Found[] {
  const found: Found[] = [];
  for (const part of scanRawRun(text)) {
    if (part.kind !== "image") continue;
    const { from, to } = part.at;
    if (whole && (text.slice(0, from).trim() !== "" || text.slice(to).trim() !== "")) return [];
    const target = targetOf(part.url);
    // Never loaded as text: a picture in its address is a node, or is left out.
    if (target === "inside") continue;
    const words = readWords(unescapeString(text.slice(part.alt.from, part.alt.to)));
    found.push({
      from,
      to,
      source: text.slice(from, to),
      target,
      name: nameOf(part.url),
      ...words,
    });
  }
  return found;
}

const NONE: readonly PictureItem[] = [];
const blockCache = new WeakMap<PmNode, readonly PictureItem[]>();

/** The pictures in one textblock, positions counted from its content's start. */
function blockPictures(block: PmNode): readonly PictureItem[] {
  const cached = blockCache.get(block);
  if (cached) return cached;
  const found: PictureItem[] = [];
  if (block.attrs.markdownRaw) {
    if (!block.attrs.markdownFrontmatter) {
      for (const it of inRaw(block.textContent, true)) found.push({ ...it, marks: [] });
    }
  } else {
    block.forEach((child, offset) => {
      if (!child.text?.includes("![")) return;
      if (!child.marks.some((m) => m.type.name === RAW_MARKDOWN_MARK)) return;
      // The mark's own look, and its hiding, are for source.
      const marks = child.marks.filter((m) => m.type.name !== RAW_MARKDOWN_MARK);
      for (const it of inRaw(child.text, false)) {
        found.push({ ...it, from: offset + it.from, to: offset + it.to, marks });
      }
    });
    for (const { from, to, target, words } of inPlainText(block, scanPictureEmbeds)) {
      const marks = block.nodeAt(from)?.marks ?? [];
      const source = block.textBetween(from, to);
      found.push({
        from,
        to,
        source,
        target: { form: "name", text: target },
        name: crossBasename(target),
        ...readWords(words, true),
        marks,
      });
    }
  }
  found.sort((a, b) => a.from - b.from);
  const items = found.length > 0 ? found : NONE;
  blockCache.set(block, items);
  return items;
}

const docCache = new WeakMap<PmNode, readonly PictureItem[]>();

/** Every picture of `doc`, in order. */
export function pictureItems(doc: PmNode): readonly PictureItem[] {
  const cached = docCache.get(doc);
  if (cached) return cached;
  const items: PictureItem[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "image") {
      const url = String(node.attrs.src ?? "");
      const target = targetOf(url);
      const words = readWords(String(node.attrs.alt ?? ""));
      items.push({
        from: pos,
        to: pos + 1,
        source: url,
        isNode: true,
        target,
        name: nameOf(url),
        ...words,
        marks: [],
      });
      return false;
    }
    if (!node.isTextblock) return true;
    if (!node.type.spec.code && !node.attrs.markdownHtml) {
      const at = pos + 1;
      for (const it of blockPictures(node)) {
        items.push({ ...it, from: at + it.from, to: at + it.to });
      }
    }
    return false;
  });
  docCache.set(doc, items);
  return items;
}

const insideCache = new WeakMap<readonly PictureItem[], readonly PictureItem[]>();

/** Those that are in their own address, which every kind of document can show. */
export function picturesInside(doc: PmNode): readonly PictureItem[] {
  const all = pictureItems(doc);
  const inside = insideCache.get(all) ?? all.filter((it) => it.target === "inside");
  insideCache.set(all, inside);
  return inside;
}
