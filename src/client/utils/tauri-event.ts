/**
 * The listen/cancel dance for a Tauri event listener whose payload, if any, is
 * a closed enum — never document content. `onEvent` receives the raw payload;
 * a caller that has no use for it ignores the argument (the sidecar-restart
 * pair does), and one that branches on it must treat any unrecognised value
 * as its default (`notification-activated`'s kind, #2360).
 *
 * `@tauri-apps/api/event` is dynamically imported (the client also runs in a
 * plain browser, where the module must never load), so wiring a listener is
 * always a promise chain whose unlisten handle can arrive *after* the component
 * has been destroyed. Getting that wrong leaks a listener across a hot reload.
 *
 * **This is not yet the one implementation, and a fix applied here does not
 * reach the rest.** Exactly four sites route through it — `src/client/App.svelte`
 * (`sidecar-restart-failed`, `notification-activated` since #2168, and
 * `open-integration-wizard` since #1610), `src/client/utils/sidecar-restart-toast.ts`
 * (`sidecar-restarted`), the #1959 pair it was extracted from,
 * `src/client/updates/update-lock.svelte.ts` (`update-stopping`, `update-failed`, #2868) and
 * `src/client/tabs/DocumentTabs.svelte` (`context-menu-action`). Hand-rolled
 * chains against the same dynamic import still live in
 * `src/client/editor/context-menu/install.ts`,
 * `src/client/panels/annotation-context-menu-host.ts`,
 * `src/client/hooks/useUpdaterChannel.svelte.ts`,
 * `src/client/hooks/usePendingUpdateBanner.svelte.ts`,
 * `src/client/utils/pending-update-hint.ts` and
 * `src/client/utils/startup-rejection.ts`. Several carry a payload, a refcount
 * or a token discriminator this signature does not model, so migrating them is
 * a change with its own review, not a rename. Until one of them moves, do not
 * read a guard added below as covering it — in particular the `cancelled`
 * re-check inside the handler is local to this file.
 *
 * That enumeration is pinned by `tests/docs/tauri-event-helper-claims.test.ts`,
 * which sweeps `src/client` for the dynamic import and fails closed on a site
 * this list does not name.
 */

export interface TauriEventModule {
  listen: (event: string, handler: (event?: { payload?: unknown }) => void) => Promise<() => void>;
}

export interface ListenTauriEventDeps {
  /** Usually `() => import("@tauri-apps/api/event")`. */
  loadEvent: () => Promise<TauriEventModule>;
  /** The event name to listen for. */
  event: string;
  /** Called for each occurrence, unless cleanup has already run. */
  onEvent: (payload: unknown) => void;
  /** Injected for tests; defaults to `console.warn`. */
  warn?: (message: string, err: unknown) => void;
  /** Called, after the warning, when the listener could not be wired. */
  onWireFailed?: (err: unknown) => void;
}

/** Wire a Tauri event listener and return its cleanup function. */
export function listenTauriEvent(deps: ListenTauriEventDeps): () => void {
  const warn = deps.warn ?? ((message: string, err: unknown) => console.warn(message, err));
  let cancelled = false;
  let unlisten: (() => void) | null = null;

  deps
    .loadEvent()
    .then(({ listen }) =>
      listen(deps.event, (event) => {
        if (!cancelled) deps.onEvent(event?.payload);
      }),
    )
    .then((un) => {
      if (cancelled) un();
      else unlisten = un;
    })
    .catch((err) => {
      warn(`[App] Failed to wire ${deps.event} listener:`, err);
      if (!cancelled) deps.onWireFailed?.(err);
    });

  return () => {
    cancelled = true;
    unlisten?.();
    unlisten = null;
  };
}
