import express, { type Request, type Response } from "express";
import * as Y from "yjs";

import { API_WINDOW_COPY } from "../../../shared/api-paths.js";
import { CTRL_ROOM } from "../../../shared/constants.js";
import type { WindowCommentsOutcome } from "../../../shared/window-copy.js";
import { addMissingComments, keepWindowText } from "../../documents/window-copy.js";
import {
  assertLoopbackForMutation,
  assertOriginAllowlisted,
} from "../../integrations/api-routes.js";
import { readModeState } from "../../mode.js";
import { MAX_SYNC_PAYLOAD_BYTES } from "../../yjs/provider.js";
import { type Handler, isValidDocumentId, sendApiError } from "./_shared.js";

export const windowCopyBody: Handler = express.raw({
  type: "application/octet-stream",
  limit: MAX_SYNC_PAYLOAD_BYTES,
});

const COPY_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * Reading a copy decodes a whole document on this thread, up to twice over, so
 * one at a time: the window waits and asks again on 503.
 */
let busy = false;

/**
 * The last comments answer. A window whose request timed out after they were
 * added asks again, finds none missing, and would never tell the user.
 */
let lastComments: { asked: string; outcome: WindowCommentsOutcome } | null = null;

/**
 * POST /api/document/window-copy?documentId=&copyId=&part=text|comments&mode= (#2837).
 * The body is the state of the Y.Doc a window held when this server
 * replaced the one it was synced with; `documents/window-copy.ts` says what is
 * done with it. The state is never applied to the live document, so the
 * generation gate that made the window drop it still holds.
 *
 * The two parts are separate requests, so text never waits for the mode. `mode`
 * is the window's, for `comments`: a comment made in Solo must not be announced to
 * Claude, and the mode travels in the control room, separately from this
 * request, so until the two agree the answer is a 409 to retry.
 */
export async function handleWindowCopy(req: Request, res: Response): Promise<void> {
  if (assertOriginAllowlisted(req, res, API_WINDOW_COPY)) return;
  if (assertLoopbackForMutation(req, res)) return;

  const query = readQuery(req.query);
  if (typeof query === "string") {
    res.status(400).json({ error: "BAD_REQUEST", message: query });
    return;
  }
  const { documentId, copyId, part } = query;
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    res.status(400).json({ error: "BAD_REQUEST", message: "Expected the document's state." });
    return;
  }
  if (part === "comments" && req.query.mode !== readModeState()) {
    res.status(409).json({ error: "MODE_PENDING", message: "The mode has not arrived yet." });
    return;
  }
  if (busy) {
    res.status(503).json({ error: "BUSY", message: "Another copy is being read." });
    return;
  }

  busy = true;
  const copy = new Y.Doc();
  try {
    if (!decode(copy, req.body)) {
      res.status(400).json({ error: "BAD_REQUEST", message: "Not a document state." });
      return;
    }
    // Comments are added without an await, so the mode checked above still holds.
    const outcome =
      part === "comments"
        ? addCommentsOnce(documentId, copyId, copy)
        : await keepWindowText(documentId, copy, copyId);
    if (outcome === null) {
      res.status(404).json({ error: "NOT_FOUND", message: "The document is not open." });
      return;
    }
    res.json(outcome);
  } catch (err: unknown) {
    sendApiError(res, err);
  } finally {
    copy.destroy();
    busy = false;
  }
}

function addCommentsOnce(
  documentId: string,
  copyId: string,
  copy: Y.Doc,
): WindowCommentsOutcome | null {
  const asked = `${documentId}/${copyId}`;
  if (lastComments?.asked === asked) return lastComments.outcome;
  const outcome = addMissingComments(documentId, copy);
  if (outcome) lastComments = { asked, outcome };
  return outcome;
}

/** The request's parameters, or why they are refused. */
function readQuery({
  documentId,
  copyId,
  part,
}: Request["query"]): { documentId: string; copyId: string; part: "text" | "comments" } | string {
  if (!isValidDocumentId(documentId) || documentId === CTRL_ROOM) return "documentId is invalid.";
  if (typeof copyId !== "string" || !COPY_ID.test(copyId)) return "copyId is invalid.";
  if (part !== "text" && part !== "comments") return "part must be text or comments.";
  return { documentId, copyId, part };
}

function decode(copy: Y.Doc, state: Uint8Array): boolean {
  try {
    Y.applyUpdate(copy, state);
    return true;
  } catch {
    return false;
  }
}
