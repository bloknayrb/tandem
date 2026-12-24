/**
 * What a scratchpad's session file needs that a document's does not (#2361):
 * no other file holds its text.
 */
import fs from "fs/promises";
import path from "path";
import { isScratchpadPath, scratchpadPath } from "../../shared/paths.js";

const NAME_PREFIX = encodeURIComponent(scratchpadPath("")).split("%2FScratchpad")[0];

/**
 * Whether this session file belongs to a scratchpad that was open when it was
 * saved. Such a file is never too old to keep. False for anything unreadable
 * as JSON, which nothing can reopen.
 */
export async function holdsOpenScratchpad(sessionPath: string): Promise<boolean> {
  const name = path.basename(sessionPath);
  if (!name.startsWith(NAME_PREFIX) || !name.endsWith(".json")) return false;
  const text = await fs.readFile(sessionPath, "utf-8");
  try {
    return (JSON.parse(text) as { openAtSave?: unknown } | null)?.openAtSave === true;
  } catch {
    return false;
  }
}

/** A corrupt session's notice names its document, unless there is no file to say it came from. */
export function quarantineNaming(filePath: string): { documentName: string } | undefined {
  return isScratchpadPath(filePath) ? undefined : { documentName: path.basename(filePath) };
}
