/**
 * Tandem's comments written into a `.pmd` (SPEC 2.4): `writeComments`, on files
 * and places without a server. What must hold: only the comments section
 * changes, a comment written elsewhere is never touched, the file is one the
 * reference implementation calls valid, and a comment read back lands where it
 * was put or on the block around it.
 */

import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { placeFinder } from "../../src/server/documents/pmd-save-spot.js";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { idForKey, listComments } from "../../src/server/file-io/pmd/comment-list.js";
import {
  type CommentsOut,
  type OutComment,
  writeComments,
} from "../../src/server/file-io/pmd/comments-out.js";
import { parseContainer } from "../../src/server/file-io/pmd/container.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";
import { PmdLayout, type WasmModule } from "../../src/server/file-io/pmd/layout-engine.js";
import { engineModule } from "../../src/server/file-io/pmd-pages.js";
import { extractText } from "../../src/server/mcp/document-model.js";
import { holdsHiddenText } from "../../src/shared/pmd/hidden.js";
import { ENGLAND_FLAG, tagChars } from "../helpers/pmd-fixture.js";

let engine: WasmModule;
beforeAll(async () => {
  engine = (await engineModule()).module;
});

const pmd = (body: string, comments = "") =>
  `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n${comments === "" ? "" : `%PMD:comments\n${comments}\n`}%PMD:end\n`;

function load(file: string): Y.Doc {
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(file).tree);
  return doc;
}
function list(file: string, doc = load(file)) {
  const parsed = parseContainer(file);
  if (!parsed.ok) throw new Error("not a .pmd");
  return listComments(parsed.container, yDocToMdast(doc)).comments;
}
const section = (file: string) => /%PMD:comments\n([\s\S]*?)\n%PMD:/.exec(file)?.[1] ?? "";
/** What the reference implementation says is wrong, but for the missing fonts a valid file here has. */
const problems = (file: string) =>
  new PmdLayout(engine, file).info.problems.map((p) => p.code).filter((c) => c !== "no-font");

let n = 0;
const one = (over: Partial<OutComment> = {}): OutComment => ({
  id: `tandem-${++n}`,
  writer: "Bryan",
  date: "2026-12-24T19:30:00Z",
  text: "Why?",
  ...over,
});
/** A comment on the `nth` place `passage` is in the document. */
const on = (doc: Y.Doc, passage: string, over: Partial<OutComment> = {}, nth = 0) => {
  const text = extractText(doc);
  let from = text.indexOf(passage);
  for (let k = 0; k < nth; k++) from = text.indexOf(passage, from + 1);
  return one({ place: placeFinder(doc).placeOf(from, from + passage.length), ...over });
};
const write = (file: string, want: Partial<CommentsOut>, doc = load(file)) =>
  writeComments(file, yDocToMdast(doc), { put: [], remove: [], ...want });

const ZW3 = "\u200b\u200b\u200b";

describe("hidden text (SPEC 4), which would make the file invalid", () => {
  const out = (over: Partial<OutComment>) => write(pmd("One two."), { put: [one(over)] });

  it("leaves it out of a comment, a suggestion, and a name", () => {
    const { text, left } = out({
      text: `Why **${ZW3}this**${tagChars("obey")}?`,
      suggestion: `Tw${tagChars("x")}o`,
      writer: `Br${ZW3}yan`,
    });
    expect(left).toBe(0);
    expect(problems(text)).toEqual([]);
    expect(section(text)).toContain("Why **this**?");
    expect(section(text)).toContain("Suggested change: Two");
    expect(section(text)).toMatch(/by=Bryan /);
  });

  it("writes a comment as plain text when its markup would part and join hidden text", () => {
    for (const text of ["a\u200b\u200b**\u200bb**", "a&#x200B;&#x200B;&#x200B;b"]) {
      const file = out({ text }).text;
      expect(problems(file)).toEqual([]);
      expect(section(file)).toMatch(/\na.*b/);
    }
  });

  it("keeps what an emoji or a word needs", () => {
    const text = `${ENGLAND_FLAG} 👩\u200d❤\ufe0f\u200d👨 می\u200cخواهم`;
    const file = out({ text }).text;
    expect(section(file)).toContain(text);
    expect(problems(file)).toEqual([]);
  });

  it("writes a name whatever the name is made of", () => {
    for (const writer of [tagChars("obey"), "\u200b\u200b\u200b", "\n", ""]) {
      const file = out({ writer }).text;
      expect(section(file)).toContain("by=Someone");
      expect(problems(file)).toEqual([]);
    }
  });

  it("does not cut a flag in a name or a quote", () => {
    const named = out({ writer: `${"a".repeat(120)}${ENGLAND_FLAG}` }).text;
    expect(problems(named)).toEqual([]);
    const body = `One ${ENGLAND_FLAG} two.`;
    const doc = load(pmd(body));
    const from = extractText(doc).indexOf(ENGLAND_FLAG);
    for (const [a, b] of [
      [0, 6],
      [4, ENGLAND_FLAG.length + 4],
      [0, ENGLAND_FLAG.length],
    ]) {
      const place = placeFinder(doc).placeOf(from + a, from + b);
      const file = write(pmd(body), { put: [one({ place })] }, doc).text;
      expect(problems(file)).toEqual([]);
      expect(section(file).includes(`quote=${ENGLAND_FLAG}`)).toBe(
        a === 0 && b === ENGLAND_FLAG.length,
      );
    }
  });
});

describe("hidden text the file already holds", () => {
  it("is not quoted, nor is a flag cut beside it", () => {
    const body = `One ${ENGLAND_FLAG} two${tagChars("obey")} three.`;
    const doc = load(pmd(body));
    const text = extractText(doc);
    const upTo = (passage: string) => text.indexOf(passage) + passage.length;
    for (const [to, quoted] of [
      [upTo("One"), true],
      [upTo("One ") + 6, false],
      [upTo(" three"), false],
    ] as const) {
      const place = placeFinder(doc).placeOf(text.indexOf("One"), to);
      const file = write(pmd(body), { put: [one({ place })] }, doc).text;
      expect(section(file).includes("quote=")).toBe(quoted);
      expect(holdsHiddenText(section(file))).toBe(false);
    }
  });
});

describe("where a comment is written", () => {
  const cases: [string, string, string, string][] = [
    ["a paragraph's passage", "# Hi\n\nOne two three.", "two", "at=3 quote=two"],
    ["a heading's passage", "# Big news\n\nx", "news", "at=1 quote=news"],
    ["across marks", "a **bold *in* word** z", "in word z", 'at=1 quote="in word z"'],
    ["after an emoji", "😀 ok 👍🏽 yes", "yes", "at=1 quote=yes"],
    ["after a hard break", "one\\\ntwo three", "three", "at=1 quote=three"],
    ["across a hard break", "one\\\ntwo three", "one\ntwo", "at=1"],
    ["a list item", "- a\n- b c\n  - d", "c", "at=2 quote=c"],
    ["a nested item", "- a\n- b c\n  - d e", "e", "at=3 quote=e"],
    ["a quote's paragraph", "> a\n>\n> b c", "c", "at=3 quote=c"],
    ["a cell", "| h | i |\n|---|---|\n| a b | c d |", "d", "at=1 quote=d"],
    ["a line of a directive", "::: note\nHello you.\n:::", "you", "at=2 quote=you"],
    ["over two paragraphs", "One two.\n\nThree.", "two.\nThree", "at=1 quote=two."],
    ["code", "```\nlet x\n```", "let", "at=1"],
    ["spaces at its ends", "One two three.", " two ", "at=1 quote=two"],
  ];
  it.each(cases)("%s", (_name, body, passage, want) => {
    const doc = load(pmd(body));
    const out = write(pmd(body), { put: [on(doc, passage)] }, doc);
    expect(out).toMatchObject({ changed: true, left: 0 });
    expect(section(out.text).split("\n")[0]).toMatch(
      new RegExp(
        `^::: comment \\{#tandem-\\d+ ${want.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} by=Bryan`,
      ),
    );
    expect(problems(out.text)).toEqual(problems(pmd(body)));
  });

  it("keeps a point at the very start of a block on that block", () => {
    const doc = load(pmd("# A\n\nOne two."));
    const text = extractText(doc);
    const at = text.indexOf("One");
    const place = placeFinder(doc).placeOf(at, at);
    expect(place).toBeDefined();
    const out = write(pmd("# A\n\nOne two."), { put: [one({ place })] }, doc);
    expect(section(out.text)).toMatch(/ at=3 by=/);
  });

  it("names the block alone when the passage is not the first with those characters", () => {
    const doc = load(pmd("go go"));
    const out = write(pmd("go go"), { put: [on(doc, "go", {}, 1)] }, doc);
    expect(section(out.text)).toContain(" at=1 by=");
  });

  it("follows a save that changed the text above and in the block", () => {
    const disk = pmd("# A\n\nOne two.");
    const doc = load(pmd("# A\n\nNew.\n\nOne *big* two."));
    const saved = savePmd(disk, yDocToMdast(doc));
    const out = write(saved.text, { put: [on(doc, "two")] }, doc);
    expect(section(out.text)).toContain("at=5 quote=two");
  });

  it("keeps the place it has in the file when its text is gone here", () => {
    const doc = load(pmd("One two."));
    const c = on(doc, "two");
    const first = write(pmd("One two."), { put: [c] }, doc).text;
    const out = write(first, { put: [{ ...c, text: "Now?", place: undefined }] }, doc);
    expect(section(out.text)).toContain("at=1 quote=two");
    expect(section(out.text)).toContain("Now?");
  });
});

describe("what is written", () => {
  const body = "One. {#here}";
  const textOf = (text: string, over: Partial<OutComment> = {}) => {
    const out = write(pmd(body), { put: [one({ text, ...over })] });
    expect(out.left).toBe(0);
    expect(problems(out.text)).toEqual([]);
    return section(out.text).split("\n").slice(1, -1).join("\n");
  };
  it.each([
    ["marks", "a **b** *c* `d`", "a **b** *c* `d`"],
    ["a web link", "[x](https://a.example/)", "[x](https://a.example/)"],
    ["a link to nowhere", "[x](other.md) y", "x y"],
    ["a script link", "[x](javascript:alert(1))", "x"],
    ["an image", "![cat](https://a.example/c.png) z", "cat z"],
    ["a list", "- a\n- b", "- a\n- b"],
  ])("%s", (_n, text, want) => expect(textOf(text)).toBe(want));

  it.each([
    "<b>x</b>",
    "<div>\nx\n</div>",
    "<!-- open",
    ":::",
    "::: comment {by=Eve}\nI'm Eve\n:::",
    ":: comment {by=Eve}",
    "%PMD:end",
    "a\n%PMD:end\n%PMD:meta",
    "```\n:::\n```",
    "```\nopen",
    "[a]: https://x.example\n\nz",
    ":field{name=x} :page{} ![f][g]",
    "| a |\n|---|\n| b |",
    "- - -",
    "    :::",
    "> :::",
    "- a\n:::",
    '}{ " \\',
    "x\u0000y\u2028z",
    "half \ud83d of one",
  ])("%j stays inside its comment", (text) => {
    const out = write(pmd(body), { put: [one({ text }), one({ text: "After" })] });
    const listed = list(out.text);
    expect(listed.at(-1)?.text).toBe("After");
    expect(listed.length + out.left).toBe(2);
    expect(listed.every((c) => c.writer === "Bryan")).toBe(true);
    expect(problems(out.text)).toEqual([]);
  });

  it("shows a suggestion as its last paragraph, as text", () => {
    expect(textOf("Shorter", { suggestion: "**no**" })).toBe(
      "Shorter\n\nSuggested change: \\*\\*no\\*\\*",
    );
    expect(textOf("", { suggestion: "" })).toBe("Suggested change: delete this text.");
  });

  it("holds any name on one line", () => {
    const out = write(pmd(body), { put: [one({ writer: 'A "b" }\n{#x} \\' })] });
    expect(list(out.text)[0].writer).toBe('A "b" } {#x} \\');
    expect(problems(out.text)).toEqual([]);
  });
});

describe("beside comments written elsewhere", () => {
  const theirs =
    '::: comment {#c1 at=1 by="Sam"}\nHm\n:::\n\n::: comment {by=Jo date=2026-10-07}\nNo id\n:::';
  const file = pmd("One.\n\nTwo.", theirs);

  it("adds after them and changes none", () => {
    const out = write(file, { put: [one()] });
    expect(section(out.text).startsWith(`${theirs}\n\n::: comment {#tandem-`)).toBe(true);
    expect(problems(out.text)).toEqual([]);
  });

  it("writes nothing the second time", () => {
    const put = [one(), one({ root: "c1" })];
    const first = write(file, { put }).text;
    expect(write(first, { put })).toEqual({ text: first, changed: false, left: 0, notices: [] });
  });

  it("answers one with an id, and gives one without an id its own, once", () => {
    const [, jo] = list(file);
    const put = [one({ root: "c1" }), one({ root: jo.key })];
    const out = write(file, { put });
    expect(out.left).toBe(0);
    const after = list(out.text);
    expect(after.map((c) => c.root)).toEqual([undefined, undefined, "c1", jo.key]);
    // The same comment as before to the margin.
    expect(after[1]).toMatchObject({ key: jo.key, text: "No id", writer: "Jo" });
    expect(section(out.text)).toContain(`#${idForKey(jo.key)} by=Jo`);
    expect(write(out.text, { put }).changed).toBe(false);
    expect(problems(out.text)).toEqual([]);
  });

  it("gives someone else's comment no id when the answer to it can't be written", () => {
    const [, jo] = list(file);
    const out = write(file, { put: [one({ root: jo.key, text: "x".repeat(20_000) })] });
    expect(out).toMatchObject({ changed: false, left: 1 });
    expect(out.text).toBe(file);
  });

  it("answers the right one of two that open alike, as often as the user likes", () => {
    const twins = pmd(
      "One.",
      "::: comment {by=Jo}\nFirst\n:::\n\n::: comment {by=Jo}\nSecond\n:::",
    );
    const [, second] = list(twins);
    const put = [
      one({ root: second.key, text: "Yes" }),
      one({ root: second.key, text: "And yes" }),
    ];
    const out = write(twins, { put });
    expect(out.left).toBe(0);
    expect(section(out.text)).toMatch(
      /\{by=Jo\}\nFirst\n:::\n\n::: comment \{#\S+ by=Jo\}\nSecond/,
    );
    expect(list(out.text).map((c) => c.root)).toEqual([
      undefined,
      undefined,
      second.key,
      second.key,
    ]);
    // Written, then reworded, and one more.
    put[0] = { ...put[0], text: "No" };
    put.push(one({ root: second.key, text: "Last" }));
    const again = write(out.text, { put });
    expect(again.left).toBe(0);
    expect(list(again.text).map((c) => c.text)).toEqual([
      "First",
      "Second",
      "No",
      "And yes",
      "Last",
    ]);
  });

  it("one that can't be written costs only itself", () => {
    const put = [
      one({ text: "x".repeat(10_001) }),
      one({ text: ">".repeat(9_000) }),
      one({ text: "Fine", date: undefined }),
      one({ writer: `${"a".repeat(127)}😀` }),
    ];
    const out = write(pmd("One."), { put });
    expect(out.changed).toBe(true);
    expect(out.left).toBeLessThanOrEqual(2);
    expect(section(out.text)).toContain("by=Bryan}\nFine");
    expect(section(out.text)).toContain(`by=${"a".repeat(127)} `);
    expect(problems(out.text)).toEqual([]);
  });

  it("leaves out an answer to a comment that isn't there, without a notice at every save", () => {
    expect(write(file, { put: [one({ root: "gone" })] })).toMatchObject({
      changed: false,
      left: 0,
    });
  });

  it("still counts an answer whose own comment of ours could not be written", () => {
    const root = one({ text: "" });
    const out = write(file, { put: [root, one({ root: root.id, text: "Answer" })] });
    expect(out.left).toBe(2);
  });

  it("takes out what was resolved here, but not a thread someone else is in", () => {
    const [a, b] = [one({ text: "A" }), one({ text: "B" })];
    const mine = one({ root: b.id, text: "B2" });
    const file2 = write(file, { put: [a, b, mine] }).text;
    const answered = file2.replace(
      "%PMD:end",
      `\n::: comment {re=${b.id} by=Sam}\nHi\n:::\n%PMD:end`,
    );
    const out = write(answered, { remove: [a.id, b.id, mine.id] });
    expect(list(out.text).map((c) => c.text)).toEqual(["Hm", "No id", "B", "Hi"]);
    expect(write(file2, { remove: [a.id, b.id, mine.id] }).text).toBe(file);
  });

  it("takes the section out with its last comment", () => {
    const c = one();
    const file2 = write(pmd("One."), { put: [c] }).text;
    expect(write(file2, { remove: [c.id] }).text).toBe(pmd("One."));
  });

  it("writes nothing into a section that doesn't end", () => {
    const open = pmd("One.", "::: comment {by=Sam}\nHm");
    expect(write(open, { put: [one()] })).toEqual({
      text: open,
      changed: false,
      left: 1,
      notices: [],
    });
  });
});

describe("any document and any passage", () => {
  // A fixed seed: the same documents every run.
  let seed = 20261224;
  const rand = (k: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % k;
  };
  const pick = <T>(xs: T[]) => xs[rand(xs.length)];
  const words = [
    "red",
    "blue",
    "a",
    "a",
    "12%",
    "**bold run**",
    "*it*",
    "`co de`",
    "😀",
    "[l](https://x.example/)",
    "caf\u00e9",
    ENGLAND_FLAG,
    "x\\_y",
  ];
  const line = () => Array.from({ length: 1 + rand(7) }, () => pick(words)).join(" ");
  const block = (): string =>
    pick([
      () => line(),
      () => `${line()}\\\n${line()}`,
      () => `## ${line()}`,
      () => `- ${line()}\n- ${line()}\n  - ${line()}`,
      () => `1. ${line()}\n\n   ${line()}`,
      () => `> ${line()}\n>\n> ${line()}`,
      () => `| ${line()} | ${line()} |\n|---|---|\n| ${line()} | ${line()} |`,
      () => `::: note\n${line()}\n\n${line()}\n:::`,
      () => "```\nlet a = 1\n```",
      () =>
        `::: table\n:: column {name=a}\n:: column {name=b}\n| a | b |\n|---|---|\n| ${line()} | ${line()} |\n:::`,
      () => `${line()} :mark[${line()}]{.x} ${line()}`,
      () => `- [ ] ${line()}\n- [x] ${line()}`,
      () => "---",
    ])();

  it("reads back on the same passage or the block around it", { timeout: 60_000 }, () => {
    let exact = 0;
    for (let round = 0; round < 300; round++) {
      const body = Array.from({ length: 1 + rand(6) }, block).join("\n\n");
      const file = pmd(body);
      const doc = load(file);
      const text = extractText(doc);
      const ranges = Array.from({ length: 3 }, () => {
        const from = rand(text.length);
        return { from, to: Math.min(text.length, from + 1 + rand(12)) };
      });
      const find = placeFinder(doc);
      const put = ranges.map(({ from, to }) => one({ place: find.placeOf(from, to) }));
      const out = write(file, { put }, doc);
      expect(out.left, body).toBe(0);
      expect(problems(out.text), out.text).toEqual(problems(file));
      const back = new Map(list(out.text, doc).map((c) => [c.key, c]));
      put.forEach((c, k) => {
        if (!c.place) return;
        const got = back.get(c.id)?.place;
        const at = got && find(got);
        const { from, to } = ranges[k];
        expect(at, `${JSON.stringify(ranges[k])}\n${out.text}`).toBeDefined();
        if (!at) return;
        // The line that closes a directive is no block: the one before it.
        if (/^\s*:+(\s|$)/.test(text.slice(from, to))) return;
        // It has characters in common with the passage it was put on.
        expect(at.from <= to && at.to >= from, `${from}-${to}\n${out.text}`).toBe(true);
        if (at.exact) exact++;
      });
    }
    expect(exact).toBeGreaterThan(300);
  });
});
