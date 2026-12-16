import { stat } from "node:fs/promises";
import type { Request, Response } from "express";
import { isLoopback } from "../../auth/middleware.js";
import type { Handler } from "./_shared.js";

export interface InfoHandlerDeps {
  /** Running app version string (APP_VERSION from server.ts). */
  version: string;
  /** Number of MCP tools registered at startup. `null` if private SDK field shape drifted. */
  toolCount: number | null;
  /** MCP SDK version string, baked at build time. */
  mcpSdkVersion: string;
  /** Absolute path to session storage directory (env-paths data root + /sessions). */
  storagePath: string;
  /** Returns the absolute path to the auth token file. */
  getTokenFilePath: () => string;
  /**
   * True when this server's token actually came from the file at
   * `getTokenFilePath()` (#1946). Required, not optional-defaulting-true:
   * optional would fail OPEN — a forgotten wiring keeps reporting an mtime for
   * a file with no reader — while required fails at compile time at every
   * construction site, and `tests/` is typechecked.
   */
  tokenFileIsAuthoritative: () => boolean;
  /**
   * Absolute path to CHANGELOG.md on disk, resolved at server startup.
   * Undefined if the file does not exist (e.g. stripped production builds).
   */
  changelogPath?: string;
  /**
   * Absolute path to docs/workflows.md on disk, resolved at server startup.
   * Undefined if the file does not exist (e.g. stripped production builds).
   */
  workflowsPath?: string;
  /**
   * Absolute path of the welcome.md Replay tutorial restores (#2605). It need not
   * exist yet: the route recreates it. A getter is read per request, so the
   * app-data location is never frozen at boot. Its presence shows the button.
   */
  welcomePath?: string | (() => string | undefined);
  /**
   * Absolute path to the licence text on disk, resolved at server startup:
   * `LICENSE.txt` in the desktop bundle, the bare `LICENSE` in a dev or npm
   * tree. Undefined if neither exists. Consumed by Settings' "View license" link,
   * which offers to open it only when the path has an openable extension.
   */
  licensePath?: string;
  /** Active MCP transport mode. */
  transport?: "http" | "stdio";
  /**
   * This server run's generation id — clients pin it as their Hocuspocus auth
   * token so stale tabs from a previous run are rejected before their Y.Doc
   * state can merge back. Returns null before writeGenerationId() runs.
   */
  getGenerationId?: () => string | null;
  /** Bind host for HTTP transport (e.g. "127.0.0.1"). Undefined for stdio. */
  bindHost?: string;
  /** MCP HTTP port number. Undefined for stdio. */
  bindPort?: number;
}

/** `InfoHandlerDeps.welcomePath`, calling it when it is a getter. */
function readWelcomePath(dep: InfoHandlerDeps["welcomePath"]): string | undefined {
  return typeof dep === "function" ? dep() : dep;
}

/**
 * GET /api/info — returns app metadata for the client About panel.
 *
 * Public fields (always returned): version, toolCount, mcpSdkVersion, transport,
 * changelogPath, workflowsPath, welcomePath, licensePath.
 * Sensitive fields (loopback-only): storagePath, tokenRotatedAt, generationId.
 * `tokenRotatedAt` is additionally omitted — not null — when the token file is
 * not this server's token source (#1946); both client surfaces already gate on
 * `tokenRotatedAt !== undefined`.
 *
 * #1294 note — this route deliberately does NOT apply `scrubPathForCaller` to
 * the four `*Path` fields, and it is the one documented exception to that
 * convention. They are absolute install paths, so they do disclose the username
 * and install layout to a token-holding LAN caller. They are still sent whole
 * because the client hands each one straight back to `POST /api/open`
 * ("View Changelog", "Replay tutorial", "View license", the About panel's workflows link) — a
 * basename would not resolve, so scrubbing them breaks those buttons for every
 * non-loopback browser rather than hardening anything the caller could not
 * already learn from `/api/info`'s version + platform. Recorded as an accepted
 * residual rather than left as the earlier "…is not sensitive" comments, which
 * were simply false.
 *
 * That "breaks those buttons" reason no longer holds on its own: since #1320
 * `enforceLoopbackMutation` refuses a non-loopback `POST /api/open`, so those
 * buttons already fail for a remote browser. What bounds the residual today is
 * that the route is unreachable from another machine while the LAN bind ships
 * dark (ADR-056, `LAN_BIND_ENABLED = false`). A same-machine process connecting
 * from another 127/8 address still counts as non-loopback, and with the token
 * it still gets all four paths.
 */
export function makeInfoHandler(deps: InfoHandlerDeps): Handler {
  return async (req: Request, res: Response): Promise<void> => {
    const loopback = isLoopback(req.socket.remoteAddress);

    // Only meaningful when the token file is the one in use. On a desktop
    // install the token comes from the environment (keychain → sidecar), so
    // the file is stale or absent and we omit the field entirely rather than
    // report someone else's rotation time — or claim "not yet created" about a
    // token that exists. Do not stat at all in that case (#1946).
    const tokenFileAuthoritative = deps.tokenFileIsAuthoritative();
    let tokenRotatedAt: number | null = null;
    if (loopback && tokenFileAuthoritative) {
      const tokenPath = deps.getTokenFilePath();
      try {
        const s = await stat(tokenPath);
        tokenRotatedAt = s.mtimeMs;
      } catch (err) {
        const nodeErr = err as NodeJS.ErrnoException;
        if (nodeErr.code === "ENOENT") {
          // Auth token file not yet created — normal on first install.
          tokenRotatedAt = null;
        } else {
          console.error("[Tandem] /api/info: failed to stat token file:", err);
          tokenRotatedAt = null;
        }
      }
    }

    const body: Record<string, unknown> = {
      version: deps.version,
      toolCount: deps.toolCount,
      mcpSdkVersion: deps.mcpSdkVersion,
      transport: deps.transport ?? "http",
    };

    if (deps.bindHost !== undefined) {
      body.bindHost = deps.bindHost;
    }
    if (deps.bindPort !== undefined) {
      body.bindPort = deps.bindPort;
    }

    // These four are absolute and unscrubbed on purpose — see the accepted
    // residual in the handler docstring above. Included whenever the file exists, except
    // welcomePath, sent even when the file is missing because Replay recreates it (#2605).
    if (deps.changelogPath !== undefined) {
      body.changelogPath = deps.changelogPath;
    }
    if (deps.workflowsPath !== undefined) {
      body.workflowsPath = deps.workflowsPath;
    }
    const welcomePath = readWelcomePath(deps.welcomePath);
    if (welcomePath !== undefined) {
      body.welcomePath = welcomePath;
    }
    if (deps.licensePath !== undefined) {
      body.licensePath = deps.licensePath;
    }

    if (loopback) {
      body.storagePath = deps.storagePath;
      if (tokenFileAuthoritative) {
        body.tokenRotatedAt = tokenRotatedAt;
      }
      // Loopback-only to match its consumer's reach: Hocuspocus binds 127.0.0.1,
      // so only loopback clients can ever use the generation token.
      body.generationId = deps.getGenerationId?.() ?? null;
    }

    res.json(body);
  };
}
