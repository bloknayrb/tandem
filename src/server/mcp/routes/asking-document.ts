import type { Request, Response } from "express";
import { isInTandemFolder } from "../../documents/editable-tier.js";
import { getOpenDocs } from "../../documents/registry.js";

/**
 * The open Markdown document that Tandem's window asks for, by `documentId` in
 * the body: its path, or null when it has no folder to look in (a scratchpad,
 * an upload, or a file in one of Tandem's own). Undefined when there is none.
 */
export function askingDocument(req: Request): { filePath: string | null } | undefined {
  const id = (req.body as { documentId?: unknown } | undefined)?.documentId;
  const open = typeof id === "string" ? getOpenDocs().get(id) : undefined;
  if (open?.format !== "md") return undefined;
  const hasFolder = open.source === "file" && !isInTandemFolder(open.filePath);
  return { filePath: hasFolder ? open.filePath : null };
}

/** Aborts when the window stops waiting for the answer. */
export function goneSignal(res: Response): AbortSignal {
  const gone = new AbortController();
  res.on("close", () => gone.abort());
  return gone.signal;
}
