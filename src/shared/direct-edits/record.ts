/**
 * One direct edit an AI made, kept so the user can step through and put it back.
 *
 * Records live in `Y.Map('directEdits')` as plain JSON. Any browser in the room
 * can write that map, so every reader goes through {@link readDirectEdit}: one
 * checked shape for the map, the closed-tab file and the editor.
 */

import type * as Y from "yjs";
import { Y_MAP_DIRECT_EDITS } from "../constants.js";

/** A node or a text run as ProseMirror's JSON holds it. */
export interface NodeJson {
  type: string;
  attrs?: Record<string, unknown>;
  content?: NodeJson[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

/**
 * Where the edit is. `inline` is a range inside one text block; `blocks` is a
 * run of children of one parent (the document body, a list, a quote).
 */
export type DirectEditKind = "inline" | "blocks";

/**
 * Yjs relative positions as JSON. They are only a hint to where the edit is:
 * `locate.ts` never trusts one without comparing the content it finds.
 */
export interface EditAnchors {
  from: unknown;
  to: unknown;
}

export interface DirectEditRecord {
  id: string;
  kind: DirectEditKind;
  at: number;
  /** The content before the edit, or null when it was too large to keep. */
  before: NodeJson[] | null;
  /** What the AI left there; empty for a deletion, and when `before` is null. */
  after: NodeJson[];
  /** What stood directly before and after the edit (see `locate.ts`). */
  prev: string;
  next: string;
  /** Another place read just like this one, so only the anchors can tell them apart. */
  twin?: true;
  anchors?: EditAnchors;
}

/** One edit larger than this is listed, but cannot be put back. */
export const MAX_DIRECT_EDIT_BYTES = 256 * 1024;
/** All of a document's kept edits together. Past it, new ones are listed without their text. */
export const MAX_DIRECT_EDITS_BYTES = 4 * 1024 * 1024;
export const MAX_DIRECT_EDITS = 500;
const MAX_DEPTH = 64;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMark(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    typeof value.type === "string" &&
    (value.attrs === undefined || isPlainObject(value.attrs))
  );
}

function isNode(value: unknown, depth: number): value is NodeJson {
  if (depth > MAX_DEPTH || !isPlainObject(value) || typeof value.type !== "string") return false;
  if (value.attrs !== undefined && !isPlainObject(value.attrs)) return false;
  if (value.marks !== undefined && !(Array.isArray(value.marks) && value.marks.every(isMark))) {
    return false;
  }
  if (value.type === "text") return typeof value.text === "string" && value.text.length > 0;
  return value.content === undefined || isNodeList(value.content, depth + 1);
}

function isNodeList(value: unknown, depth = 0): value is NodeJson[] {
  return Array.isArray(value) && value.every((node) => isNode(node, depth));
}

/** A stored value as a record, or null when it is not one. `key` is its map key, which wins. */
export function readDirectEdit(key: string, value: unknown): DirectEditRecord | null {
  if (!isPlainObject(value)) return null;
  const { kind, at, before, after, prev, next, twin, anchors } = value;
  if (kind !== "inline" && kind !== "blocks") return null;
  if (typeof at !== "number" || !Number.isFinite(at)) return null;
  if (typeof prev !== "string" || typeof next !== "string") return null;
  if (!isNodeList(after) || (before !== null && !isNodeList(before))) return null;
  return {
    id: key,
    kind,
    at,
    before,
    after,
    prev,
    next,
    ...(twin ? { twin: true } : {}),
    ...(isPlainObject(anchors) ? { anchors: { from: anchors.from, to: anchors.to } } : {}),
  };
}

/** Every record a document holds. */
export function directEditsOf(doc: Y.Doc): DirectEditRecord[] {
  const records: DirectEditRecord[] = [];
  doc.getMap(Y_MAP_DIRECT_EDITS).forEach((value, key) => {
    const record = readDirectEdit(key, value);
    if (record) records.push(record);
  });
  return records;
}

/** The attributes that change what a reader sees. The rest are bookkeeping the editor fills in. */
const MEANINGFUL_ATTRS = ["level", "checked", "language", "href", "src", "alt"] as const;

function attrSignature(attrs: Record<string, unknown> | undefined): string {
  if (!attrs) return "";
  return MEANINGFUL_ATTRS.filter((k) => attrs[k] !== undefined && attrs[k] !== null)
    .map((k) => {
      // Not `String` for an object: a browser can write one that refuses it.
      const value = attrs[k];
      return `${k}=${JSON.stringify(typeof value === "object" ? value : String(value))}`;
    })
    .join(",");
}

function nodeSignature(node: NodeJson): string {
  if (node.type === "text") {
    const marks = (node.marks ?? []).map((m) => `${m.type}(${attrSignature(m.attrs)})`).sort();
    return `${marks.join("+")}${JSON.stringify(node.text)}`;
  }
  return `${node.type}(${attrSignature(node.attrs)})[${signature(node.content ?? [])}]`;
}

/**
 * Content as one comparable string: structure, text, marks and the attributes a
 * reader can see. Attributes such as a list's `spread` are left out, because
 * the editor and the file parser fill them in differently for the same content.
 */
export function signature(nodes: readonly NodeJson[]): string {
  return joinRuns(nodes).map(nodeSignature).join("");
}

/** Neighbouring text runs with the same marks as one run: how they are split is not content. */
function joinRuns(nodes: readonly NodeJson[]): NodeJson[] {
  const out: NodeJson[] = [];
  for (const node of nodes) {
    const last = out.at(-1);
    if (
      node.type === "text" &&
      last?.type === "text" &&
      nodeSignature({ ...last, text: "x" }) === nodeSignature({ ...node, text: "x" })
    ) {
      out[out.length - 1] = { ...last, text: `${last.text}${node.text}` };
    } else out.push(node);
  }
  return out;
}

/** The words of some content, blocks on their own lines. */
export function plainText(nodes: readonly NodeJson[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") out += node.text;
    else if (node.type === "hardBreak") out += "\n";
    else {
      if (out !== "") out += "\n";
      out += plainText(node.content ?? []);
    }
  }
  return out;
}
