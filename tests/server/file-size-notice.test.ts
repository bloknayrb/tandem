/** A save that leaves a file larger than Tandem opens says so, once (#2618). */

import { afterEach, expect, it, vi } from "vitest";

vi.mock(import("../../src/shared/constants"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/shared/constants")>()),
  MAX_FILE_SIZE: 16 * 1024,
}));

import { warnIfTooLargeToReopen } from "../../src/server/documents/file-size-notice.js";
import { getBuffer, resetForTesting } from "../../src/server/notifications.js";

afterEach(resetForTesting);

it("tells the user once, and again after the file was under the limit", () => {
  const big = "é".repeat(9 * 1024); // 18 KB in UTF-8
  warnIfTooLargeToReopen("/a/big.md", "small");
  expect(getBuffer()).toEqual([]);
  warnIfTooLargeToReopen("/a/big.md", big);
  warnIfTooLargeToReopen("/a/big.md", big);
  expect(getBuffer().map((n) => n.message)).toEqual([
    expect.stringMatching(/^big\.md was saved, but it is now over/),
  ]);
  resetForTesting();
  warnIfTooLargeToReopen("/a/big.md", "small");
  warnIfTooLargeToReopen("/a/big.md", big);
  expect(getBuffer()).toHaveLength(1);
});
