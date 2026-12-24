/**
 * Synchronous Tauri-runtime detection. Tauri v2 exposes `__TAURI_INTERNALS__`
 * on `window`; v1's `__TAURI__` global is legacy. This check is intentionally
 * sync so a component can decide at render time whether to show a desktop-only
 * control without a round-trip.
 *
 * Kept apart from `./invoke.ts`: many tests mock both modules, and one file
 * would make the second mock replace the first.
 */
export function isTauriRuntime(): boolean {
  try {
    return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  } catch {
    return false;
  }
}
