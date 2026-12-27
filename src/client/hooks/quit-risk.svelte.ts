/**
 * Asking before this window goes away with changes that exist nowhere else. A
 * closed or reloaded page is asked by the browser. The desktop app's Quit ends
 * the app without a `beforeunload`, so it is told beforehand what quitting
 * would lose, and `src-tauri/src/quit_guard.rs` asks.
 */
import { loadInvoke } from "../tauri/invoke.js";
import { isTauriRuntime } from "../tauri/runtime.js";
import { warnBeforeUnload } from "../utils/warn-before-unload.js";
import { areCopiesPending, hasUnsentChanges } from "./unsent-changes.svelte.js";

export interface QuitRisk {
  /** The server is out of reach, and lacks or had not saved some changes. */
  unsent: boolean;
  /** What this window kept across a server restart is still being handed over. */
  saving: boolean;
  /** Raw Markdown edits not applied to the document yet. */
  drafts: boolean;
}

/** One call at a time: two in flight could arrive in the wrong order. */
let sending = Promise.resolve();

/** Call on every change, and once at start: a reload leaves the old answer behind. */
export function reportQuitRisk(risk: QuitRisk): void {
  if (!isTauriRuntime()) return;
  sending = sending
    .then(async () => {
      const invoke = await loadInvoke();
      await invoke("set_quit_risk", { risk });
    })
    .catch((err) => console.warn("[quit-risk] could not tell the desktop app:", err));
}

/** Settles once the desktop app has everything reported so far. */
export function quitRiskReported(): Promise<void> {
  return sending;
}

/** Call while a component initialises. `hasDrafts`: unapplied raw Markdown edits. */
export function guardUnsavedChanges(hasDrafts: () => boolean): void {
  // Derived one by one, so typing on does not report the same answer again.
  const unsent = $derived(hasUnsentChanges());
  const saving = $derived(areCopiesPending());
  const drafts = $derived(hasDrafts());
  $effect(() => warnBeforeUnload(() => unsent || saving || drafts));
  $effect(() => reportQuitRisk({ unsent, saving, drafts }));
}
