/**
 * What a Markdown document loses or changes on its way into a new `.pmd`,
 * counted for the window that offers the copy. Counts and fixed kinds only,
 * apart from `properties` and `pictures`, which name the user's own things to
 * the user: neither is ever logged.
 */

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
  /** A line break in a table cell or a heading, now a space. */
  | "break"
  /** Characters no page can show (control, private-use, unassigned), or that hide text (SPEC 4). */
  | "character";

/** Why a picture is not in the copy. The caller that reads files has reasons of its own. */
export type PictureReason = "web" | "data" | "missing" | (string & {});

export interface CopyReport {
  title: string;
  changes: Partial<Record<ChangeKind, number>>;
  /** Names of the front matter properties a `.pmd` has no place for. */
  properties: string[];
  /** Characters none of the fonts packed can draw, so the pages show a box for each. */
  boxes: number;
  pictures: { packed: number; left: { url: string; reason: PictureReason }[] };
}

export function newReport(): CopyReport {
  return { title: "", changes: {}, properties: [], boxes: 0, pictures: { packed: 0, left: [] } };
}

export function count(report: CopyReport, kind: ChangeKind, by = 1): void {
  if (by > 0) report.changes[kind] = (report.changes[kind] ?? 0) + by;
}
