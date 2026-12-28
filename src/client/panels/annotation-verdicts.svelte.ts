import type { Editor as TiptapEditor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import type * as Y from "yjs";
import { Y_MAP_ANNOTATION_REPLIES } from "../../shared/constants";
import type { Annotation, AnnotationReply } from "../../shared/types";
import { pmDocFlatText } from "../positions";
import { createCoalescingTick } from "../utils/coalescing-tick";
import { setsEqual } from "../utils/sets";
import { isTextGone } from "./anchor-gone";
import {
  canAccept,
  canAcceptReplySuggestion,
  isAcceptableReplyRewrite,
  isUnverifiableTarget,
} from "./annotation-context-menu";
import { checkSuggestionTarget, isTargetRefused, targetLookup } from "./suggestion-target";

export interface AnnotationVerdicts {
  /**
   * #1632: the record's target text is gone, so accepting its suggestion (or a
   * reply's proposal over its range) would be refused. Reactive: read it in
   * markup or a `$derived`. Feed it to `isAcceptBlocked`, never straight into a
   * gate — a plain comment's Accept writes no text and stays live.
   */
  isTargetLost: (id: string) => boolean;
  /** `anchor-gone.ts`'s verdict: the card says so. Reactive, as above. */
  isTextGone: (id: string) => boolean;
}

/**
 * The editor, when it can judge `ydoc`'s records. Not in source view or at
 * teardown. Nor while bound to a DIFFERENT Y.Doc, a tab switch caught half-way:
 * the Y.Doc follows the active tab at once, the editor only when `Editor.svelte`
 * re-mounts, and resolving one tab's records against the other's document reads
 * every target as lost (or worse, as fine). A missing sync plugin (tests) is not
 * that.
 */
function boundEditor(ed: TiptapEditor | null, ydoc: Y.Doc | null): TiptapEditor | null {
  if (!ed || ed.isDestroyed) return null;
  const bound = ySyncPluginKey.getState(ed.state);
  return bound === undefined || bound.doc === ydoc ? ed : null;
}

/**
 * The reply proposing a rewrite, by annotation. Only replies the thread will
 * offer Accept on count (#2360): a user's own reply carrying `suggestedText`
 * gets no button, so it needs no verdict.
 */
function proposedRewrites(ydoc: Y.Doc | null): Map<string, AnnotationReply> {
  const proposed = new Map<string, AnnotationReply>();
  for (const reply of ydoc?.getMap<AnnotationReply>(Y_MAP_ANNOTATION_REPLIES).values() ?? []) {
    if (isAcceptableReplyRewrite(reply)) proposed.set(reply.annotationId, reply);
  }
  return proposed;
}

/**
 * Only records with something to apply can be blocked: their own suggestion, or
 * a reply's proposal over their range. Plain comments are most of Claude's, and
 * each check is several document walks. A user card's own Accept never shows,
 * but a Claude rewrite in its thread does (#2360), and that button needs the
 * verdict too.
 */
function offersAccept(ann: Annotation, reply: AnnotationReply | undefined): boolean {
  if (ann.suggestedText === undefined && !reply) return false;
  return canAccept(ann) || (reply !== undefined && canAcceptReplySuggestion(ann, reply));
}

/** The records whose Accept `applySuggestion` would refuse on the target alone. */
function lostTargets(annotations: Annotation[], pmDoc: PmNode, ydoc: Y.Doc | null): Set<string> {
  const lost = new Set<string>();
  const proposed = proposedRewrites(ydoc);
  let flat: string | undefined;
  // This runs on every document change: one lookup for the pass.
  const lookup = targetLookup(ydoc, pmDoc);
  for (const ann of annotations) {
    if (!offersAccept(ann, proposed.get(ann.id))) continue;
    // Refused from the record alone — the common case on a user card, so
    // it skips the document walk and range resolve the check would do.
    if (isUnverifiableTarget(ann)) {
      lost.add(ann.id);
      continue;
    }
    try {
      flat ??= pmDocFlatText(pmDoc);
      if (isTargetRefused(checkSuggestionTarget(ann, pmDoc, ydoc, flat, lookup))) lost.add(ann.id);
    } catch {
      // A check that throws gives no verdict, so Accept stays live and
      // `applySuggestion`, which catches the same throw, stays the gate.
      // Never let it escape: this runs inside the panels' render.
    }
  }
  return lost;
}

/** How long the document must rest before {@link AnnotationVerdicts.isTextGone} is worked out again. */
const GONE_PAUSE_MS = 300;
/** The longest it waits while the document never rests, as when Claude writes. */
const GONE_MAX_WAIT_MS = 2000;

/** What each annotation's card must say about the text it is on. Call during component init. */
export function createAnnotationVerdicts(deps: {
  getAnnotations: () => Annotation[];
  getEditor: () => TiptapEditor | null;
  getYdoc: () => Y.Doc | null;
}): AnnotationVerdicts {
  // #1632: which pending review targets would `applySuggestion` refuse on the
  // target alone? The card disables Accept on these instead of letting the user
  // find out from a toast after the click.
  //
  // `editor.state.doc` is not reactive, so a coalesced tick on `update`
  // (doc-changing transactions only, remote y-sync steps included) drives the
  // recompute; annotation-map changes arrive through `getAnnotations()`. No
  // bump on attach: this effect would then read and write `docTick` and
  // invalidate itself, and the derived already re-runs on a `getEditor()`
  // change.
  let docTick = $state(0);
  $effect(() => {
    const ed = deps.getEditor();
    if (!ed || ed.isDestroyed) return;
    const bump = createCoalescingTick(() => {
      if (!ed.isDestroyed) docTick++;
    });
    ed.on("update", bump);
    return () => {
      ed.off("update", bump);
    };
  });
  // Which records carry a reply proposal is read off the replies Y.Map, which
  // no Svelte signal tracks. Without this a proposal arriving AFTER the edit
  // that lost its parent's target — the common order: the user edits, then
  // asks Claude to refine — leaves "Accept replacement" live until the next
  // keystroke, which is the exact click-then-toast #1632 exists to remove.
  $effect(() => {
    const y = deps.getYdoc();
    if (!y) return;
    const replies = y.getMap(Y_MAP_ANNOTATION_REPLIES);
    const bump = createCoalescingTick(() => {
      docTick++;
    });
    replies.observe(bump);
    return () => {
      replies.unobserve(bump);
    };
  });

  // The previous answer, returned when unchanged so a keystroke that loses no
  // target does not invalidate every card reading the set.
  let lastLost = new Set<string>();
  const lostTargetIds = $derived.by(() => {
    void docTick;
    const ydoc = deps.getYdoc();
    const live = boundEditor(deps.getEditor(), ydoc);
    // No editor: no verdict, Accept stays live and its own `no-editor` toast applies.
    const lost = live
      ? lostTargets(deps.getAnnotations(), live.state.doc, ydoc)
      : new Set<string>();
    if (setsEqual(lost, lastLost)) return lastLost;
    lastLost = lost;
    return lost;
  });

  // Once typing pauses: looking for each lost text reads the whole document.
  let pauseTick = $state(0);
  let waitingSince: number | null = null;
  $effect(() => {
    void docTick;
    waitingSince ??= Date.now();
    const left = Math.max(0, waitingSince + GONE_MAX_WAIT_MS - Date.now());
    const timer = setTimeout(
      () => {
        waitingSince = null;
        pauseTick++;
      },
      Math.min(GONE_PAUSE_MS, left),
    );
    return () => clearTimeout(timer);
  });
  let lastGone = new Set<string>();
  const goneIds = $derived.by(() => {
    void pauseTick;
    const live = boundEditor(deps.getEditor(), deps.getYdoc());
    let flat: string | undefined;
    const flatText = () => (flat ??= live ? pmDocFlatText(live.state.doc) : "");
    const gone = new Set<string>();
    for (const ann of deps.getAnnotations()) {
      try {
        if (isTextGone(ann, flatText)) gone.add(ann.id);
      } catch {
        // No verdict, no line: as in `lostTargets`, the panels must still render.
      }
    }
    if (setsEqual(gone, lastGone)) return lastGone;
    lastGone = gone;
    return gone;
  });

  return {
    isTargetLost: (id) => lostTargetIds.has(id),
    isTextGone: (id) => goneIds.has(id),
  };
}
