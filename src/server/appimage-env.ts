import { isAppImageMountPath } from "./integrations/node-binary.js";

/**
 * The GStreamer settings the Linux AppImage makes for Tandem's own window
 * (#2575): where its bundled sound plugins are (set by the AppImage's start
 * script) and where their registry is cached (set by `src-tauri/src/appimage.rs`).
 *
 * The server plays no sound, but everything it starts inherits its
 * environment, Claude Code included, and a program Claude runs would then load
 * the AppImage's plugins instead of the system's. So the server drops them.
 *
 * Only what the AppImage set goes: a `GST_DEBUG` or a registry someone chose
 * themselves is theirs. `LD_LIBRARY_PATH`, which the AppImage also sets, stays:
 * the bundled Node, which the server starts again for its own helpers, may need
 * the libraries bundled with it.
 */
const TANDEM_REGISTRY = /\/com\.tandem\.editor\/gstreamer-registry\.bin$/;

export function dropAppImageMediaEnv(env: NodeJS.ProcessEnv): void {
  if (!env.APPDIR) return;
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith("GST_") || value === undefined) continue;
    const ours =
      isAppImageMountPath(value, env) ||
      name === "GST_REGISTRY_REUSE_PLUGIN_SCANNER" ||
      (name === "GST_REGISTRY" && TANDEM_REGISTRY.test(value));
    if (ours) delete env[name];
  }
}
