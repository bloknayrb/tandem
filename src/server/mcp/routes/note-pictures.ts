import type { Request, Response } from "express";
import {
  MAX_PICTURE_ADDRESS,
  MAX_PICTURE_TARGETS,
  type PictureRefusal,
  type PictureTarget,
} from "../../../shared/note-pictures.js";
import { findPictures, readPicture } from "../../file-io/note-pictures.js";
import type { OwnWindowPolicy } from "../../models/own-window.js";
import { askingDocument, goneSignal } from "./asking-document.js";
import { refusedToOthers } from "./refused-to-others.js";
import { setStrangersBytesHeaders } from "./strangers-bytes.js";

/**
 * The pictures an open Markdown document names (`file-io/note-pictures.ts`):
 *
 * - `POST /api/document/pictures {documentId, targets, fresh?}` answers
 *   `{ data: PictureAnswer[] }`, one for each target, in order. With `fresh`, no
 *   earlier look at the folder is used.
 * - `POST /api/document/picture {documentId, at, v}` answers the bytes of one
 *   that the first found, or 409 with why not.
 *
 * POSTs though they change nothing, so the names are in no address. Tandem's
 * own window only, by its exact origin, and no tool can ask: the answers are
 * about files the user has not opened. Nothing here is logged.
 */
export const PICTURES_OWN_WINDOW_MESSAGE = "Only Tandem's own window can show a note's pictures.";

const badRequest = (res: Response) =>
  void res.status(400).json({
    error: "BAD_REQUEST",
    message: "documentId must name an open Markdown document, and the rest be as documented.",
  });

const bodyOf = (req: Request) => (req.body ?? {}) as Record<string, unknown>;

const isAddress = (v: unknown): v is string =>
  typeof v === "string" && v.length <= MAX_PICTURE_ADDRESS;

const isTarget = (t: unknown): t is PictureTarget => {
  const { form, text } = (t ?? {}) as Record<string, unknown>;
  return (form === "path" || form === "name") && isAddress(text);
};

/** The asking window's document, or undefined once the request is refused. */
function askedFor(policy: OwnWindowPolicy | undefined, req: Request, res: Response) {
  if (refusedToOthers(req, res, policy, PICTURES_OWN_WINDOW_MESSAGE)) return undefined;
  const asking = askingDocument(req);
  if (!asking) badRequest(res);
  return asking;
}

export function makeFindPicturesHandler(policy: OwnWindowPolicy | undefined) {
  return async (req: Request, res: Response): Promise<void> => {
    const asking = askedFor(policy, req, res);
    if (!asking) return;
    const { filePath } = asking;
    const { targets, fresh } = bodyOf(req);
    if (
      !Array.isArray(targets) ||
      targets.length > MAX_PICTURE_TARGETS ||
      !targets.every(isTarget)
    ) {
      return badRequest(res);
    }
    const signal = goneSignal(res);
    const data = filePath
      ? await findPictures({ filePath, targets, fresh: fresh === true, signal })
      : targets.map(() => ({ reason: "no-folder" as const }));
    if (!signal.aborted) res.json({ data });
  };
}

export function makeReadPictureHandler(policy: OwnWindowPolicy | undefined) {
  return async (req: Request, res: Response): Promise<void> => {
    const asking = askedFor(policy, req, res);
    if (!asking) return;
    const { filePath } = asking;
    const { at, v } = bodyOf(req);
    if (typeof at !== "string" || !isAddress(v)) return badRequest(res);
    const refuse = (reason: PictureRefusal) =>
      void res.status(409).json({ error: "CANNOT_SHOW", reason, message: "No picture was read." });
    if (!filePath) return refuse("no-folder");
    const signal = goneSignal(res);
    const read = await readPicture({ filePath, at, v, signal });
    if (signal.aborted) return;
    if ("reason" in read) return refuse(read.reason);
    setStrangersBytesHeaders(res);
    res.setHeader("Content-Type", read.type);
    res.setHeader("Content-Length", String(read.bytes.length));
    res.status(200).end(read.bytes);
  };
}
