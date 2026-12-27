/**
 * Whether this server offers a `.pmd`'s rebuilt faces at all (ADR-063 rule 7):
 * read by `GET /api/pmd/fonts` and by the pages worker, which reads a layout's
 * font assets only when they are.
 */
import {
  editOnPagesAnywhere,
  PMD_EDIT_ON_PAGES,
  type PmdPagesEngine,
} from "../../shared/pmd/edit-on-pages.js";
import { isTauriSidecar } from "../platform.js";

/** The desktop app's engine, which the server knows; elsewhere the window's browser decides. */
function sidecarEngine(platform: NodeJS.Platform = process.platform): PmdPagesEngine | null {
  if (platform === "win32") return "msedge";
  if (platform === "darwin") return "webkit";
  return null; // WebKitGTK is never offered editing on pages.
}

export function fontsOffered(
  flags: Record<PmdPagesEngine, boolean> = PMD_EDIT_ON_PAGES,
  sidecar = isTauriSidecar(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!sidecar) return editOnPagesAnywhere(flags);
  const engine = sidecarEngine(platform);
  return engine !== null && flags[engine];
}

/** Whether the pages worker reads each layout's font assets: exactly when faces are offered. */
export function workerReadsFonts(): boolean {
  return fontsOffered();
}

/**
 * Whether this server offers a layout's runs (`GET /api/pmd/runs`, plan step
 * 1): its own name, read by the route and the live merge (the worker matches
 * only when a live job carries the editor's blocks), so the runs and the
 * faces cannot drift apart without a change here. Runs are only
 * of use with the rebuilt faces, so the answer is the same today.
 */
export function runsOffered(
  flags: Record<PmdPagesEngine, boolean> = PMD_EDIT_ON_PAGES,
  sidecar = isTauriSidecar(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  return fontsOffered(flags, sidecar, platform);
}
