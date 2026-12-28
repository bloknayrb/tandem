/**
 * The two rechecks the app window makes once the server is reachable: the
 * first-run answer (a cold-start race can leave it a false negative) and the
 * model list (a boot load that failed while the sidecar was still starting).
 *
 * Moved out of `App.svelte` unchanged (tech-debt plan step D3, step 7). Call it
 * once, during component init: it owns two effects and their latches.
 */
import type { FirstRunNeededState } from "./useFirstRunNeeded.svelte";
import type { ModelsState } from "./useModels.svelte";

export interface ConnectRecheckDeps {
  /** `yjsSync.connected`: true only after a successful `GET /api/info`. */
  connected: () => boolean;
  /** Passed whole, so every read stays live. */
  firstRun: Pick<FirstRunNeededState, "needed" | "refetch">;
  models: Pick<ModelsState, "loaded" | "loadFailed" | "loading" | "reload">;
}

export function createConnectRechecks(deps: ConnectRecheckDeps): void {
  // Boot-race guard for the first-run wizard. The hook's boot fetch fires once at construction with
  // no retry; in the desktop app the WebView loads immediately while the sidecar is still spawning
  // (no `visible:false`, sidecar started on a background task), so a cold-start race can leave
  // `needed=false` permanently. Re-check once the sidecar is confirmed reachable. `deps.connected()`
  // is a sound readiness proxy: the connect path only builds the Hocuspocus provider AFTER a
  // successful `GET :3479/api/info`, so `connected === true` implies `first-run-needed` (registered
  // in the same route pass) is live. Latch only on a SUCCESSFUL refetch (component-scoped,
  // non-reactive) so a transient failure lets a later reconnect retry; dismissal is still respected
  // by the wizard's auto-open rule (`useWizardLifecycle`). Skip entirely once `needed === true`: this recheck exists to recover a
  // false NEGATIVE (the race), not to revalidate a value the wizard is already showing. Without this
  // guard, a transient failure on this second, redundant fetch would unconditionally reset
  // `needed=false` (fetchOnce's error path), yanking an already-auto-opened wizard out from under the
  // user mid-flow.
  // It also runs while `needed === null` (the boot fetch still in flight), and then supersedes that
  // fetch: a boot request that hangs must not hold the answer back. The cost is known and narrow: if
  // this recheck fails, `needed` goes null -> false, which re-runs this effect for one more try, and
  // only a second failure in a row leaves a false negative until the next reconnect.
  let firstRunRecheckedOnConnect = false;
  $effect(() => {
    if (deps.connected() && !firstRunRecheckedOnConnect && deps.firstRun.needed !== true) {
      void deps.firstRun.refetch().then((ok) => {
        if (ok) firstRunRecheckedOnConnect = true;
      });
    }
  });

  // #1123 (R1.1a): the same cold start for the model list. `main.ts` loads it once before mount with
  // no retry, and on a desktop cold start that load is likely to fail while the sidecar spawns; the
  // first-run local-model window is offered only once the list has loaded. So once the server is
  // reachable and a load has FAILED, retry it — once per connection (a later reconnect retries a
  // failed one). Keyed on `loadFailed`, never on "not loaded yet": the boot load waits for
  // `initializeStore`'s one-time reconcile, and a retry fired before that would load the
  // pre-reconcile list. Never while a load is running, and never from the effect body: `reload()`
  // writes `$state` synchronously, so it runs in a promise continuation. Its own continuation, not
  // inside the `firstRun` re-check's `.then` above, which runs only while `needed !== true`. The
  // plain (non-reactive) latch is what stops a failed retry from re-firing this effect against the
  // server in a loop.
  let modelsReloadTriedThisConnection = false;
  $effect(() => {
    if (!deps.connected()) {
      modelsReloadTriedThisConnection = false;
      return;
    }
    if (modelsReloadTriedThisConnection) return;
    if (deps.models.loaded || !deps.models.loadFailed || deps.models.loading) return;
    modelsReloadTriedThisConnection = true;
    void Promise.resolve().then(() => {
      if (!deps.models.loaded && !deps.models.loading) return deps.models.reload();
    });
  });
}
