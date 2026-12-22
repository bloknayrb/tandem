/**
 * Shared helper for opening server-emitted file paths (changelog,
 * workflows.md, etc.) via the `/api/open` route.
 *
 * Server paths come from `/api/info` and route through
 * `resolveAndValidatePath` on the server, so no client-side path validation
 * is needed here. Each caller decides what to do with the result — the
 * helper deliberately does NOT call any close/dismiss callback because the
 * SettingsModal closes itself on success while the SettingsAboutTab keeps
 * the modal open after opening documentation.
 */
import { API_OPEN, API_REPLAY_TUTORIAL } from "../../shared/api-paths";
import { DOCX_EXTENSION, SUPPORTED_EXTENSIONS } from "../../shared/constants";
import { API_BASE } from "./fileUpload";
import { responseErrorMessage } from "./response-error";

export type OpenServerPathResult = { ok: true } | { ok: false; error: string };

/**
 * Whether `/api/open` would accept this server path's extension. In a release
 * the server's check (`assertSupportedExtension`) runs on the same allowlist,
 * so a path that fails here would only come back `UNSUPPORTED_FORMAT`. Used to keep a button
 * off screen rather than offer an open that cannot succeed, e.g. the bare
 * `LICENSE` of a dev or npm tree. Either separator, since the path comes from
 * the server host and may be a Windows path.
 */
export function hasOpenableExtension(filePath: string): boolean {
  const ext = /\.[^./\\]+$/.exec(filePath)?.[0].toLowerCase();
  return ext !== undefined && SUPPORTED_EXTENSIONS.has(ext);
}

/** Whether this names a Word file, which gets its own refusal message (ADR-060). */
export function isWordFile(fileName: string): boolean {
  return fileName.toLowerCase().endsWith(DOCX_EXTENSION);
}

export async function openServerPath(
  filePath: string,
  options: {
    readOnly?: boolean;
    /** Force-reload from disk, discarding unsaved edits. Annotations are kept
     *  and re-anchored (#2269). No client caller passes it since Replay
     *  tutorial moved to its own route (#2605). */
    force?: boolean;
    notFoundMessage?: string;
    failureMessage?: string;
  } = {},
): Promise<OpenServerPathResult> {
  const {
    readOnly = false,
    force = false,
    notFoundMessage = "File not found.",
    failureMessage = "Failed to open file.",
  } = options;
  try {
    const res = await fetch(`${API_BASE}${API_OPEN}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filePath, readOnly, force }),
    });
    if (!res.ok) {
      let msg = failureMessage;
      try {
        const data = (await res.json()) as { message?: string };
        if (data.message) msg = data.message;
      } catch {
        // ignore JSON parse failure
      }
      if (res.status === 404) msg = notFoundMessage;
      return { ok: false, error: msg };
    }
    return { ok: true };
  } catch (err) {
    console.warn("[tandem] openServerPath failed:", err);
    return { ok: false, error: "Server unavailable." };
  }
}

export type ReplayTutorialResult =
  | { ok: true; resetSeedIds: string[] }
  | { ok: false; error: string };

/**
 * Settings > Replay tutorial (#2605): `POST /api/replay-tutorial`, which puts
 * welcome.md's original text back (the user's copy goes to Version history),
 * opens it, and resets the tutorial seeds to pending. The server picks the
 * file; nothing is sent.
 */
export async function replayTutorial(): Promise<ReplayTutorialResult> {
  try {
    const res = await fetch(`${API_BASE}${API_REPLAY_TUTORIAL}`, { method: "POST" });
    if (!res.ok) {
      return {
        ok: false,
        error: await responseErrorMessage(res, "Couldn't restart the tutorial."),
      };
    }
    const data = (await res.json().catch(() => null)) as {
      data?: { resetSeedIds?: unknown };
    } | null;
    const ids = data?.data?.resetSeedIds;
    return {
      ok: true,
      resetSeedIds: Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [],
    };
  } catch (err) {
    console.warn("[tandem] replayTutorial failed:", err);
    return { ok: false, error: "Server unavailable." };
  }
}
