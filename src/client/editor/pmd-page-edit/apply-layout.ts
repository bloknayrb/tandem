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
import { modelsFor, pairedBlocks } from "./layout-decorations.js";
import { type PageEditMeta, pmdPageEditKey } from "./plugin.js";
import { loadUnderlay, releaseUnderlay, strippedLists } from "./underlay.js";

export type ApplyResult =
  | { kind: "applied"; pages: PmdPages; runs: RunsReply }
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
        | "stale";
    };

/** Whether the server offers editing on pages to `engine`. */
export function offeredTo(pages: PmdPages, engine: PmdPagesEngine | null): boolean {
  return engine !== null && pages.editOnPages.includes(engine);
}

const BEHIND_TRIES = 40;
const BEHIND_WAIT_MS = 250;

export async function applyPageLayout(
  editor: Editor,
  documentId: string,
  ydoc: Y.Doc,
  alive: () => boolean = () => true,
  engine: PmdPagesEngine | null = windowEngine(),
): Promise<ApplyResult> {
  const clear = () => {
    if (!editor.isDestroyed)
      editor.view.dispatch(
        editor.state.tr.setMeta(pmdPageEditKey, { clear: true } satisfies PageEditMeta),
      );
  };
  let answer = await fetchPmdPages(documentId, Y.encodeStateVector(ydoc));
  for (let i = 0; i < BEHIND_TRIES && answer.ok && "behind" in answer && alive(); i++) {
    await new Promise((r) => setTimeout(r, BEHIND_WAIT_MS));
    answer = await fetchPmdPages(documentId, Y.encodeStateVector(ydoc));
  }
  const refuse = (reason: Extract<ApplyResult, { kind: "refused" }>["reason"]): ApplyResult => {
    clear();
    return { kind: "refused", reason };
  };
  if (!alive()) return refuse("stale");
  if (!answer.ok) return refuse("no-pages");
  if ("behind" in answer) return refuse("behind");
  const pages = answer.pages;
  if (!offeredTo(pages, engine)) return refuse("not-offered");
  // Rule 1: only a layout of the editor's own text, merged and with no conflict.
  if (!pages.live || pages.unmerged || !pages.hits) return refuse("not-live");
  const faces = await syncPmdFaces(documentId, pages.key, alive);
  if (faces !== "loaded") return refuse(faces === "stale" ? "stale" : "faces");
  const runs = await loadRuns(documentId, pages.key, 0, pages.pages, fetch, true);
  if (!runs || runs.key !== pages.key) return refuse("runs");
  if (!alive() || editor.isDestroyed) return refuse("stale");
  const families = new Map<number, string[]>();
  for (const b of runs.blocks) {
    const list = b.runs.map((r) => familyFor(documentId, runs.faces[r.face] ?? ""));
    if (list.some((f) => f === null)) continue; // a face not loaded: that block flows
    families.set(b.ordinal, list as string[]);
  }
  const blocks = runs.blocks.filter((b) => families.has(b.ordinal));
  const applied = { key: pages.key, blocks, models: modelsFor(editor.state.doc, blocks) };
  // Each page without exactly the blocks paired on it now (plan §1).
  const before = pairedBlocks(editor.state.doc, applied);
  const lists = strippedLists(before, pages.pages);
  const underlay = await loadUnderlay(documentId, pages, lists, alive);
  if (!underlay) return refuse("underlay");
  const fail = (reason: "stale" | "faces"): ApplyResult => {
    releaseUnderlay(underlay);
    return refuse(reason);
  };
  if (!alive() || editor.isDestroyed) return fail("stale");
  // An edit while the drawings loaded may pair a block they still draw: refuse.
  const asked = new Set(before.map((b) => b.ordinal));
  if (pairedBlocks(editor.state.doc, applied).some((b) => !asked.has(b.ordinal)))
    return fail("stale");
  // The face set must still be held: a swap meanwhile drops every decoration.
  const held = heldFaceSet(documentId);
  if (held === null || !holdsFaceSet(documentId, held)) return fail("faces");
  const meta: PageEditMeta = { apply: { applied, families, underlay } };
  editor.view.dispatch(editor.state.tr.setMeta(pmdPageEditKey, meta));
  return { kind: "applied", pages, runs };
}
