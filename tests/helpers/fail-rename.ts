/** Make one file's save fail, whatever else the server is writing at that moment. */

import fs from "node:fs/promises";
import path from "node:path";
import { vi } from "vitest";

// Taken here, so a second call in one test can't pick up the first one's spy.
const rename = fs.rename.bind(fs);

/**
 * The next `fs.rename` onto a file named `fileName` gives `answer` instead; every
 * other rename is real. `mockRejectedValueOnce` fails whichever rename comes first,
 * and on a slow machine that is a session or a comment store saving by timer, so
 * the write the test is about goes through. Undone by `vi.restoreAllMocks()`.
 */
export function failNextRenameTo(fileName: string, answer: () => Promise<never>) {
  let used = false;
  return vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (used || path.basename(String(to)) !== fileName) return rename(from, to);
    used = true;
    return answer();
  });
}
