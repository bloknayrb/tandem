import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_MCP_PORT, TANDEM_SITE_URL } from "../shared/constants.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_DIST = resolve(__dirname, "../server/index.js");

export function runStart(): void {
  if (!existsSync(SERVER_DIST)) {
    console.error(`[Tandem] Server not found at ${SERVER_DIST}`);
    console.error("[Tandem] The installation may be corrupted. Try: npm install -g tandem-editor");
    process.exit(1);
  }

  // Lead with the actionable next step (the URL to open) — `tandem` starts the
  // server but opens no window, so a new user needs to be told where the editor
  // lives. The desktop-app recommendation follows as context, not as an alarming
  // "deprecated" banner ahead of any instruction (#new-user-friction audit).
  //
  // It is a recommendation because the browser UI is KEPT (#1467, decided
  // 2026-08-18) — there is no deprecation to soften. The link deliberately does
  // NOT point at #477, whose title reads "Browser Deprecation": a user following
  // it would land on an issue that contradicts this sentence. #477 removed
  // browser *auto-open*, never the browser UI.
  const editorUrl =
    process.env.TANDEM_URL ?? `http://127.0.0.1:${process.env.TANDEM_MCP_PORT ?? DEFAULT_MCP_PORT}`;
  console.error("[Tandem] Starting server...");
  console.error(`[Tandem] When it's ready, open the editor in your browser at ${editorUrl}`);
  console.error(
    "[Tandem] The desktop app is the primary way to run Tandem — running in a browser " +
      `works but isn't the recommended experience (${TANDEM_SITE_URL}).`,
  );

  // `process.execPath`, not a bare `"node"`. The bare name is resolved through
  // PATH at spawn time, and this process is already running Node — so the
  // interpreter we want is one we can name outright, with no lookup that could
  // miss (or, worse, find a different Node than the one running this CLI). Same
  // reasoning as `integrations/node-binary.ts`, which fixed the equivalent bug
  // in generated MCP entries.
  const proc = spawn(process.execPath, [SERVER_DIST], {
    stdio: "inherit",
    env: process.env,
  });

  proc.on("error", (err) => {
    console.error(`[Tandem] Failed to start server: ${err.message}`);
    process.exit(1);
  });

  proc.on("exit", (code) => {
    process.exit(code ?? 0);
  });

  // Forward signals. `proc.kill()` with no argument sends SIGTERM on Unix,
  // where the server's own handler runs the graceful shutdown (session save,
  // dirty-doc flush, lockfile release). On Windows there are no POSIX signals:
  // it becomes `TerminateProcess`, so the child would die outright with none of
  // that shutdown (#1823 item 4). Ctrl+C there reaches the child directly, from
  // the console, so this process only waits for it to exit.
  //
  // It has to outlive the child, whose console dies with it on Windows. So the
  // listeners already here go first: `when-exit` (loaded by update-notifier)
  // answers a signal by killing this process at once, and its clean-up runs on
  // `exit` as well. `on`, not `once`: with no listener left, a second Ctrl+C
  // would end this process mid-save. The server ignores repeats.
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.removeAllListeners(sig);
    process.on(sig, () => {
      if (process.platform !== "win32") proc.kill();
    });
  }
}
