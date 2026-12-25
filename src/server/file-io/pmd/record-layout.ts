/**
 * Record a file's page layout again after a save changed its body (LAYOUT
 * 10.3), so a file that carried its pages goes on carrying them.
 *
 * The record is a stranger's module's output, written into the user's file, so
 * it is not taken on trust: each line must have the shape of a record (LAYOUT
 * 10.1), the file without it must be the merged file to the byte, and the
 * module must read the finished file as valid with a layout that is its own.
 */
import { serializeContainer, withoutLayout, withSection } from "./container.js";
import { PmdLayout, prepareForLayout, type WasmModule } from "./layout-engine.js";

/** The layout version this module records (LAYOUT 1.1). */
export const LAYOUT_VERSION_LINE = "version 1";

const RECORD_NAMES =
  /^(?:face|page|rect|font|text|image|anchor|comment|field|heading|link|block|marker|lang)(?: |$)/;
// Control characters, and the line ends another reader could split on.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]/;

/** Are these the lines of a layout section, first to last? */
export function isLayoutRecord(lines: readonly string[]): boolean {
  const [first, ...rest] = lines;
  return (
    first === LAYOUT_VERSION_LINE &&
    rest.length > 0 &&
    rest.every((l) => RECORD_NAMES.test(l) && !UNSAFE.test(l))
  );
}

/**
 * `text` (which has no layout section) with its layout recorded, or null when
 * the file has a problem that keeps the module from recording a good one.
 * Throws `PmdEngineError` as the module does.
 */
export function recordLayout(module: WasmModule, text: string): string | null {
  // Images the pages view would not draw are swapped for boxes of their size,
  // as there; if that moved anything, the last check below sees it.
  const prepared = prepareForLayout(text);
  if (!prepared.ok || prepared.hadLayout) return null;
  const layout = new PmdLayout(module, prepared.text);
  if (!layout.verdict.valid) return null;
  const lines = layout.record().split("\n");
  if (!isLayoutRecord(lines)) return null;
  const recorded = serializeContainer(withSection(prepared.container, "layout", lines));
  if (withoutLayout(recorded) !== text) return null;
  const { valid, recorded: read, stale } = new PmdLayout(module, recorded).verdict;
  return valid && read && !stale ? recorded : null;
}
