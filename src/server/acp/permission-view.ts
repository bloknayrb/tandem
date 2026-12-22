import path from "node:path";
import type * as Y from "yjs";
import type {
  AcpPermissionBlock,
  AcpPermissionField,
  AcpPermissionTarget,
} from "../../shared/acp/contract.js";
import { Y_MAP_ANNOTATION_REPLIES, Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import { crossBasename } from "../../shared/cross-basename.js";
import { toFlatOffset } from "../../shared/positions/index.js";
import { resolveToTextblock } from "../../shared/positions/ydoc.js";
import { sanitizeAnnotation } from "../../shared/sanitize.js";
import type { Annotation } from "../../shared/types.js";
import { isClaudeFacing } from "../annotations/projection.js";
import { resolveOpenPath } from "../documents/open.js";
import { collectRepliesForAnnotation } from "../mcp/annotations.js";
import { extractText, getElementText } from "../mcp/document-model.js";
import { getOpenDocs } from "../mcp/document-service.js";
import { findListTarget } from "../mcp/list-edit.js";
import {
  type AcpGatedTool,
  acpTargetArgument,
  argumentsDigest,
  namesItsTarget,
} from "../sessions/acp-tool-gate.js";
import { getDocument } from "../yjs/provider.js";

/**
 * What a permission card shows (ADR-060 D6).
 *
 * A card is only worth something if the user can tell from it what will
 * happen, so it is built from the call's arguments, all of them and whole, and
 * Tandem looks up the target, and the text a change replaces or deletes,
 * itself. A call that cannot be shown that way has no Allow. The agent's own
 * title comes last and is labelled as its own.
 */

/** More than this cannot be checked on a card. */
export const MAX_CARD_CHARS = 8_000;

// Everything that is invisible or can reorder what is shown: control
// characters (tab and line break apart), joiners and marks with no glyph,
// direction controls, odd spaces, and tag characters. The emoji variation
// selector stays: it is common and hides nothing.
const HIDDEN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are what the card must show
  /[\u0000-\u0008\u000B-\u001F\u007F-\u00A0\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2000-\u200F\u2028-\u202F\u205F-\u206F\u3000\u3164\uFE00-\uFE0E\uFEFF\uFFA0\uFFF0-\uFFFB\u{E0000}-\u{E0FFF}]/gu;

/** Every argument each tool has. Another one would be ignored by the tool but
 *  would put the agent's words on the card as if they were part of the call. */
export const GATED_TOOL_ARGUMENTS: Record<AcpGatedTool, readonly string[]> = {
  tandem_open: ["filePath", "force", "authoredBy"],
  tandem_edit: ["from", "to", "newText", "documentId", "textSnapshot"],
  tandem_appendContent: ["content", "documentId"],
  tandem_editList: ["at", "op", "markdown", "checked", "documentId"],
  tandem_save: ["documentId", "allowImageLoss"],
  tandem_rename: ["newName", "documentId"],
  tandem_close: ["documentId"],
  tandem_convertToMarkdown: ["documentId", "outputPath"],
  tandem_applyChanges: ["documentId", "author", "backupPath"],
  tandem_exportAnnotations: ["documentId", "format", "writeToDisk", "outputPath"],
  tandem_restoreBackup: ["documentId", "backup"],
  tandem_removeAnnotation: ["id", "documentId"],
};

/** How much text before an insertion shows where it goes. */
const CONTEXT_CHARS = 80;

/** `text` with every hidden character shown as its code, such as ⟨U+202E⟩. */
export function visibleText(text: string): string {
  return text.replace(
    HIDDEN,
    (c) => `⟨U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}⟩`,
  );
}

function commentTarget(documentId: string, id: unknown): AcpPermissionTarget | undefined {
  if (typeof id !== "string") return undefined;
  const raw = getDocument(documentId)?.getMap(Y_MAP_ANNOTATIONS).get(id);
  if (typeof raw !== "object" || raw === null) return undefined;
  const annotation = sanitizeAnnotation(raw as Annotation, () => {});
  // A private record: the tool refuses it, and it is nothing a card may quote.
  if (annotation.type !== "comment" || !isClaudeFacing(annotation)) return undefined;
  return {
    name: annotation.author === "user" ? "Your comment" : "A comment by the AI",
    detail: visibleText(annotation.content),
  };
}

function resolveTarget(
  tool: AcpGatedTool,
  args: Record<string, unknown>,
): AcpPermissionTarget | undefined {
  if (!namesItsTarget(tool, args)) return undefined;
  const named = String(args[acpTargetArgument(tool)]);
  if (tool === "tandem_open") {
    // As the tool itself resolves it, links followed, so the card names the
    // file that will be read. It throws on a network path before touching it.
    let full: string;
    try {
      full = resolveOpenPath(named);
    } catch {
      return undefined;
    }
    return { name: visibleText(path.basename(full)), detail: visibleText(full) };
  }
  const doc = getOpenDocs().get(named);
  if (!doc) return undefined;
  if (tool === "tandem_removeAnnotation") return commentTarget(named, args.id);
  return { name: visibleText(crossBasename(doc.filePath)), detail: visibleText(doc.filePath) };
}

const isOffset = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

function editedText(doc: Y.Doc, from: unknown, to: unknown): AcpPermissionField | null {
  const text = extractText(doc);
  if (!isOffset(from) || !isOffset(to) || to < from || to > text.length) return null;
  return from === to
    ? { name: "goes in after", value: text.slice(Math.max(0, from - CONTEXT_CHARS), from) }
    : { name: "replaces", value: text.slice(from, to) };
}

function listItem(doc: Y.Doc, at: unknown, op: unknown): AcpPermissionField | null {
  if (!isOffset(at) || at > extractText(doc).length) return null;
  const fragment = doc.getXmlFragment("default");
  const pos = resolveToTextblock(fragment, toFlatOffset(at));
  const found = pos && findListTarget(fragment, pos.path);
  if (!found || "error" in found) return null;
  return {
    name: op === "remove" ? "deletes" : "list item",
    value: getElementText(found.item),
  };
}

function removedReplies(doc: Y.Doc, id: unknown): AcpPermissionField {
  const replies = doc.getMap(Y_MAP_ANNOTATION_REPLIES);
  const count = typeof id === "string" ? collectRepliesForAnnotation(replies, id).length : 0;
  const thread =
    count === 0 ? "" : count === 1 ? "Its reply goes too. " : `Its ${count} replies go too. `;
  return { name: "note", value: `${thread}This cannot be undone.` };
}

/** What the arguments only point at: nothing to add, or null when it cannot
 *  be found, and then nobody can tell what the call would change. */
function affected(tool: AcpGatedTool, args: Record<string, unknown>): AcpPermissionField[] | null {
  if (tool !== "tandem_edit" && tool !== "tandem_editList" && tool !== "tandem_removeAnnotation") {
    return [];
  }
  const doc = getDocument(String(args.documentId));
  if (!doc) return null;
  if (tool === "tandem_removeAnnotation") return [removedReplies(doc, args.id)];
  const field =
    tool === "tandem_edit" ? editedText(doc, args.from, args.to) : listItem(doc, args.at, args.op);
  return field && [{ ...field, value: visibleText(field.value) }];
}

export interface AcpCallView {
  target?: AcpPermissionTarget;
  fields: AcpPermissionField[];
  blocked?: AcpPermissionBlock;
  /** Of the arguments: the ticket an Allow grants is for exactly these. */
  digest: string;
}

/** The card's content for a call, or its waiting form while `args` is unknown. */
export function describeCall(
  tool: AcpGatedTool,
  args: Record<string, unknown> | undefined,
): AcpCallView {
  if (!args) return { fields: [], blocked: "waiting-for-details", digest: "" };
  const digest = argumentsDigest(args);
  const tooLong: AcpCallView = { fields: [], blocked: "too-long", digest };
  if (JSON.stringify(args).length > MAX_CARD_CHARS) return tooLong;
  if (Object.keys(args).some((name) => !GATED_TOOL_ARGUMENTS[tool].includes(name))) {
    return { fields: [], blocked: "unknown-argument", digest };
  }
  const hidden = acpTargetArgument(tool);
  const fields = Object.entries(args)
    // Shown as the target.
    .filter(([name]) => name !== hidden)
    .map(([name, value]) => ({
      name: visibleText(name),
      value: visibleText(typeof value === "string" ? value : JSON.stringify(value, null, 2)),
    }));
  const target = resolveTarget(tool, args);
  const found = target && affected(tool, args);
  if (!found) return { ...(target ? { target } : {}), fields, blocked: "unknown-target", digest };
  if (found.some((field) => field.value.length > MAX_CARD_CHARS)) return tooLong;
  return { target, fields: [...found, ...fields], digest };
}
