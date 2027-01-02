/** Make one file's save fail, whatever else the server is writing at that moment. */

import fs from "node:fs/promises";
import path from "node:path";
import { vi } from "vitest";

// Taken here, before any test puts a spy in its place.
const realRename = fs.rename.bind(fs);

/**
 * The next `fs.rename` onto a path ending in `target` (a file name, or folders and a
 * file name where several files share one) gives `answer` instead; every other rename
 * is real. `mockRejectedValueOnce` fails whichever rename comes first, and on a slow
 * machine that is a session or a comment store saving by timer, so the write the test
 * is about goes through. Calls add up. Undone by `vi.restoreAllMocks()`.
 */
export function failNextRenameTo(target: string, answer: () => Promise<never>) {
  const spy = vi.spyOn(fs, "rename");
  // An earlier call's answer is still owed: this spy is the same one.
  const before = spy.getMockImplementation() ?? realRename;
  let used = false;
  return spy.mockImplementation(async (from, to) => {
    if (used || !String(to).endsWith(path.sep + target)) return before(from, to);
    used = true;
    return answer();
  });
}
