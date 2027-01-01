import { describe, expect, it } from "vitest";
import { mergeSource, moveCaret } from "../../src/client/utils/merge-source";

const BASE = "# Title\n\nOne.\n\nTwo.\n\nThree.\n";

describe("mergeSource", () => {
  it.each([
    [
      "changes to different paragraphs",
      "# Title\n\nOne, mine.\n\nTwo.\n\nThree.\n",
      "# Title\n\nOne.\n\nTwo.\n\nThree, theirs.\n",
      "# Title\n\nOne, mine.\n\nTwo.\n\nThree, theirs.\n",
    ],
    [
      "changes to neighboring lines",
      "# Title, mine\n\nOne.\n\nTwo.\n\nThree.\n",
      "# Title\nTheirs.\nOne.\n\nTwo.\n\nThree.\n",
      "# Title, mine\nTheirs.\nOne.\n\nTwo.\n\nThree.\n",
    ],
    [
      "the same change, once",
      "# Title\n\nOne!\n\nTwo.\n\nThree.\n",
      "# Title\n\nOne!\n\nTwo.\n\nThree, theirs.\n",
      "# Title\n\nOne!\n\nTwo.\n\nThree, theirs.\n",
    ],
    [
      "a paragraph each, at the end",
      `${BASE}\nMine.\n`,
      `${BASE}\nTheirs.\n`,
      `${BASE}\nMine.\n\nTheirs.\n`,
    ],
    [
      "the same paragraph at the end, one with more after it",
      `${BASE}\nMine.\n`,
      `${BASE}\nMine.\n\nTheirs.\n`,
      `${BASE}\nMine.\n\nTheirs.\n`,
    ],
    [
      "a deletion and a change elsewhere",
      "# Title\n\nTwo.\n\nThree.\n",
      "# Title\n\nOne.\n\nTwo.\n\nThree, theirs.\n",
      "# Title\n\nTwo.\n\nThree, theirs.\n",
    ],
    [
      "an insertion right before a changed line",
      "# Title\n\nOne, mine.\n\nTwo.\n\nThree.\n",
      "# Title\n\nZero.\nOne.\n\nTwo.\n\nThree.\n",
      "# Title\n\nZero.\nOne, mine.\n\nTwo.\n\nThree.\n",
    ],
    [
      "a missing final line ending, which is no change",
      "# Title\n\nOne.\n\nTwo.\n\nThree.",
      `${BASE}\nTheirs.\n`,
      `${BASE}\nTheirs.\n`,
    ],
  ])("keeps both sides: %s", (_name, mine, theirs, text) => {
    expect(mergeSource(BASE, mine, theirs)).toEqual({
      mine: text,
      theirs: text,
      clashes: [],
      reshapes: false,
    });
    // Either way around, but for the order of two insertions at one place.
    if (!text.includes("Mine.\n\nTheirs.")) {
      expect(mergeSource(BASE, theirs, mine).mine).toBe(text);
    }
  });

  it("lists a line both sides changed, and gives the text either way", () => {
    const mine = "# Title\n\nOne, mine.\n\nTwo.\n\nThree.\n";
    const theirs = "# Title\n\nOne, theirs.\n\nTwo.\n\nThree, theirs.\n";
    expect(mergeSource(BASE, mine, theirs)).toEqual({
      mine: "# Title\n\nOne, mine.\n\nTwo.\n\nThree, theirs.\n",
      theirs,
      clashes: [{ mine: "One, mine.", theirs: "One, theirs." }],
      reshapes: false,
    });
  });

  it("lists text inserted into a passage the other side deleted", () => {
    const { clashes } = mergeSource(
      BASE,
      "# Title\n\nThree.\n",
      "# Title\n\nOne.\n\nTheirs.\n\nTwo.\n\nThree.\n",
    );
    expect(clashes).toHaveLength(1);
    expect(clashes[0].theirs).toContain("Theirs.");
  });

  it("lists two insertions that share a line, rather than say it twice", () => {
    const { clashes } = mergeSource(BASE, `${BASE}\nSame.\nMine.\n`, `${BASE}\nTheirs.\nSame.\n`);
    expect(clashes).toHaveLength(1);
  });

  it.each([
    ["a code fence", "```"],
    ["a fence in a list", "- ~~~js"],
    ["a formula block", "$$"],
    ["a comment's start", "text <!-- x"],
    ["a comment's end", "x --> text"],
    ["a comment's end as browsers also read it", "x --!> text"],
    ["HTML", "> <div>"],
    ["a front matter fence", "---"],
    ["a container", "::: note"],
  ])("says when a side adds or removes %s", (_name, line) => {
    const theirs = `${BASE}\nTheirs.\n`;
    expect(mergeSource(BASE, `${line}\n${BASE}`, theirs).reshapes).toBe(true);
    expect(mergeSource(BASE, theirs, `${line}\n${BASE}`).reshapes).toBe(true);
    expect(mergeSource(`${line}\n${BASE}`, BASE, `${line}\n${theirs}`).reshapes).toBe(true);
    // Only one side changed anything: its text is as it was written.
    expect(mergeSource(BASE, `${line}\n${BASE}`, BASE).reshapes).toBe(false);
  });

  it.each(["<https://example.com>", "<me@example.com> wrote", "a < b"])(
    "sees nothing of the kind in %s",
    (line) => {
      const theirs = `${BASE}\nTheirs.\n`;
      expect(mergeSource(BASE, `${line}\n${BASE}`, theirs).reshapes).toBe(false);
    },
  );

  it("says when one side defines a label that the other side's changes have", () => {
    const defined = `${BASE}\n[Ref]: https://example.com\n`;
    const literal = `See [ref].\n\n${BASE}`;
    expect(mergeSource(BASE, defined, literal).reshapes).toBe(true);
    expect(mergeSource(BASE, literal, defined).reshapes).toBe(true);
    expect(mergeSource(BASE, defined, `See [other].\n\n${BASE}`).reshapes).toBe(false);
    // Two footnotes with one number: the second would be lost.
    const note = (text: string) => `${BASE}\n[^1]: ${text}\n`;
    expect(mergeSource(BASE, note("Mine."), note("Theirs.")).reshapes).toBe(true);
  });

  it("merges an emptied document", () => {
    expect(mergeSource(BASE, "", BASE).mine).toBe("");
    expect(mergeSource("", "Mine.\n", "").mine).toBe("Mine.\n");
    expect(mergeSource(BASE, "", BASE.replace("Two.", "Two!")).clashes).toHaveLength(1);
  });

  it("loses no line either side added, over random edits", () => {
    let seed = 7;
    const random = (below: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return (seed >> 8) % below;
    };
    const edit = (lines: string[], name: string): string[] => {
      const out = [...lines];
      for (let i = 0; i < 1 + random(3); i++) {
        const at = random(out.length + 1);
        out.splice(
          at,
          random(3),
          ...Array.from({ length: random(3) }, () => `${name}${random(1e6)}`),
        );
      }
      return out;
    };
    for (let run = 0; run < 2000; run++) {
      const base = Array.from({ length: random(10) }, () => (random(3) ? `b${random(5)}` : ""));
      const mine = edit(base, "m");
      const theirs = edit(base, "t");
      const [b, m, t] = [base, mine, theirs].map((lines) => `${lines.join("\n")}\n`);
      const merged = mergeSource(b, m, t);
      const seen = [merged.mine, ...merged.clashes.flatMap((c) => [c.mine, c.theirs])].join("\n");
      for (const line of [...mine, ...theirs]) {
        if (/^[mt]/.test(line))
          expect(seen.split("\n"), JSON.stringify({ b, m, t })).toContain(line);
      }
      // A line both sides kept is there, as often as in the base.
      if (merged.clashes.length === 0) {
        expect(mergeSource(b, t, m).clashes).toEqual([]);
        expect(merged.mine.split("\n").filter((line) => /^[mt]/.test(line))).toHaveLength(
          [...mine, ...theirs].filter((line) => /^[mt]/.test(line)).length,
        );
      }
      expect(mergeSource(b, m, b).mine.trimEnd()).toBe(m.trimEnd());
      expect(mergeSource(b, m, m).mine.trimEnd()).toBe(m.trimEnd());
    }
  });
});

describe("moveCaret", () => {
  it.each([
    ["before the change", "* one\n* two\n", "- one\n* two\n", 0, 0],
    ["after the change", "* one\ntwo\n", "-- one\ntwo\n", 8, 9],
    ["inside the change", "a XXX b", "a Y b", 4, 3],
    ["in text that did not change", "same", "same", 2, 2],
  ])("%s", (_name, before, after, caret, moved) => {
    expect(moveCaret(before, after, caret)).toBe(moved);
  });
});
