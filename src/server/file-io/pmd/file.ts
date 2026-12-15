/**
 * Read and write a whole PMD file: the entry points the format adapter uses.
 *
 * `loadPmd` returns the body as mdast for the editor and nothing else: the
 * other sections (meta, style, assets, layout, form, comments, signature) never
 * enter the Y.Doc and so never reach a client or a Claude-facing read.
 *
 * `savePmd` takes the file as it is on disk now and the edited body, and
 * returns the new file. Everything but the body is carried from disk; the
 * comments section has its `at`/`quote` attributes remapped; a recorded layout
 * is dropped once the body or comments change (LAYOUT 10.3: a program that
 * changes another section records the layout again or takes it out).
 */
import type { Root } from "mdast";
import { type PmdIssue, parseBody } from "./blocks.js";
import { type CommentRemapCounts, remapComments } from "./comments.js";
import {
  bodyText,
  getSection,
  type PmdConditions,
  type PmdContainer,
  type PmdContainerError,
  parseContainer,
  serializeContainer,
  withSection,
} from "./container.js";
import { type SaveBodyResult, saveBody } from "./save.js";

export type PmdNotice =
  | { kind: "layout-dropped" }
  | { kind: "signature-kept" }
  | { kind: "marks-dropped" }
  | { kind: "directive-closed"; count: number }
  | { kind: "comments-remapped"; counts: CommentRemapCounts };

export class PmdFileError extends Error {
  constructor(
    readonly detail: PmdContainerError | { code: "unsafe-on-disk"; conditions: PmdConditions },
  ) {
    super(describe(detail));
    this.name = "PmdFileError";
  }
}

function describe(d: PmdFileError["detail"]): string {
  switch (d.code) {
    case "not-pmd":
      return "This is not a Portable Markdown file: its first line is not a %PMD- header.";
    case "unsupported-version":
      return `This file is written for Portable Markdown ${d.version}; Tandem reads 0.1.`;
    case "bad-container":
      return `This Portable Markdown file's sections are not in order (line ${d.line}: ${d.reason}).`;
    case "unsafe-on-disk":
      return "This Portable Markdown file has a byte-order mark, carriage returns or no end marker, so Tandem will not overwrite it.";
  }
}

export interface LoadedPmd {
  tree: Root;
  issues: PmdIssue[];
  conditions: PmdConditions;
}

export function loadPmd(text: string): LoadedPmd {
  const parsed = parseContainer(text);
  if (!parsed.ok) throw new PmdFileError(parsed.error);
  const body = parseBody(bodyText(parsed.container));
  return {
    tree: { type: "root", children: body.blocks.map((b) => b.node) } as Root,
    issues: body.issues,
    conditions: parsed.conditions,
  };
}

/** Escape any content line that would read as a section marker (SPEC 2). */
function guardMarkers(lines: string[]): string[] {
  return lines.map((l) => (l.startsWith("%PMD:") ? `\\${l}` : l));
}

function closeDirectives(body: string): { body: string; count: number } {
  const count = parseBody(body).issues.filter((i) => i.code === "unclosed-directive").length;
  return { body: count === 0 ? body : `${body}\n${Array(count).fill(":::").join("\n")}`, count };
}

export interface SavedPmd {
  text: string;
  changed: boolean;
  notices: PmdNotice[];
}

function openForSave(diskText: string): PmdContainer {
  const parsed = parseContainer(diskText);
  if (!parsed.ok) throw new PmdFileError(parsed.error);
  const { bom, cr, unterminated } = parsed.conditions;
  if (bom || cr || unterminated)
    throw new PmdFileError({ code: "unsafe-on-disk", conditions: parsed.conditions });
  return parsed.container;
}

/** Remaps the comments section to the new body; returns whether it changed. */
function remapSection(
  container: PmdContainer,
  saved: SaveBodyResult,
  newBody: string,
  notices: PmdNotice[],
): { container: PmdContainer; changed: boolean } {
  const comments = getSection(container, "comments");
  if (!comments || !saved.changed) return { container, changed: false };
  const r = remapComments(comments.lines, saved.lineMap, saved.verbatimStarts, newBody);
  if (!r.changed) return { container, changed: false };
  notices.push({ kind: "comments-remapped", counts: r.counts });
  return { container: withSection(container, "comments", guardMarkers(r.lines)), changed: true };
}

export function savePmd(diskText: string, edited: Root): SavedPmd {
  let container = openForSave(diskText);
  const notices: PmdNotice[] = [];

  const saved = saveBody(bodyText(container), edited);
  const closed = closeDirectives(guardMarkers(saved.body.split("\n")).join("\n"));
  if (closed.count > 0) notices.push({ kind: "directive-closed", count: closed.count });
  if (saved.report.droppedMarks) notices.push({ kind: "marks-dropped" });
  container = withSection(container, "body", closed.body.split("\n"));

  const remapped = remapSection(container, saved, closed.body, notices);
  container = remapped.container;
  const commentsChanged = remapped.changed;

  const bodyChanged = saved.changed || closed.count > 0;
  if ((bodyChanged || commentsChanged) && getSection(container, "layout")) {
    container = withSection(container, "layout", null);
    notices.push({ kind: "layout-dropped" });
  }
  if (bodyChanged && getSection(container, "signature")) notices.push({ kind: "signature-kept" });

  const text = serializeContainer(container);
  return { text, changed: text !== diskText, notices };
}
