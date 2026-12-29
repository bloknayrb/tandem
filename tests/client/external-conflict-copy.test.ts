import { describe, expect, it } from "vitest";
import { conflictMessage } from "../../src/client/utils/external-conflict-copy.js";

const DOC = { fileName: "notes.pmd", format: "pmd", source: "file", readOnly: false };
const CONFLICT = { kind: "external-edit", diskChanged: true, detectedAt: 1 } as const;

describe("conflictMessage for a .pmd", () => {
  it("promises that the next save writes the text", () => {
    expect(conflictMessage(CONFLICT, DOC)).toContain("the next time you press Save");
  });

  it("promises no save into a file on disk that would refuse it", () => {
    const text = conflictMessage(CONFLICT, { ...DOC, diskUnsafe: true });
    expect(text).toContain("can't save it into the file");
    expect(text).not.toContain("press Save");
  });
});
