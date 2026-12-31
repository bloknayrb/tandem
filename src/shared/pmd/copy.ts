/**
 * What "Save a copy as Portable Markdown" tells its window (`POST /api/pmd/copy`):
 * what a Markdown document loses or changes on its way into a new `.pmd`.
 * Counts and fixed kinds only, apart from the title, `properties` and the
 * pictures' names, which name the user's own things to the user: none of
 * those is ever logged.
 */

export type PageSize = "letter" | "a4";

export type ChangeKind =
  /** A link to another file, or of a kind a `.pmd` cannot hold: now its text. */
  | "link-file"
  /** A link to a heading the document does not have: now its text. */
  | "link-heading"
  /** HTML tags dropped, their text kept. */
  | "html"
  /** `<script>`, `<style>`, and `<template>`, dropped with what was in them. */
  | "html-hidden"
  /** HTML comments, which showed nowhere, dropped. */
  | "html-comment"
  /** The words that show when the mouse is on a picture: not in the copy. */
  | "picture-title"
  /** A footnote, however often it is referred to: now an item in a list at the end. */
  | "footnote"
  /** `> [!NOTE]`, now a quote with a bold label. */
  | "alert"
  /** A formula, now its source. */
  | "math"
  /** Front matter that could not be read as properties, now a code block. */
  | "front-matter-as-code"
  /** A paragraph with bold, italics, or struck text a `.pmd` cannot hold there: now plain. */
  | "mark"
  /** Underlined, highlighted, raised, or lowered text, which Markdown has no way to hold: now plain. */
  | "editor-mark"
  /** A merged table cell, which neither Markdown nor a `.pmd` made from it can hold: now single cells. */
  | "merged-cell"
  /** A line break in a table cell or a heading, now a space. */
  | "break"
  /** Characters no page can show (control, private-use, unassigned), or that hide text (SPEC 4). */
  | "character";

/** Why a picture is not in the copy. */
export type PictureReason =
  /** On the web: never downloaded, now a link. */
  | "web"
  /** Written into the address itself. */
  | "data"
  | "missing"
  /** Outside the document's folder, by its address or through a link on disk, or in a hidden place. */
  | "outside"
  /** Neither PNG nor JPEG. */
  | "format"
  /** A photo its camera turned: the page engine would draw it on its side. */
  | "turned"
  /** Broken, locked by another program, or not a file. */
  | "unreadable"
  /** Too many pixels for a page, or no room left in the file. */
  | "too-large"
  | "too-many"
  /** Reading took too long. */
  | "time"
  /** The document is not in a folder of its own (a home folder, a drive's root). */
  | "folder"
  /** The user left pictures out. */
  | "off";

export interface CopyReport {
  title: string;
  changes: Partial<Record<ChangeKind, number>>;
  /** Names of the front matter properties a `.pmd` has no place for. */
  properties: string[];
  /** Characters none of the fonts packed can draw, so the pages show a box for each. */
  boxes: number;
  pictures: { packed: number; left: { url: string; reason: PictureReason }[] };
}

/** How the copy lays out: its pages, or why there are none, or why that isn't known. */
export type CopyPages =
  | {
      count: number;
      /** Tables, and other places, wider than the page: cut off at its edge. */
      wideTables: number;
      wideLines: number;
    }
  | { problem: "characters" | "other" | "not-checked" };

export interface PreparedCopy {
  /** Names this copy to `POST /api/pmd/copy/save`. */
  token: string;
  /** The name it will be saved under, unless that is taken by then. */
  fileName: string;
  report: Omit<CopyReport, "title">;
  /**
   * The picture files put in: each one's path below the document's folder, not
   * the address in the text, and its size as it stands in the copy.
   */
  included: { file: string; bytes: number }[];
  pages: CopyPages;
}

/** Why no copy was made. */
export type CopyRefusal =
  /** The file is in Tandem's own folder, which an update replaces. */
  | "installed"
  /** Nothing to put on a page. */
  | "empty"
  | "too-large"
  /** Lists or quotes nested deeper than a `.pmd` holds. */
  | "too-deep"
  | "time"
  /** A newer request took its place. */
  | "superseded"
  | "failed";

/** Why a prepared copy could not be saved. */
export type SaveRefusal =
  /** It is no longer held: too old, saved already, or a newer one took its place. */
  | "gone"
  /** The document has changed since it was made. */
  | "changed"
  /** The document is closed, so there is no folder to save beside. */
  | "closed"
  | "denied"
  | "full"
  | "no-folder"
  | "long-name"
  | "failed";

export interface SavedCopy {
  fileName: string;
  /** Null when it was saved but could not be opened. */
  documentId: string | null;
}

/** Whether a copy can be made of an open document: a scratchpad or an upload has no folder. */
export const canCopyAsPmd = (doc?: { format?: string; source?: "file" | "upload" }): boolean =>
  doc?.format === "md" && doc.source === "file";
