import { mount } from "svelte";
import { installGlobalContextMenuPolicy } from "./context-menu-policy";
import { initializeStore } from "./hooks/useModels.svelte";
import { installInputMode } from "./input-mode";
import Root from "./Root.svelte";
import { initCrashReporting } from "./sentry";
import { installUpdateLock } from "./updates/update-lock.svelte";
import "./actions/scroll-fade.css";
import "./finger-areas.css";
import "./shell/console-theme.css";
import "./shell/console-document.css";
import "./shell/console-slate.css";
import "./shell/console-popup.css";
import "./shell/console-windows.css";
import "./shell/console-keys.css";
import "./shell/console-touch.css";

// Global context-menu allowlist (#994) — installed once, for the app's
// lifetime, before mount. Suppresses the WebView's default menu everywhere
// except the allowlisted surfaces; see context-menu-policy.ts.
installGlobalContextMenuPolicy();

// Whether a finger or a mouse made the last press.
installInputMode();

// Before mount, so its key listeners come before every component's (#2868).
installUpdateLock();

// Crash reporting (#921) — opt-in, off by default. Self-gates on the Tauri
// WebView + an operator-configured DSN; a no-op in plain-browser builds and
// when telemetry is disabled. Fire-and-forget so it never delays first paint.
void initCrashReporting();

// Models registry (#1123 M2): reconcile localStorage → the server authority once,
// settle the CRUD gate, then load the store. Fire-and-forget: only a cheap localStorage check
// runs synchronously; the network round-trips never block first paint.
void initializeStore();

mount(Root, { target: document.getElementById("root")! });

// UI element inspector bridge — dev builds only, and only inside the Tauri
// WebView. `import.meta.env.DEV` is what keeps the two `@tauri-ui-inspector/*`
// devDependencies out of the production bundle: the module's own imports are
// dynamic, so Vite drops this whole branch (and them) from a `npm run build`.
// Fire-and-forget, after mount — the picker attaches to live DOM, and nothing
// about it should delay first paint. See ./tauri/ui-inspector.ts.
if (import.meta.env.DEV) {
  void import("./tauri/ui-inspector").then(({ installUiInspector }) => installUiInspector());
}
