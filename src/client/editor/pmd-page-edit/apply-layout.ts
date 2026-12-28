/**
 * Bring a `.pmd`'s live layout onto its editable pages (plan step 4 §1):
 * fetch the live layout for the editor's state, its rebuilt faces and its
 * runs, and dispatch them to the page-editing plugin, only when every
 * condition for applying runs holds. Any other answer leaves the plugin
 * cleared, so the pages show as pictures and the text stays editable in the
 * Text view.
 *
 * The window's engine must be one the server offers (the pages reply's
 * `editOnPages`, rule 7): the client holds no build-time switch of its own
 * for this, so the test-only harness lights it from the server alone.
 */
import type { Editor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import type { PmdPagesEngine } from "../../../shared/pmd/edit-on-pages.js";
import {
  familyFor,
  heldFaceSet,
  holdsFaceSet,
  syncPmdFaces,
  windowEngine,
} from "../../utils/pmd-faces.js";
import { fetchPmdPages, type PmdPages } from "../../utils/pmd-pages.js";
import { loadRuns, type RunsReply } from "../../utils/pmd-runs.js";
import { type AppliedLayout, modelsFor, pairedBlocks } from "./layout-decorations.js";
import { type PageEditApply, type PageEditMeta, pmdPageEditKey } from "./plugin.js";
import {
  loadUnderlay,
  MAX_UNDERLAY_PAGES,
  releaseUnderlay,
  strippedLists,
  type Underlay,
} from "./underlay.js";

export type ApplyResult =
  | { kind: "applied"; pages: PmdPages; runs: RunsReply }
  /** An input method was composing at the end: nothing applied, ask again later (plan §9). */
  | { kind: "busy" }
  | {
      kind: "refused";
      reason:
        | "not-offered"
        | "not-live"
        | "behind"
        | "no-pages"
        | "faces"
        | "runs"
        | "underlay"
        | "too-long"
        | "stale";
    };

/** Whether the server offers editing on pages to `engine`. */
export function offeredTo(pages: PmdPages, engine: PmdPagesEngine | null): boolean {
  return engine !== null && pages.editOnPages.includes(engine);
}

const BEHIND_TRIES = 40;
const BEHIND_WAIT_MS = 250;

type Reason = Extract<ApplyResult, { kind: "refused" }>["reason"];

/** The live pages for the editor's state, waiting out `behind`; a reason on any refusal. */
async function livePages(
  documentId: string,
  ydoc: Y.Doc,
  alive: () => boolean,
  engine: PmdPagesEngine | null,
): Promise<PmdPages | Reason> {
  let answer = await fetchPmdPages(documentId, Y.encodeStateVector(ydoc));
  for (let i = 0; i < BEHIND_TRIES && answer.ok && "behind" in answer && alive(); i++) {
    await new Promise((r) => setTimeout(r, BEHIND_WAIT_MS));
    answer = await fetchPmdPages(documentId, Y.encodeStateVector(ydoc));
  }
  if (!alive()) return "stale";
  if (!answer.ok) return "no-pages";
  if ("behind" in answer) return "behind";
  const pages = answer.pages;
  if (!offeredTo(pages, engine)) return "not-offered";
  // Rule 1: only a layout of the editor's own text, merged and with no conflict.
  if (!pages.live || pages.unmerged) return "not-live";
  // No hit data: nothing to pair words against, for this layout.
  if (!pages.hits) return "not-offered";
  return pages;
}

/** Each answer block's run families, by ordinal; a block with a face not loaded is left out (it flows). */
function familiesOf(documentId: string, runs: RunsReply): Map<number, string[]> {
  const families = new Map<number, string[]>();
  for (const b of runs.blocks) {
    const list = b.runs.map((r) => familyFor(documentId, runs.faces[r.face] ?? ""));
    if (list.some((f) => f === null)) continue;
    families.set(b.ordinal, list as string[]);
  }
  return families;
}

export async function applyPageLayout(
  editor: Editor,
  documentId: string,
  ydoc: Y.Doc,
  alive: () => boolean = () => true,
  engine: PmdPagesEngine | null = windowEngine(),
): Promise<ApplyResult> {
  // A refusal changes nothing on screen: a layout already applied stays
  // (still exact for every block it pairs), and the caller decides whether to
  // ask again or end the mode, which takes the plugin down with everything.
  const refuse = (reason: Reason): ApplyResult => ({ kind: "refused", reason });
  // Nothing fetched or decoded while an input method composes: asked again later.
  if (editor.view.composing) return { kind: "busy" };
  // The layout is of the text as it is now: a block edited before dispatch
  // would be unpaired and collapsed, hiding what was just typed.
  const fetchedDoc = editor.state.doc;
  const pages = await livePages(documentId, ydoc, alive, engine);
  if (typeof pages === "string") return refuse(pages);
  const sized = pageCountReason(pages);
  if (sized) return refuse(sized);
  const faceSet = await loadFaces(documentId, pages.key, alive);
  if (faceSet.kind !== "loaded") return faceSet;
  const runs = await loadAllRuns(documentId, pages.key, pages.pages);
  if (!runs || runs.key !== pages.key) return refuse("runs");
  if (!alive() || editor.isDestroyed) return refuse("stale");
  const families = familiesOf(documentId, runs);
  const blocks = runs.blocks.filter((b) => families.has(b.ordinal));
  const applied = { key: pages.key, blocks, models: modelsFor(editor.state.doc, blocks) };
  // Each page without exactly the blocks paired on it now (plan §1).
  const before = pairedBlocks(editor.state.doc, applied);
  // Nothing to place (runs withheld past the word cap, or no face loaded):
  // applied, it would hide every block and leave nothing editable.
  if (before.length === 0) return refuse("runs");
  const underlay = await loadUnderlay(documentId, pages, strippedLists(before, pages.pages), alive);
  if (!underlay) return refuse("underlay");
  const reason = stillGood(editor, documentId, fetchedDoc, applied, before, faceSet.set, alive);
  if (reason) {
    releaseUnderlay(underlay);
    return refuse(reason);
  }
  return (
    dispatchLayout(editor, { applied, families, underlay }) ?? { kind: "applied", pages, runs }
  );
}

/** Dispatches the layout to the plugin; any answer but null means it was not taken (its images released). */
function dispatchLayout(
  editor: Editor,
  apply: PageEditApply & { underlay: Underlay },
): ApplyResult | null {
  const { underlay } = apply;
  const meta: PageEditMeta = { apply };
  // Never rebuilt mid-composition: decorations rebuilt from offsets read
  // before the composed text would land in the wrong places.
  if (editor.view.composing) {
    releaseUnderlay(underlay);
    return { kind: "busy" };
  }
  editor.view.dispatch(editor.state.tr.setMeta(pmdPageEditKey, meta));
  // A plugin's filterTransaction can drop the meta: its page images are then
  // nobody's, and are released here.
  if (pmdPageEditKey.getState(editor.state)?.layout?.underlay === underlay) return null;
  releaseUnderlay(underlay);
  return { kind: "refused", reason: "stale" };
}

/** Before anything is sized by the page count, which the reply carries. */
function pageCountReason(pages: PmdPages): Reason | null {
  if (pages.pages < 1) return "no-pages";
  return pages.pages > MAX_UNDERLAY_PAGES ? "too-long" : null;
}

/** Most pages one runs request may cover (the route's `MAX_RUN_PAGES`; a test pins the two). */
export const RUN_PAGES_PER_ASK = 16;

/**
 * Every page's runs, asked in spans the route accepts. Each block comes whole
 * in every span it has a run on, so blocks are kept once by ordinal. Null if
 * any span fails or names another key.
 */
async function loadAllRuns(
  documentId: string,
  key: string,
  pageCount: number,
): Promise<RunsReply | null> {
  if (pageCount < 1) return null;
  let first: RunsReply | null = null;
  const blocks = new Map<number, RunsReply["blocks"][number]>();
  for (let from = 0; from < pageCount; from += RUN_PAGES_PER_ASK) {
    const count = Math.min(RUN_PAGES_PER_ASK, pageCount - from);
    const r = await loadRuns(documentId, key, from, count, fetch, true);
    if (!r || r.key !== key) return null;
    // Every span answers from one record: different (or emptied) faces mean
    // the record changed between them (a conflict now, the word cap).
    if (first && JSON.stringify(r.faces) !== JSON.stringify(first.faces)) return null;
    first ??= r;
    for (const b of r.blocks) if (!blocks.has(b.ordinal)) blocks.set(b.ordinal, b);
  }
  if (!first) return null;
  return { ...first, blocks: [...blocks.values()].sort((a, b) => a.ordinal - b.ordinal) };
}

/** The document's faces loaded for `key`, and the set the families are read from. */
async function loadFaces(
  documentId: string,
  key: string,
  alive: () => boolean,
): Promise<
  { kind: "loaded"; set: string } | { kind: "refused"; reason: Reason } | { kind: "busy" }
> {
  const faces = await syncPmdFaces(documentId, key, alive);
  // Overtaken by another sync of the same document's faces (the pages
  // session's, on its own new layout): asked again, not counted as a refusal.
  if (faces === "stale") return alive() ? { kind: "busy" } : { kind: "refused", reason: "stale" };
  if (faces !== "loaded") return { kind: "refused", reason: "faces" };
  // A swap before dispatch is caught against this.
  const set = heldFaceSet(documentId);
  return set === null ? { kind: "refused", reason: "faces" } : { kind: "loaded", set };
}

/** After the drawings loaded: null when the layout may still be applied, else why not. */
function stillGood(
  editor: Editor,
  documentId: string,
  fetchedDoc: PmNode,
  applied: AppliedLayout,
  before: readonly { ordinal: number }[],
  faceSet: string,
  alive: () => boolean,
): Reason | null {
  if (!alive() || editor.isDestroyed || !editor.state.doc.eq(fetchedDoc)) return "stale";
  // The drawings were stripped of exactly the blocks paired before they
  // loaded. An edit meanwhile that pairs another (still drawn) or unpairs one
  // (drawn by neither layer, and collapsed at dispatch) makes them wrong.
  const asked = [...new Set(before.map((b) => b.ordinal))].sort((a, b) => a - b);
  const now = [...new Set(pairedBlocks(editor.state.doc, applied).map((b) => b.ordinal))].sort(
    (a, b) => a - b,
  );
  if (asked.length !== now.length || asked.some((o, i) => o !== now[i])) return "stale";
  // The same face set, still held: a swap meanwhile drops the families named.
  if (heldFaceSet(documentId) !== faceSet || !holdsFaceSet(documentId, faceSet)) return "faces";
  return null;
}
