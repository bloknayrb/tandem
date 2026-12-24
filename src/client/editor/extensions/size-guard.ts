import { Extension } from "@tiptap/core";
import { Fragment, type Node as PmNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import {
  AddMarkStep,
  RemoveMarkStep,
  ReplaceAroundStep,
  ReplaceStep,
  type Step,
} from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { prosemirrorToYXmlFragment, ySyncPluginKey } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { MAX_DOCUMENT_STATE_BYTES, WARN_DOCUMENT_STATE_BYTES } from "../../../shared/sync-limits";
import type { TandemNotification } from "../../../shared/types";
import { generateNotificationId } from "../../../shared/utils";
import { type StateSize, sizeIfOver, stateSizeOf } from "../../../shared/yjs-state-size";

/**
 * Keeps a document that grows while it is open within what Tandem can sync
 * (#2618). Past `MAX_SYNC_PAYLOAD_BYTES` the server closes the connection on
 * every re-send, so nothing typed afterwards is saved.
 *
 * - The user is told once at `WARN_DOCUMENT_STATE_BYTES` and once at the limit.
 *   Measured here and not on the server: this copy is the one that is re-sent,
 *   and it is the larger, because Undo keeps deleted text in it.
 * - One large local change (a paste, a drop, Replace all, an accepted suggestion,
 *   a restyle of the whole document) that would pass the limit is refused whole,
 *   and says so. A caller that records an outcome checks that the document
 *   changed (`ranChange`), as it must for `rawJoinGuard`.
 *
 * Typing, undo and remote changes are never refused: a remote change is already
 * in the shared document, and the other two would lose the user's place.
 */
export const SizeGuardExtension = Extension.create<{
  ydoc: Y.Doc | null;
  onNotify: (notice: TandemNotification) => void;
}>({
  name: "sizeGuard",

  addOptions() {
    return { ydoc: null, onNotify: () => {} };
  },

  addProseMirrorPlugins() {
    const { ydoc, onNotify } = this.options;
    if (!ydoc) return [];
    // Both callers run inside a dispatch or the editor's own `$effect`, where
    // writing the tray's `$state` is not allowed.
    const tell = (n: TandemNotification) => queueMicrotask(() => onNotify(n));
    let current: EditorView | null = null;
    return [
      new Plugin({
        key: new PluginKey("sizeGuard"),
        view(view) {
          current = view;
          const stopWarning = warnAsItGrows(ydoc, tell);
          return {
            destroy() {
              current = null;
              stopWarning();
            },
          };
        },
        filterTransaction: (tr) => {
          if (fits(tr, ydoc)) return true;
          tell(
            notice(
              "refused",
              "That change was too large for this document, so nothing was changed. " + MAKE_ROOM,
            ),
          );
          // As in raw-join-guard: put back what the browser may already have drawn.
          const view = current;
          if (view) queueMicrotask(() => void (view.isDestroyed || view.updateState(view.state)));
          return false;
        },
      }),
    ];
  },
});

const MAKE_ROOM =
  "To make room, save it, close its tab and open it again, which drops its editing history. " +
  "If it is still too large, split it into smaller files.";

function notice(kind: string, message: string): TandemNotification {
  return {
    id: generateNotificationId(),
    type: "general-error",
    severity: "warning",
    message,
    dedupKey: `document-size:${kind}`,
    timestamp: Date.now(),
  };
}

/** Documents already warned about, by the largest threshold told. Outlives a tab switch. */
const warnedAt = new WeakMap<Y.Doc, number>();
/** Encoding a document this large takes most of a second, so not after every keystroke. */
const REMEASURE_AFTER_BYTES = 1024 * 1024;

/** Warn at each threshold, once per document. Returns the teardown. */
export function warnAsItGrows(
  ydoc: Y.Doc,
  onNotify: (notice: TandemNotification) => void,
): () => void {
  const size: StateSize = stateSizeOf(ydoc);
  const check = () => {
    const told = warnedAt.get(ydoc) ?? 0;
    if (told >= MAX_DOCUMENT_STATE_BYTES) return ydoc.off("update", check);
    const next = told === 0 ? WARN_DOCUMENT_STATE_BYTES : MAX_DOCUMENT_STATE_BYTES;
    if (size.upperBound() < next) return;
    const grown = size.grownSinceMeasure();
    if (grown > 0 && grown < REMEASURE_AFTER_BYTES) return;
    const bytes = grown === 0 ? size.upperBound() : size.measure();
    if (bytes >= MAX_DOCUMENT_STATE_BYTES) {
      warnedAt.set(ydoc, MAX_DOCUMENT_STATE_BYTES);
      onNotify(
        notice(
          "full",
          "This document reached the largest size Tandem can keep in sync. Past it, changes " +
            `may stop being saved. ${MAKE_ROOM}`,
        ),
      );
    } else if (bytes >= WARN_DOCUMENT_STATE_BYTES && told === 0) {
      warnedAt.set(ydoc, WARN_DOCUMENT_STATE_BYTES);
      onNotify(
        notice(
          "near",
          `This document came close to the largest size Tandem can keep in sync. ${MAKE_ROOM}`,
        ),
      );
    }
  };
  ydoc.on("update", check);
  check();
  return () => ydoc.off("update", check);
}

/** Below this much new content a change is never measured or refused. */
const LARGE_CHANGE = 10_000;
/**
 * Most state one unit of a change's weight can turn into. A one-character
 * paragraph weighs 3 and takes about 45 bytes; a bare element weighs 2.
 */
const MAX_STATE_PER_WEIGHT = 128;
/** What marking one text run costs at most: a start and an end, with a link's address extra. */
const BYTES_PER_MARKED_NODE = 64;

/** True when `tr` may go ahead. */
export function fits(tr: Transaction, ydoc: Y.Doc): boolean {
  if (!tr.docChanged || tr.getMeta(ySyncPluginKey) || tr.getMeta("appendedTransaction")) {
    return true;
  }
  const added = tr.steps.map((step, i) => rebuilt(step, tr.docs[i]));
  const weight = added.reduce((sum, a) => sum + weigh(a.content) + a.marked, 0);
  if (weight < LARGE_CHANGE) return true;
  // Cheap bound first: building the content again costs as much as the edit.
  if (sizeIfOver(ydoc, weight * MAX_STATE_PER_WEIGHT, MAX_DOCUMENT_STATE_BYTES) === null) {
    return true;
  }
  const bytes = added.reduce((sum, a) => sum + stateBytes(a.content) + a.marked, 0);
  return sizeIfOver(ydoc, bytes, MAX_DOCUMENT_STATE_BYTES) === null;
}

interface Added {
  /** Nodes the shared document will hold a new copy of. */
  content: Fragment;
  /** Bytes for marks put on, or taken off, text that stays. */
  marked: number;
}

/**
 * What one step adds to the shared document. A node whose type or wrapper
 * changes (a heading, a quote) is written again whole: Yjs can neither move an
 * element nor rename it.
 */
function rebuilt(step: Step, doc: PmNode): Added {
  if (step instanceof ReplaceAroundStep) {
    return { content: doc.slice(step.from, step.to).content, marked: 0 };
  }
  if (step instanceof ReplaceStep) return { content: step.slice.content, marked: 0 };
  if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) {
    const each = BYTES_PER_MARKED_NODE + JSON.stringify(step.mark.attrs).length;
    let nodes = 0;
    doc.nodesBetween(step.from, step.to, (node) => {
      if (node.isInline) nodes++;
    });
    return { content: Fragment.empty, marked: nodes * each };
  }
  return { content: Fragment.empty, marked: 0 };
}

/** Document size plus the text its attributes and marks carry (an image's data, a link's address). */
function weigh(content: Fragment): number {
  let weight = content.size;
  const addStrings = (attrs: Record<string, unknown>) => {
    for (const value of Object.values(attrs)) {
      if (typeof value === "string") weight += value.length;
    }
  };
  content.descendants((node) => {
    addStrings(node.attrs);
    for (const mark of node.marks) addStrings(mark.attrs);
  });
  return weight;
}

/** The state `content` takes in a Yjs document of its own. */
function stateBytes(content: Fragment): number {
  if (content.size === 0) return 0;
  const scratch = new Y.Doc();
  try {
    prosemirrorToYXmlFragment(
      { content } as unknown as PmNode, // only its children are read
      scratch.getXmlFragment("default"),
    );
    return Y.encodeStateAsUpdate(scratch).byteLength;
  } finally {
    scratch.destroy();
  }
}
