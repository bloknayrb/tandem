/** The environment the launched Claude Code starts with. */

import { TANDEM_DESKTOP_ACP_TOKEN_ENV } from "../../shared/acp/contract.js";
import { OWNER_HANDLE_ENV, OWNER_HANDLE_URL_ENV } from "../../shared/owner-handle.js";
import { isTauriSidecar } from "../platform.js";

/**
 * The desktop-only variables that must NOT reach the auto-launched session
 * (#1787 review).
 *
 * `sidecar.rs`'s `sidecar_env_pairs` sets both on the sidecar child, and
 * `tauri-plugin-shell` never calls `env_clear()`, so without this they reach
 * the launched Claude Code and every command run inside it. That is the same
 * inheritance that makes `TANDEM_TAURI_SIDECAR` unusable as a provenance
 * discriminant (see `isTauriSidecar` in `platform.ts`) — but where that was
 * fixed by deriving `flavor` from argv, the DIRECTORY the flavor is compared
 * against still came from the inherited variable, so an npm `tandem` in an
 * auto-launched session resolved the DESKTOP's app-data root, derived
 * `flavor: "npm"`, read a `"desktop"` stamp there and `process.exit(1)` — while
 * `refusalMessage` told the user to "Set TANDEM_APP_DATA_DIR", a variable they
 * never set and cannot see. `tandem doctor` and `tandem setup --apply` read and
 * wrote that root for the same reason.
 *
 * `TANDEM_DATA_DIR` (the resource/sample base) goes with it: it takes the same
 * value from the same call and has the same inheritance.
 *
 * **`TANDEM_TAURI_SIDECAR` is deliberately NOT in this list.** Its existing
 * consumers (`integrations/apply.ts`, `cli/doctor.ts`) read it as a soft "am I
 * under the desktop app" hint and nothing keys a destructive decision on it;
 * removing it here would be a behaviour change outside this fix, and the
 * provenance decisions that matter already use argv.
 */
export const DESKTOP_ONLY_ENV_KEYS = ["TANDEM_APP_DATA_DIR", "TANDEM_DATA_DIR"] as const;

/**
 * Tandem's own secrets, which must not reach the launched Claude Code or any
 * shell command it runs (#1822 item 4).
 *
 * **A denylist, never an allowlist.** An allowlist would silently drop what
 * Claude Code itself needs from the user's environment — `PATH`,
 * `HOME`/`USERPROFILE`, proxy variables, `ANTHROPIC_*`, `CLAUDE_*` — and break
 * launches in ways no Tandem test would see.
 *
 * - `TANDEM_AUTH_TOKEN` — the sidecar's bearer token (`sidecar.rs` sets it).
 * - `CLAUDE_PLUGIN_OPTION_AUTH_TOKEN` — the same token under the plugin-option
 *   name, which `resolveAuthTokenCandidate` ranks above `TANDEM_AUTH_TOKEN`.
 * - `TANDEM_SENTRY_DSN` — the operator's crash-reporting DSN.
 *
 * - `TANDEM_OWNER_HANDLE` — the owner handle (#2358 PR 3a, R5.1). Stripped
 *   unconditionally (Ruling I) so the child never inherits one from this
 *   server's environment; its bridge gets one only from the run MCP config.
 * - `TANDEM_OWNER_HANDLE_URL` — not a secret: stripped so that only the
 *   launcher's own `--mcp-config` entry can supply it (R2.2).
 *
 * Nothing the launched session starts needs the env copy on the desktop's
 * loopback bind: loopback requests skip bearer auth (`auth/middleware.ts`),
 * and every config-spawned bridge or shim carries the token in its OWN config
 * `env` (`integrations/apply.ts`, `cowork_installer.rs`), which is not this
 * inheritance.
 */
export const TANDEM_SECRET_ENV_KEYS = [
  "TANDEM_AUTH_TOKEN",
  "CLAUDE_PLUGIN_OPTION_AUTH_TOKEN",
  "TANDEM_SENTRY_DSN",
  TANDEM_DESKTOP_ACP_TOKEN_ENV,
  OWNER_HANDLE_ENV,
  OWNER_HANDLE_URL_ENV,
] as const;

/**
 * One-shot start-up signals the desktop shell hands THIS server, which mean
 * nothing to the launched Claude Code (#2479).
 *
 * - `TANDEM_OPEN_FILE` — the document the user double-clicked to cold-start
 *   the app (`sidecar.rs`, first spawn only; an npm `tandem` honours a
 *   hand-exported one the same way, `.env.example`, and the strip covers
 *   that too). Inherited, a `tandem` started from the launched session's
 *   shell would open that document again, and every command the session runs
 *   could read a path the user never gave it.
 * - `TANDEM_DEFER_LAUNCHER` — the start-at-login deferral (#1236). It is
 *   honoured only beside `TANDEM_TAURI_SIDECAR=1`, which is deliberately
 *   still inherited (see {@link DESKTOP_ONLY_ENV_KEYS}), so a `tandem` started
 *   from the launched session's shell would read both and hold its own
 *   launcher for a Start its user has no reason to press.
 *
 * Both are read only by `src/server/index.ts` and
 * `launcher/initial-reason.ts`, at this server's own start. This is not the
 * fix for third-party variables in the user's environment: whether those
 * reach the launched session is #2479's open decision, and
 * `docs/spikes/launcher-child-env.md` holds its facts.
 */
export const SIDECAR_SIGNAL_ENV_KEYS = ["TANDEM_OPEN_FILE", "TANDEM_DEFER_LAUNCHER"] as const;

/**
 * The environment the launched Claude Code is spawned with: ours, minus
 * {@link DESKTOP_ONLY_ENV_KEYS}, {@link TANDEM_SECRET_ENV_KEYS} and
 * {@link SIDECAR_SIGNAL_ENV_KEYS} — and, for
 * the Tauri sidecar only, minus `NODE_ENV`.
 *
 * `NODE_ENV` is set to `production` on the packaged sidecar by `sidecar.rs`
 * (#1822 item 6) for the server's OWN sake. Inherited by the launched Claude,
 * it would make an `npm install` run in the user's project skip
 * devDependencies. The strip keys on argv ({@link isTauriSidecar}), never on
 * the inherited `TANDEM_TAURI_SIDECAR`, so an npm `tandem` keeps the user's
 * own `NODE_ENV` untouched.
 *
 * A copy, never a mutation of `process.env` — this server still needs the
 * data-dir variables for its own `resolveAppDataDir()`, and the token.
 *
 * On Windows the match ignores case. Win32 looks a variable up without regard
 * to case, so a `tandem_auth_token` set in the user's own environment is read
 * as `TANDEM_AUTH_TOKEN` (and a later set of that name may keep the existing
 * spelling), while `{ ...process.env }` copies each name as it was spelled. An
 * exact-case delete would leave that copy in the launched Claude's environment.
 * Elsewhere names are case-sensitive, so only the exact names are removed.
 */
export function childEnv(
  base: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const strip = new Set<string>([
    ...DESKTOP_ONLY_ENV_KEYS,
    ...TANDEM_SECRET_ENV_KEYS,
    ...SIDECAR_SIGNAL_ENV_KEYS,
  ]);
  if (isTauriSidecar(argv)) strip.add("NODE_ENV");
  const ignoreCase = platform === "win32";
  for (const key of Object.keys(env)) {
    if (strip.has(ignoreCase ? key.toUpperCase() : key)) delete env[key];
  }
  return env;
}

/**
 * {@link childEnv}, plus the variable that makes a Claude Code that refuses to
 * start say so on stdout, with a reason (#2339; `startRefusalReasonOf`). Only the
 * launcher reads that answer, so the managed agents, which also start from
 * `childEnv`, don't get it. Commands the session runs inherit it, where it
 * changes only a nested `claude -p` that also asks for stream-json.
 */
export function launchedClaudeEnv(...args: Parameters<typeof childEnv>): NodeJS.ProcessEnv {
  return { ...childEnv(...args), CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1" };
}
