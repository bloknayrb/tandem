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
  | { kind: "tasks-as-text" }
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

/** Directives left open at the top level, which run to the end of the body. */
function openAtTop(body: string): number {
  const lines = body.split("\n");
  return parseBody(body).issues.filter(
    (i) => i.code === "unclosed-directive" && lines[i.line - 1]?.startsWith(":"),
  ).length;
}

/**
 * Close the top-level directives this edit left open (one whose closing line
 * was deleted would otherwise swallow the rest of the body). One already open
 * on disk is carried as it is, and a directive open inside a quote or list
 * item ends with its container, so neither gets a closer.
 */
function closeDirectives(body: string, diskBody: string): { body: string; count: number } {
  const count = Math.max(0, openAtTop(body) - openAtTop(diskBody));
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

/** Remaps the comments section to the new body. */
function remapSection(
  container: PmdContainer,
  saved: SaveBodyResult,
  newBody: string,
  notices: PmdNotice[],
): PmdContainer {
  const comments = getSection(container, "comments");
  if (!comments) return container;
  const r = remapComments(comments.lines, saved.lineMap, saved.verbatimStarts, newBody);
  if (!r.changed) return container;
  notices.push({ kind: "comments-remapped", counts: r.counts });
  return withSection(container, "comments", guardMarkers(r.lines));
}

export function savePmd(diskText: string, edited: Root): SavedPmd {
  let container = openForSave(diskText);
  const notices: PmdNotice[] = [];

  const diskBody = bodyText(container);
  const saved = saveBody(diskBody, edited);
  if (!saved.changed) return { text: diskText, changed: false, notices };
  const closed = closeDirectives(guardMarkers(saved.body.split("\n")).join("\n"), diskBody);
  if (closed.count > 0) notices.push({ kind: "directive-closed", count: closed.count });
  if (saved.report.droppedMarks) notices.push({ kind: "marks-dropped" });
  if (saved.tasksAsText) notices.push({ kind: "tasks-as-text" });
  container = withSection(container, "body", closed.body === "" ? [] : closed.body.split("\n"));

  container = remapSection(container, saved, closed.body, notices);

  // LAYOUT 10.3: the body changed, so a recorded layout is stale.
  if (getSection(container, "layout")) {
    container = withSection(container, "layout", null);
    notices.push({ kind: "layout-dropped" });
  }
  if (getSection(container, "signature")) notices.push({ kind: "signature-kept" });

  const text = serializeContainer(container);
  return { text, changed: text !== diskText, notices };
}
