import type { ChangeKind, CopyPages, PictureReason, PreparedCopy } from "../../shared/pmd/copy.js";
import { fromFile } from "./pmd-pages-problem.js";

/**
 * What the window says about a prepared `.pmd` copy, in whole sentences. The
 * names in them (pictures, front matter fields) come from the user's document,
 * which may be anyone's, so they go through `fromFile`. For the window only:
 * never log them or put them in a toast.
 */

type Report = PreparedCopy["report"];

const n = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;

const is = (count: number) => (count === 1 ? "is" : "are");
const was = (count: number) => (count === 1 ? "was" : "were");

/** In the order the window lists them. */
const CHANGES: Record<ChangeKind, (count: number) => string> = {
  "link-file": (c) =>
    `${n(c, "link")} that a .pmd can't hold, such as a link to another file, ${is(c)} now plain text.`,
  "link-heading": (c) =>
    `${n(c, "link")} to ${c === 1 ? "a heading" : "headings"} this document doesn't have ${is(c)} now plain text.`,
  mark: (c) =>
    `Bold, italics, strikethrough, or code formatting was taken off in ${n(c, "place")} where a .pmd can't hold it.`,
  "editor-mark": (c) =>
    `Underline, highlight, superscript, or subscript was taken off in ${n(c, "place")}.`,
  "merged-cell": (c) =>
    `${n(c, "merged table cell")} ${is(c)} now ${c === 1 ? "a single cell" : "single cells"}. The text is still there.`,
  footnote: (c) => `${n(c, "footnote")} ${is(c)} now in a numbered list at the end.`,
  alert: (c) =>
    `${n(c, "callout")} ${is(c)} now ${c === 1 ? "a quote" : "quotes"} with a bold label.`,
  math: (c) => `${n(c, "formula")} ${is(c)} shown as typed, not drawn.`,
  html: (c) => `${n(c, "HTML tag")} ${was(c)} left out. The text inside is still there.`,
  "html-hidden": (c) =>
    `${n(c, "part")} of the page's own code (script, style, or template) ${was(c)} left out with everything inside.`,
  "html-comment": (c) => `${n(c, "hidden HTML comment")} ${was(c)} left out.`,
  "picture-title": (c) =>
    `The words that appear when you point at a picture were left out for ${n(c, "picture")}.`,
  "front-matter-as-code": () =>
    "The front matter couldn't be read as fields, so it is now a code block at the top.",
  break: (c) => `${n(c, "line break")} in a heading or a table cell ${is(c)} now a space.`,
  character: (c) => `${n(c, "character")} that no page can show ${was(c)} left out or replaced.`,
};

const MAX_FIELDS = 6;
const MAX_NAME = 80;

/** What the copy changes or leaves out, pictures apart. */
export function changeSentences({ changes, properties }: Report): string[] {
  const out = (Object.keys(CHANGES) as ChangeKind[]).flatMap((kind) => {
    const count = changes[kind] ?? 0;
    return count > 0 ? [CHANGES[kind](count)] : [];
  });
  if (properties.length > 0) {
    const more = properties.length - MAX_FIELDS;
    const names = properties
      .slice(0, MAX_FIELDS)
      .map((p) => fromFile(p, MAX_NAME))
      .join(", ");
    out.push(
      `Front matter with no place in a .pmd was left out: ${names}${more > 0 ? `, and ${more} more` : ""}.`,
    );
  }
  return out;
}

const LEFT: Record<PictureReason, string> = {
  web: "On the web, so it is now a link. Tandem doesn't download pictures.",
  data: "Written into the document itself, which Tandem can't copy yet.",
  missing: "Not found.",
  outside: "Outside the document's folder, or in a hidden one.",
  format: "Neither PNG nor JPEG.",
  turned:
    "A photo turned by the camera, which would lie on its side. Save it again the right way up.",
  unreadable: "Tandem couldn't read it.",
  "too-large": "Too large.",
  "too-many": "Past the 200 pictures one copy can take.",
  time: "Reading it took too long.",
  folder: "The document is in a home folder or at the top of a drive. Give it a folder of its own.",
  "no-folder": "This document isn't open from a folder, so Tandem can't look for it.",
  off: "Left out by you.",
};

export interface PictureLine {
  name: string;
  note: string;
}

/**
 * Every picture file that is in the copy, with its size there. The whole name,
 * however long: it is what tells the user which of their files goes along.
 */
export function includedPictures({ included }: PreparedCopy): PictureLine[] {
  return included.map(({ file, bytes }) => ({
    name: fromFile(file, Number.POSITIVE_INFINITY),
    note: size(bytes),
  }));
}

/** More lines than this would only slow the window down. */
const MAX_LEFT = 200;

/** Every picture that is not, by its address, and why. */
export function leftPictures({ pictures }: Report): PictureLine[] {
  const lines = pictures.left.slice(0, MAX_LEFT).map(({ url, reason }) => ({
    name: fromFile(readable(url), MAX_ADDRESS),
    note: LEFT[reason],
  }));
  const more = pictures.left.length - lines.length;
  return more > 0 ? [...lines, { name: `And ${more.toLocaleString()} more.`, note: "" }] : lines;
}

const MAX_ADDRESS = 200;

/** An address without its percent signs, or as written when they stand for nothing. */
function readable(url: string): string {
  try {
    return decodeURI(url);
  } catch {
    return url;
  }
}

/** How the copy lays out, and what of it won't show. */
export function pagesSentences(pages: CopyPages, boxes: number): string[] {
  if ("count" in pages) {
    const { count, wideTables, wideLines } = pages;
    const out = [`${n(count, "page")}.`];
    if (wideTables > 0) {
      out.push(
        `${n(wideTables, "table")} ${is(wideTables)} too wide for the page. ${RUNS_OUT(wideTables)}`,
      );
    }
    if (wideLines > 0) {
      out.push(
        `Code or unbroken text is too wide for its space in ${n(wideLines, "place")}. ${RUNS_OUT(1)}`,
      );
    }
    if (boxes > 0) {
      out.push(
        `${n(boxes, "character")} ${boxes === 1 ? "shows as a box" : "show as boxes"} on the pages, because the copy's fonts don't have ${boxes === 1 ? "it" : "them"}. The words are in the file.`,
      );
    }
    return out;
  }
  switch (pages.problem) {
    case "characters":
      return [
        "This copy will have no pages to show, because Tandem can't lay out some of its characters or its writing system yet. All of the words are in the file, and you can edit it.",
      ];
    case "other":
      return [
        "This copy will have no pages to show yet. All of the words are in the file, and its Pages view says what stops them.",
      ];
    case "not-checked":
      return [
        "Tandem couldn't check the pages just now. The Pages view will show them, if it can.",
      ];
  }
}

const RUNS_OUT = (count: number) =>
  `${count === 1 ? "It runs" : "They run"} into the margin and may be cut off.`;

function size(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024)).toLocaleString()} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
