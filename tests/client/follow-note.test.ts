import { afterEach, describe, expect, it, vi } from "vitest";
import { lookUpNote, openNote } from "../../src/client/utils/follow-note";
import type { FoundNotes } from "../../src/shared/wikilink";

afterEach(() => vi.unstubAllGlobals());

const answers = (body: unknown) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })),
  );
const note = (shown: string, opens = true) => ({ filePath: `/v/${shown}`, shown, opens });
const found = (more: Partial<FoundNotes>) =>
  answers({
    data: {
      matches: [],
      folder: "v",
      topOnly: false,
      cut: false,
      more: false,
      unread: false,
      ...more,
    },
  });
const said = async () => {
  const r = await lookUpNote("d", " Plan #Top");
  return r.kind === "none" ? r.message : r.kind;
};

describe("lookUpNote", () => {
  it("opens the only match, unless the search stopped before the end", async () => {
    found({ matches: [note("a/Plan.md")], unread: true });
    expect(await said()).toBe("one");
    found({ matches: [note("a/Plan.md")], cut: true });
    expect(await said()).toBe("choose");
    found({ matches: [note("Plan.md"), note("a/Plan.md")] });
    expect(await said()).toBe("choose");
  });

  it("says what it did not find, where, and how far it looked", async () => {
    found({});
    expect(await said()).toBe("There is no note called “Plan” in v.");
    found({ cut: true });
    expect(await said()).toContain("stopped looking before the end");
    found({ unread: true });
    expect(await said()).toContain("couldn't be looked in");
    found({ topOnly: true });
    expect(await said()).toContain("folders inside this one");
    found({ matches: [note("Plan.pdf", false)] });
    expect(await said()).toBe("Tandem can't open Plan.pdf.");
  });

  it("has words for every refusal, and for no answer", async () => {
    answers({ error: "CANNOT_FIND", reason: "outside" });
    expect(await said()).toContain("“Plan” isn't the name of a note");
    answers({ error: "CANNOT_FIND", reason: "no-folder" });
    expect(await said()).toContain("Save this document in a folder");
    answers({ error: "CANNOT_FIND", reason: "unreadable" });
    expect(await said()).toContain("may have been moved or renamed");
    answers({ error: "CANNOT_FIND", reason: "busy" });
    expect(await said()).toContain("still waiting");
    answers({ error: "FORBIDDEN", reason: "toString" });
    expect(await said()).toContain("couldn't look for the note");
    answers({ data: {} });
    expect(await said()).toContain("couldn't look for the note");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    expect(await said()).toContain("couldn't look for the note");
  });

  it("says why a note that was found did not open", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 404 })),
    );
    expect(await openNote(note("a/Plan.md"))).toBe(
      "Couldn't open a/Plan.md: the file is no longer there.",
    );
  });
});
