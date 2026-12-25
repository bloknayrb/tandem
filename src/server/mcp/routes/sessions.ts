import path from "node:path";

import type { Request, Response } from "express";

import { API_SESSIONS_CLEAR, API_SESSIONS_DELETE } from "../../../shared/api-paths.js";
import { SUPPORTED_EXTENSIONS } from "../../../shared/constants.js";
import { isStoreReadOnly } from "../../annotations/store.js";
import { isLoopback } from "../../auth/middleware.js";
import { countClosed, forgetAllClosed, forgetClosed } from "../../documents/closed-attribution.js";
import {
  assertLoopbackForMutation,
  assertOriginAllowlisted,
} from "../../integrations/api-routes.js";
import { clearAllSessions, deleteSession, listSessionsMetadata } from "../../session/manager.js";
import { sendApiError } from "./_shared.js";

/** The count is extra: failing to read it must not hide the sessions. */
const closedCount = (): Promise<number> =>
  countClosed().catch((err: unknown) => {
    console.error("[Tandem] Could not count what is kept of closed files:", err);
    return 0;
  });

/**
 * GET /api/sessions — list persisted document sessions with metadata
 * (file path, last-accessed, live annotation count). Read-only.
 *
 * Loopback callers (local UI, local Claude Code) receive the full absolute
 * filePath. Non-loopback authenticated LAN callers receive only the basename
 * so the home-directory layout is not disclosed across the network.
 */
export async function handleListSessions(req: Request, res: Response): Promise<void> {
  try {
    // A session whose format Tandem no longer opens (`.docx`, ADR-061) can't reopen; an HTTP
    // start normally deletes them, and this covers the starts that don't.
    const sessions = (await listSessionsMetadata()).filter((s) =>
      SUPPORTED_EXTENSIONS.has(path.extname(s.filePath).toLowerCase()),
    );
    const loopback = isLoopback(req.socket.remoteAddress);
    const data = loopback
      ? sessions
      : sessions.map((s) => ({ ...s, filePath: path.basename(s.filePath) }));
    // Files with no session, whose AI colours or waiting edits "Clear all" would drop.
    res.json({ data: { sessions: data, closedFiles: loopback ? await closedCount() : 0 } });
  } catch (err: unknown) {
    sendApiError(res, err);
  }
}

/**
 * POST /api/sessions/delete — delete a single persisted session by file path.
 * Mutating: gated on origin allowlist + loopback before any state change.
 */
export async function handleDeleteSession(req: Request, res: Response): Promise<void> {
  if (assertOriginAllowlisted(req, res, API_SESSIONS_DELETE)) return;
  if (assertLoopbackForMutation(req, res)) return;

  if (isStoreReadOnly()) {
    res.status(403).json({ error: "FORBIDDEN", message: "Store is read-only." });
    return;
  }

  const { filePath } = (req.body ?? {}) as Record<string, unknown>;
  if (!filePath || typeof filePath !== "string") {
    res.status(400).json({ error: "BAD_REQUEST", message: "filePath is required" });
    return;
  }
  try {
    await deleteSession(filePath);
    await forgetClosed(filePath);
    res.json({ data: { deleted: true } });
  } catch (err: unknown) {
    sendApiError(res, err);
  }
}

/**
 * POST /api/sessions/clear — delete all persisted document sessions
 * (chat history + upload sessions preserved). Mutating: gated on origin
 * allowlist + loopback before any state change.
 */
export async function handleClearSessions(req: Request, res: Response): Promise<void> {
  if (assertOriginAllowlisted(req, res, API_SESSIONS_CLEAR)) return;
  if (assertLoopbackForMutation(req, res)) return;

  if (isStoreReadOnly()) {
    res.status(403).json({ error: "FORBIDDEN", message: "Store is read-only." });
    return;
  }

  try {
    const cleared = await clearAllSessions();
    await forgetAllClosed();
    res.json({ data: { cleared } });
  } catch (err: unknown) {
    sendApiError(res, err);
  }
}
