import type { Request, Response } from "express";
import { openFromUpload } from "../../documents/open.js";
import { sendApiError } from "./_shared.js";
import { sendOpenResult } from "./send-open-result.js";

export async function handleUpload(req: Request, res: Response): Promise<void> {
  const { fileName, content } = (req.body ?? {}) as Record<string, unknown>;
  if (!fileName || typeof fileName !== "string") {
    res.status(400).json({ error: "BAD_REQUEST", message: "fileName is required" });
    return;
  }
  if (content === undefined || content === null) {
    res.status(400).json({ error: "BAD_REQUEST", message: "content is required" });
    return;
  }
  if (typeof content !== "string") {
    res.status(400).json({ error: "BAD_REQUEST", message: "content must be a string" });
    return;
  }
  try {
    const result = await openFromUpload(fileName, content);
    sendOpenResult(res, result);
  } catch (err: unknown) {
    sendApiError(res, err);
  }
}
