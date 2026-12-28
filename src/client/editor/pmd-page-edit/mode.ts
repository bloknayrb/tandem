/**
 * The "Edit on page" mode's controller (plan step 4 §7): registers the
 * page-editing plugin on the editor, applies the live layout, lays it out
 * again once edits pause, and takes it all down when the mode ends or any
 * step refuses. A refusal ends the mode: the window goes back to the Text
 * view with the reason, never to a page it cannot draw exactly.
 */
import type { Editor } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import type * as Y from "yjs";
import type { PmdPagesEngine } from "../../../shared/pmd/edit-on-pages.js";
import { editScaleChecked } from "../../../shared/pmd/edit-scales.js";
import type { PmdPages } from "../../utils/pmd-pages.js";
import { type ApplyResult, applyPageLayout, offeredTo } from "./apply-layout.js";
import { pmdPageEditKey, pmdPageEditPlugin } from "./plugin.js";
import { WholePixelAdvances } from "./probes.js";
import { MAX_UNDERLAY_PAGES } from "./underlay.js";

/** Quiet time after an edit before the page is laid out again. */
export const RELAYOUT_AFTER_MS = 1500;

/** Refused runs in a row (each asked again) before the mode gives up. */
const MAX_STALE = 5;
/** Busy answers in a row (composition, overtaken face syncs) before giving up: about 30 s. */
const MAX_BUSY = 20;

/** Refusals that say nothing about whether the page can be drawn. */
const TRANSIENT: ReadonlySet<Extract<ApplyResult, { kind: "refused" }>["reason"]> = new Set([
  "stale",
  "behind",
  "no-pages",
  "faces",
  "runs",
  "underlay",
]);

/** Whether the mode may be offered for this answer's page count (the underlay's cap). */
export function pageCountOffered(pages: PmdPages): boolean {
  return pages.pages > 0 && pages.pages <= MAX_UNDERLAY_PAGES;
}

/** The root's CSS zoom, the scale the pass snaps lengths to (1/64 px of it). */
export function cssZoom(): number {
  const z = Number.parseFloat(getComputedStyle(document.documentElement).zoom || "1");
  return Number.isFinite(z) && z > 0 ? z : 1;
}

/** Whether the mode may be offered: the server offers this engine, at a checked scale. */
export function editOffered(
  pages: PmdPages | null,
  engine: PmdPagesEngine | null,
  scale: number,
): boolean {
  return (
    !!pages &&
    engine !== null &&
    offeredTo(pages, engine) &&
    // What applyPageLayout refuses for good ("not-live", "not-offered"): no
    // button for a layout the mode would end on at once.
    pages.live &&
    !pages.unmerged &&
    !!pages.hits &&
    pageCountOffered(pages) &&
    editScaleChecked(engine, scale)
  );
}

export type EditEnd =
  | { kind: "refused"; reason: Extract<ApplyResult, { kind: "refused" }>["reason"] }
  | { kind: "failed" }
  /** The window draws whole-pixel advances (ADR-063 rule 6), so no zoom would help. */
  | { kind: "display" };

/**
 * Starts the mode on `editor`; `onEnd` is called once if it ends by itself.
 * The returned function ends it (and does not call `onEnd`).
 */
export function startPageEdit(
  editor: Editor,
  documentId: string,
  ydoc: Y.Doc,
  onEnd: (why: EditEnd) => void,
): () => void {
  let live = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let again = false;
  let staleRuns = 0;
  let busyRuns = 0;
  let lastStale = false;
  const end = (why: EditEnd | null) => {
    if (!live) return;
    live = false;
    if (timer) clearTimeout(timer);
    editor.off("update", onEdit);
    if (!editor.isDestroyed) editor.unregisterPlugin(pmdPageEditKey);
    // Never inside the dispatch that failed: the caller writes UI state.
    if (why) queueMicrotask(() => onEnd(why));
  };
  // Prepended, so its keys come before the editor's own keymaps.
  editor.registerPlugin(
    pmdPageEditPlugin({
      zoom: () => (live ? cssZoom() : null),
      // Never inside the view update that failed: unregistering the plugin
      // there rebuilds every plugin view mid-dispatch, and y-sync's rebuilt
      // view re-renders from the Y.Doc before it has the keystroke.
      onFail: (err) =>
        queueMicrotask(() =>
          end(err instanceof WholePixelAdvances ? { kind: "display" } : { kind: "failed" }),
        ),
    }),
    (plugin, plugins) => [plugin, ...plugins],
  );
  const apply = (): void => {
    if (running) {
      again = true;
      return;
    }
    running = applyPageLayout(editor, documentId, ydoc, () => live)
      .then((res) => {
        // A race (another face sync, an edit or a new layout during the fetch,
        // the server still behind, one failed request) is asked again after
        // the quiet time, keeping any layout already on screen; only the
        // server no longer offering it, or too many in a row, ends the mode.
        if (res.kind === "refused" && live && TRANSIENT.has(res.reason) && ++staleRuns <= MAX_STALE)
          onUpdate();
        else if (res.kind === "refused" && live) end({ kind: "refused", reason: res.reason });
        else if (res.kind === "busy" && live && ++busyRuns <= MAX_BUSY) onUpdate();
        else if (res.kind === "busy" && live) end({ kind: "refused", reason: "stale" });
        if (res.kind !== "busy") busyRuns = 0;
        if (res.kind === "applied") staleRuns = 0;
        lastStale = res.kind === "refused" && res.reason === "stale";
      })
      .catch(() => end({ kind: "failed" }))
      .finally(() => {
        running = null;
        if (again && live) {
          again = false;
          apply();
        }
      });
  };
  function onUpdate(): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(apply, RELAYOUT_AFTER_MS);
  }
  // The user's own edit: a run it overtook ("stale") says nothing about the
  // page, so it does not count towards giving up. Any other refusal (faces,
  // runs) keeps counting however much anyone types, and a remote edit never
  // resets the count.
  function onEdit({ transaction }: { transaction: Transaction }): void {
    if (lastStale && transaction.getMeta(ySyncPluginKey) === undefined) staleRuns = 0;
    onUpdate();
  }
  editor.on("update", onEdit);
  apply();
  return () => end(null);
}
