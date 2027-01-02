/**
 * Worker entry for `md-parse.ts` (#2610): parse one markdown string and post
 * the tree back as JSON, or a refusal when it nests too deeply. It also runs
 * the Portable Markdown jobs whose cost an untrusted file controls:
 * reading a `.pmd` (`pmd-load`), listing its comments (`pmd-comments`) and
 * merging an edit back into one (`pmd-save`), writing both sides of a compare
 * out as text (`pmd-compare`), and `session-text`: writing a
 * saved session's document out as text (#2619).
 *
 * Bundled as its own tsup entry, `dist/server/file-io/md-parse-worker.js`, so it
 * imports the parsers and nothing else: no server module with an import-time
 * side effect, no log sink, no store. `tests/server/file-io/md-parse-worker-graph.test.ts`
 * pins the modules it can reach. Its console goes to the stream the parent
 * pipes to stderr (stdout is reserved, Critical Rule 3).
 */

import { parentPort } from "node:worker_threads";
import type { Root } from "mdast";
import * as Y from "yjs";
import { MAX_FILE_SIZE } from "../../shared/constants.js";
import type { PmdViewData } from "../../shared/pmd/view-data.js";
import { extractText } from "../mcp/document-model.js";
import { restoreBom, restoreLineEndings } from "./line-endings.js";
import { pmdBackupText, saveMarkdown } from "./markdown.js";
import { mdParser } from "./md-parser.js";
import { stripPositionsAndMeasureDepth } from "./md-tree.js";
import { readImageAssets } from "./pmd/assets.js";
import { backupAsPmd } from "./pmd/backup.js";
import { listComments } from "./pmd/comment-list.js";
import { countComments } from "./pmd/comments.js";
import { type CommentsOut, writeComments } from "./pmd/comments-out.js";
import { comparableTexts } from "./pmd/compare.js";
import { getSection, parseContainer } from "./pmd/container.js";
import { loadPmd, PmdFileError, savePmd } from "./pmd/file.js";
import type { FormAnswer } from "./pmd/form-answers.js";
import { fileHoldsHiddenText } from "./pmd/hidden-text.js";
import { saveBody } from "./pmd/locate.js";
import { PmdSaveError } from "./pmd/save.js";
import type { PmdSaveSpot } from "./pmd/save-error.js";
import { pmdViewData } from "./pmd/view-data.js";

export type LimitReason = "parse-depth" | "parse-memory" | "block-count";

/** Why a `pmd-save` was refused. */
export type PmdSaveRefusalKind = "refused" | "too-many-comments" | "removed-definition";

export type WorkerReply =
  | { ok: true; json: string }
  | { ok: false; reason: LimitReason }
  /** `pmd-load` / `pmd-save`: the file is not one Tandem can read or merge into. */
  | { ok: false; pmdFile: PmdFileError["detail"] }
  /** `pmd-save`: the edit could not be written without changing other text. */
  | { ok: false; pmdSave: PmdSaveRefusalKind; spot?: PmdSaveSpot };

interface Limits {
  maxDepth: number;
  /** A longer reply is refused here, before it is copied to the main thread (#2610 review). */
  maxReplyChars: number;
}

export type WorkerRequest =
  | ({ kind: "md"; text: string; math: boolean; evenTables: boolean } & Limits)
  | ({ kind: "pmd-load"; text: string; maxBlocks: number; asBefore8?: boolean } & Limits)
  | ({ kind: "pmd-view"; text: string } & Limits)
  /** The reply's `json` is the bare text of a `.pmd`. */
  | ({ kind: "pmd-backup"; text: string } & Limits)
  | ({ kind: "pmd-comments"; text: string; editedJson: string } & Limits)
  | ({
      kind: "pmd-save";
      diskText: string;
      editedJson: string;
      maxComments: number;
      /** Tandem's own comments, when they go into this file. */
      comments?: CommentsOut;
      /** Form answers earlier saves took out, to go back with their fields. */
      kept?: readonly FormAnswer[];
    } & Limits)
  | ({
      kind: "pmd-compare";
      diskText: string;
      editedJson: string;
      maxBlocks: number;
      /** Each side is answered at most one character past this, so the caller sees it was cut. */
      maxSideChars: number;
    } & Limits)
  /** `ydocState`: a session file's base64 state. The reply's `json` is the bare text. */
  | ({ kind: "session-text"; ydocState: string; format: string } & Limits);

/** What `pmd-load` answers with, as JSON. */
export interface PmdLoadPayload {
  tree: Root;
  issueCount: number;
  /** Does the file hold hidden text (SPEC 4)? The text itself never leaves the worker this way. */
  hidden: boolean;
  conditions: { bom: boolean; cr: boolean; unterminated: boolean };
}

/** What `pmd-compare` answers with, as JSON. */
export interface PmdComparePayload {
  /** The edited document. */
  current: string;
  /** The file on disk. */
  other: string;
  /** Tandem can't save into the file as it is on disk (line endings, a BOM, no end marker). */
  diskUnsafe: boolean;
}

/**
 * What `pmd-view` answers with, as JSON: the view, with the manifest of the
 * image assets that passed `readImageAssets`, and those assets' base64.
 */
export interface PmdViewPayload {
  view: PmdViewData;
  base64: Record<string, string>;
}

/** What `pmd-save` answers with, as JSON. */
export interface PmdSavePayload {
  text: string;
  changed: boolean;
  /** Does `text` hold hidden text (SPEC 4)? */
  hidden: boolean;
  notices: ReturnType<typeof savePmd>["notices"];
  /** Comments that could not be written, when there were any to write. */
  commentsLeft?: number;
  /** Form answers taken out or put back. Document text: for the next save only. */
  answers: ReturnType<typeof savePmd>["answers"];
}

parentPort?.once("message", (message: WorkerRequest) => {
  parentPort?.postMessage(reply(message));
});

function capped(json: string, max: number): WorkerReply {
  return json.length > max ? { ok: false, reason: "parse-memory" } : { ok: true, json };
}

export function reply(message: WorkerRequest): WorkerReply {
  switch (message.kind) {
    case "md": {
      const tree = mdParser.parse(message.text, message);
      if (stripPositionsAndMeasureDepth(tree) > message.maxDepth) {
        return { ok: false, reason: "parse-depth" };
      }
      return capped(JSON.stringify(tree), message.maxReplyChars);
    }
    case "pmd-load":
      return pmdLoad(message);
    case "pmd-save":
      return pmdSave(message);
    case "pmd-compare":
      return pmdCompare(message);
    case "pmd-comments": {
      const parsed = parseContainer(message.text);
      if (!parsed.ok) return { ok: false, pmdFile: parsed.error };
      const listed = listComments(parsed.container, JSON.parse(message.editedJson) as Root);
      return capped(JSON.stringify(listed), message.maxReplyChars);
    }
    case "pmd-view": {
      const parsed = parseContainer(message.text);
      if (!parsed.ok) return { ok: false, pmdFile: parsed.error };
      const { assets, base64 } = readImageAssets(parsed.container);
      const payload: PmdViewPayload = {
        view: { ...pmdViewData(parsed.container), assets },
        base64,
      };
      return capped(JSON.stringify(payload), message.maxReplyChars);
    }
    case "pmd-backup":
      return capped(backupAsPmd(message.text), message.maxReplyChars);
    case "session-text":
      return capped(sessionText(message.ydocState, message.format), message.maxReplyChars);
  }
}

/**
 * The text a saved session's document would be backed up as: what
 * `unsavedEditsText` answers for an open one. Restated here because the format
 * adapters pull in server modules this bundle must not reach;
 * `tests/server/file-io/session-text-worker.test.ts` pins the two together.
 */
export function sessionText(ydocState: string, format: string): string {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Buffer.from(ydocState, "base64"));
  if (format === "md") return saveMarkdown(doc);
  if (format === "pmd") return pmdBackupText(doc);
  if (format === "txt") return restoreBom(doc, restoreLineEndings(doc, extractText(doc)));
  throw new Error(`No backup text for a ${format} session`);
}

/**
 * Block nodes that each become a `Y.XmlElement`, at every depth: a list of a
 * million items is one top-level block and a million elements (#1982). Only
 * these types are counted, so the count stays a lower bound.
 */
const BLOCK_TYPES = new Set([
  "paragraph",
  "heading",
  "blockquote",
  "list",
  "listItem",
  "table",
  "tableRow",
  "tableCell",
  "code",
  "thematicBreak",
]);

/** How many block elements `tree` will build (the depth is already capped). */
export function countBlocks(tree: Root): number {
  let n = 0;
  const stack: unknown[] = [...tree.children];
  while (stack.length > 0) {
    const node = stack.pop() as { type: string; children?: unknown[] };
    if (BLOCK_TYPES.has(node.type)) n++;
    // One push per child: spreading a million-item list would overflow the call stack.
    if (Array.isArray(node.children)) for (const c of node.children) stack.push(c);
  }
  return n;
}

/** Why a tree is past the limits, or null. Drops the tree's positions. */
function overLimit(tree: Root, limits: { maxDepth: number; maxBlocks: number }) {
  if (stripPositionsAndMeasureDepth(tree) > limits.maxDepth) return "parse-depth" as const;
  return countBlocks(tree) > limits.maxBlocks ? ("block-count" as const) : null;
}

function pmdLoad(message: Extract<WorkerRequest, { kind: "pmd-load" }>): WorkerReply {
  try {
    const loaded = loadPmd(message.text, { asBefore8: message.asBefore8 });
    const reason = overLimit(loaded.tree, message);
    if (reason) return { ok: false, reason };
    const payload: PmdLoadPayload = {
      tree: loaded.tree,
      // Lines, not issues: one line can hold two (raw HTML inside an unclosed directive).
      issueCount: new Set(loaded.issues.map((i) => i.line)).size,
      hidden: fileHoldsHiddenText(message.text, loaded.reads),
      conditions: loaded.conditions,
    };
    return capped(JSON.stringify(payload), message.maxReplyChars);
  } catch (err) {
    if (err instanceof PmdFileError) return { ok: false, pmdFile: err.detail };
    throw err;
  }
}

/**
 * Both texts, or null when they are too deep to write. By then the file has
 * passed its own checks, so a stack overflow here must not be answered as the
 * file's nesting: it can be the document's, and Reload would work.
 */
function textsWithin(diskText: string, edited: Root) {
  try {
    return comparableTexts(diskText, edited);
  } catch (err) {
    if (err instanceof RangeError) return null;
    throw err;
  }
}

/**
 * Both sides of a compare, as text. The file is refused exactly where opening
 * it would be, so a comparison never shows a version that Reload can't load.
 */
function pmdCompare(message: Extract<WorkerRequest, { kind: "pmd-compare" }>): WorkerReply {
  try {
    const { tree, conditions } = loadPmd(message.diskText);
    const reason = overLimit(tree, message);
    if (reason) return { ok: false, reason };
    const texts = textsWithin(message.diskText, JSON.parse(message.editedJson) as Root);
    if (texts === null) return { ok: false, reason: "parse-memory" };
    const payload: PmdComparePayload = {
      current: texts.current.slice(0, message.maxSideChars + 1),
      other: texts.other.slice(0, message.maxSideChars + 1),
      diskUnsafe: conditions.bom || conditions.cr || conditions.unterminated,
    };
    return capped(JSON.stringify(payload), message.maxReplyChars);
  } catch (err) {
    if (err instanceof PmdFileError) return { ok: false, pmdFile: err.detail };
    throw err;
  }
}

/** A save before its text is looked at for hidden text. */
type Merged = Omit<PmdSavePayload, "hidden">;

/** The saved file with Tandem's comments in it. The text edit is safe whatever comes of them. */
function withComments(saved: Merged, edited: Root, want: CommentsOut): Merged {
  const { text, changed, left, notices } = writeComments(saved.text, edited, want);
  if (!changed) return { ...saved, commentsLeft: left };
  if (Buffer.byteLength(text) > MAX_FILE_SIZE) return { ...saved, commentsLeft: want.put.length };
  const kinds = new Set(saved.notices.map((n) => n.kind));
  return {
    ...saved,
    text,
    changed: true,
    notices: [...saved.notices, ...notices.filter((n) => !kinds.has(n.kind))],
    commentsLeft: left,
  };
}

function pmdSave(message: Extract<WorkerRequest, { kind: "pmd-save" }>): WorkerReply {
  try {
    // The remap's cost grows with comments × body, and a stranger's file sets
    // both, so a section past the cap is refused before the remap runs. The
    // count reads the section as a body (linear) only when its raw count of
    // comment lines passes the cap, to leave out lines in code blocks.
    const parsed = parseContainer(message.diskText);
    const comments = parsed.ok ? getSection(parsed.container, "comments") : undefined;
    if (comments && countComments(comments.lines, message.maxComments) > message.maxComments) {
      return { ok: false, pmdSave: "too-many-comments" };
    }
    const edited = JSON.parse(message.editedJson) as Root;
    const saved = savePmd(message.diskText, edited, saveBody, message.kept);
    const payload: Merged = message.comments
      ? withComments(saved, edited, message.comments)
      : saved;
    const done: PmdSavePayload = { ...payload, hidden: fileHoldsHiddenText(payload.text) };
    return capped(JSON.stringify(done), message.maxReplyChars);
  } catch (err) {
    if (err instanceof PmdFileError) return { ok: false, pmdFile: err.detail };
    if (err instanceof PmdSaveError) {
      const kind = err.removedDefinition ? "removed-definition" : "refused";
      return { ok: false, pmdSave: kind, ...(err.spot ? { spot: err.spot } : {}) };
    }
    throw err;
  }
}
