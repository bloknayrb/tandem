/**
 * Client-side crash reporting (#921).
 *
 * ## Privacy posture: OPT-IN, off by default
 *
 * The WebView only reports to Sentry when the Tauri shell registered the
 * `tauri-plugin-sentry` plugin, which it does **only** when the operator set
 * `TANDEM_SENTRY_DSN` (see `src-tauri/src/sentry_reporting.rs`). When the plugin
 * is absent — every plain-browser (`tandem-editor` npm) launch, and every Tauri
 * launch with no DSN — `Sentry.init` is never called, so `captureException`
 * et al. are inert no-ops. No DSN ever lives in the client bundle: events route
 * through the plugin's Tauri-IPC transport to the Rust SDK, which holds the DSN.
 *
 * ## Why gate on the `sentry_enabled` command
 *
 * The transport from `tauri-plugin-sentry-api`'s `defaultOptions` issues a Tauri
 * `invoke` to hand events to the Rust process. In a plain browser there is no
 * Tauri IPC, and in a Tauri launch with no DSN the plugin is unregistered — in
 * both cases initializing `@sentry/browser` would be pointless (the transport
 * would silently drop or throw). We therefore ask the shell via the
 * `sentry_enabled` command whether reporting is actually on, and only init when
 * it returns `true`. This is the deterministic source of truth (the WebView
 * can't read `TANDEM_SENTRY_DSN`, and a `window.eval` injection would race page
 * load).
 *
 * ## PII scrubbing (`beforeSend` / `beforeBreadcrumb`)
 *
 * Even though the operator opted in, we scrub aggressively before anything
 * leaves the WebView:
 * - absolute home-dir paths in messages → `~/…` (mirrors the Rust scrubber)
 * - `event.server_name` — the machine's hostname — is deleted outright (#2023)
 * - every exception stack frame's `filename` / `abs_path` is redacted the same
 *   way messages are (#2023)
 * - request/console breadcrumbs that could contain document content or API
 *   keys have their messages redacted and their data payloads dropped
 * - the SDK's `dataCollection` is set with every category off
 *   (`SENTRY_DATA_COLLECTION_OFF`): `@sentry/browser` 11 removed
 *   `sendDefaultPii`, and its replacement's defaults collect everything,
 *   including Relay IP inference
 *
 * Document content and annotation bodies are never attached to events by us;
 * this module captures only `Error` objects (stack + message), never editor
 * state.
 */

import type * as SentryBrowser from "@sentry/browser";
import {
  redactPaths,
  redactSecrets,
  SENTRY_DATA_COLLECTION_OFF,
  scrubSentryEvent,
  scrubText,
} from "../shared/scrub-text";

let sentry: typeof SentryBrowser | null = null;

/** True inside the Tauri WebView (where the IPC transport is available). */
function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * Strip personally-identifying data from an outgoing WebView event, in place.
 *
 * A named function passed to `Sentry.init` **by reference** rather than an
 * inline arrow, so a unit test can drive exactly what the hook does — the
 * sidecar's `scrubEvent` (`src/server/sentry.ts`) is shaped the same way for
 * the same reason.
 *
 * [`scrubSentryEvent`] carries the shared surfaces (message, exception values,
 * `server_name`, exception stack-frame paths) and the reasoning for each; it is
 * shared with the sidecar hook precisely so the two cannot drift apart, which
 * is the drift #2023 had to fix. `request` is WebView-only and stays here: the
 * body is dropped outright and the URL scrubbed, since query strings and bodies
 * can carry document content.
 *
 * `scrubText` rather than `redactPaths` alone, because it composes the path and
 * secret redactions and a bundled-asset frame path can carry a token in a query
 * string.
 */
function scrubEvent(event: SentryBrowser.ErrorEvent): SentryBrowser.ErrorEvent {
  scrubSentryEvent(event, scrubText);
  // Drop request bodies / query strings — these can carry doc content.
  if (event.request) {
    event.request.data = undefined;
    if (event.request.url) event.request.url = scrubText(event.request.url);
  }
  return event;
}

/**
 * The `beforeBreadcrumb` hook, named and passed by reference for the same
 * reason as `scrubEvent`. `console` breadcrumbs carry the raw console
 * arguments in `data.arguments` (the SDK's `consoleIntegration`, a default
 * integration), and `fetch`/`xhr` ones carry URLs and request metadata — any
 * of which can hold document text or auth headers — so their messages are
 * scrubbed and their data payloads dropped.
 */
function scrubBreadcrumb(breadcrumb: SentryBrowser.Breadcrumb): SentryBrowser.Breadcrumb {
  if (breadcrumb.message) breadcrumb.message = scrubText(breadcrumb.message);
  if (
    breadcrumb.category === "console" ||
    breadcrumb.category === "fetch" ||
    breadcrumb.category === "xhr"
  ) {
    breadcrumb.data = undefined;
  }
  return breadcrumb;
}

type Integrations = SentryBrowser.BrowserOptions["integrations"];
type Integration = Extract<NonNullable<Integrations>, unknown[]>[number];

/**
 * The plugin's integration list (an array or a function of the defaults, per
 * the SDK's option type) with `ScopeToRust` removed. Exported for its test.
 */
export function withoutScopeToRust(plugin: Integrations, defaults: Integration[]): Integration[] {
  const list = typeof plugin === "function" ? plugin(defaults) : (plugin ?? defaults);
  return list.filter((i) => i.name !== "ScopeToRust");
}

/**
 * Initialise client-side crash reporting. Safe to call unconditionally and
 * exactly once (from `main.ts`): it self-gates on the Tauri WebView and on the
 * plugin being present, and becomes a no-op everywhere else.
 *
 * Failures here are swallowed — telemetry must never break app startup.
 */
export async function initCrashReporting(): Promise<void> {
  if (!isTauri()) return;

  try {
    // Ask the shell whether opt-in crash reporting is actually enabled (DSN
    // configured + plugin registered). False/throw → stay a no-op. Done before
    // loading the SDK so a default (telemetry-off) launch never even imports it.
    const { invoke } = await import("@tauri-apps/api/core");
    const enabled = await invoke<boolean>("sentry_enabled").catch(() => false);
    if (!enabled) return;

    // Dynamic imports so the plain-browser bundle can tree-shake / lazy-load
    // these and so a missing optional dep never hard-fails the app.
    const Sentry = await import("@sentry/browser");
    const { defaultOptions } = await import("tauri-plugin-sentry-api");

    Sentry.init({
      ...defaultOptions,
      // No DSN here on purpose: the plugin's transport (in `defaultOptions`)
      // forwards events to the Rust SDK over IPC, which owns the DSN. If the
      // shell did NOT register the plugin (operator left `TANDEM_SENTRY_DSN`
      // unset), the IPC command is unregistered and events are dropped by the
      // transport — a harmless no-op, matching the opt-in posture.
      // `@sentry/browser` 11 removed `sendDefaultPii`; its replacement
      // `dataCollection` defaults every category ON, so it is passed all-off.
      // `Required<…>` makes an SDK bump that adds a category fail typecheck
      // rather than silently collect it (see `SIDECAR_DATA_COLLECTION`).
      dataCollection: SENTRY_DATA_COLLECTION_OFF satisfies Required<
        NonNullable<SentryBrowser.BrowserOptions["dataCollection"]>
      >,
      // The plugin's list minus `ScopeToRust` (added in plugin 0.9): it copies
      // the browser scope's user, tags, extra and contexts straight to the Rust
      // hub over IPC, past `scrubEvent`, where they would ride on Rust and
      // native-crash events. Nothing sets scope today; this keeps it so.
      integrations: (defaults) => withoutScopeToRust(defaultOptions.integrations, defaults),
      // By reference, not inline — see `scrubEvent` / `scrubBreadcrumb`.
      beforeSend: scrubEvent,
      beforeBreadcrumb: scrubBreadcrumb,
    });

    sentry = Sentry;

    // Capture truly-global failures that bypass the Svelte ErrorBoundary
    // (event handlers, async callbacks, promise rejections).
    window.addEventListener("error", (e) => {
      reportError(e.error ?? e.message, { source: "window.onerror" });
    });
    window.addEventListener("unhandledrejection", (e) => {
      reportError(e.reason, { source: "unhandledrejection" });
    });

    console.info("[sentry] client crash reporting initialised");
  } catch (err) {
    console.warn("[sentry] client init failed (non-fatal):", err);
  }
}

/**
 * Whether client crash reporting is active (Tauri WebView + operator-configured
 * DSN). Used by the Settings → Help & about status row so users can see at a glance
 * whether telemetry is on, without exposing a toggle (the DSN env var is the
 * single source of truth — opt-in, off by default).
 */
export function isCrashReportingEnabled(): boolean {
  return sentry !== null;
}

/**
 * Report an error to Sentry if crash reporting is active; otherwise a no-op.
 * Safe to call from any surface (ErrorBoundary, global handlers) in any
 * environment — guarded so plain-browser builds never touch Sentry.
 */
export function reportError(error: unknown, context?: Record<string, unknown>): void {
  if (!sentry) return;
  try {
    sentry.captureException(error, context ? { extra: context } : undefined);
  } catch {
    // Never let telemetry throw into the app's error path.
  }
}

/**
 * Exposed for unit tests — the scrubbing is the privacy-load-bearing part.
 * The implementations moved to `shared/scrub-text.ts` when the client log
 * (#1439) became a third consumer alongside this file and `server/sentry.ts`,
 * which until then held byte-identical copies; `scrub` stays named here so the
 * existing tests keep their entry point.
 */
export const __test = { scrub: scrubText, redactSecrets, redactPaths, scrubEvent, scrubBreadcrumb };
