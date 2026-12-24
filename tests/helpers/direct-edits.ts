/** Reading recorded direct edits, and undoing them on a JSON copy of the document. */

import type * as Y from "yjs";
import { directEditsOf } from "../../src/server/documents/direct-edits.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import {
  CTRL_ROOM,
  Y_MAP_REVIEW_DIRECT_EDITS,
  Y_MAP_USER_AWARENESS,
} from "../../src/shared/constants.js";
import { blocksJson, locate, type Place } from "../../src/shared/direct-edits/locate.js";
import { type NodeJson, signature } from "../../src/shared/direct-edits/record.js";
import { withInternal } from "../../src/shared/origins.js";

/** Turn the user's option on or off, where the server reads it. */
export function setReviewDirectEdits(on: unknown): void {
  const ctrl = getOrCreateDocument(CTRL_ROOM);
  withInternal(ctrl, () => ctrl.getMap(Y_MAP_USER_AWARENESS).set(Y_MAP_REVIEW_DIRECT_EDITS, on));
}

export function bodyJson(doc: Y.Doc): NodeJson[] {
  return blocksJson(doc.getXmlFragment("default"), 0, Number.POSITIVE_INFINITY) ?? [];
}

export const bodySignature = (doc: Y.Doc): string => signature(bodyJson(doc));

const comparePaths = (a: Place, b: Place): number => {
  const [x, y] = [
    [...a.path, a.from],
    [...b.path, b.from],
  ];
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
};

/** The body as a signature, with every edit that still has a place put back. */
export function signatureWithEditsUndone(doc: Y.Doc): string {
  const root = { type: "doc", content: bodyJson(doc) };
  const located = directEditsOf(doc)
    .map((record) => ({ record, place: locate(doc, record) }))
    .filter((item): item is typeof item & { place: Place } => item.place !== null)
    .sort((a, b) => comparePaths(b.place, a.place));
  for (const { record, place } of located) {
    let parent: NodeJson = root;
    for (const step of place.path) parent = (parent.content ?? [])[step];
    const before = record.before ?? [];
    parent.content =
      place.kind === "blocks"
        ? [
            ...(parent.content ?? []).slice(0, place.from),
            ...before,
            ...(parent.content ?? []).slice(place.to),
          ]
        : [
            ...sliceInline(parent.content ?? [], 0, place.from),
            ...before,
            ...sliceInline(parent.content ?? [], place.to, Number.POSITIVE_INFINITY),
          ];
  }
  return signature(root.content);
}

function sliceInline(nodes: NodeJson[], from: number, to: number): NodeJson[] {
  const out: NodeJson[] = [];
  let at = 0;
  for (const node of nodes) {
    const length = node.text?.length ?? 1;
    const [lo, hi] = [Math.max(from - at, 0), Math.min(to - at, length)];
    if (lo < hi)
      out.push(node.text === undefined ? node : { ...node, text: node.text.slice(lo, hi) });
    at += length;
  }
  return out;
}
