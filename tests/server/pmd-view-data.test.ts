import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseContainer } from "../../src/server/file-io/pmd/container";
import {
  drawsNote,
  parseCompound,
  pmdViewData,
  readBreakRules,
  readNumberRules,
} from "../../src/server/file-io/pmd/view-data";
import {
  DEFAULT_BREAK_RULES,
  isNumberMark,
  isNumberRule,
  MAX_BREAK_RULES,
  matchesChain,
  resolveBreaks,
  resolveNumberFormat,
} from "../../src/shared/pmd/view-data";

/**
 * What the editor draws from a `.pmd`'s non-body sections (pmd-render plan,
 * PR A): the style's page breaks matched by LAYOUT 3.2's cascade, the form's
 * values (SPEC 2.3) and the meta's `lang`.
 */

function container(text: string) {
  const parsed = parseContainer(text);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
  return parsed.container;
}

describe("readBreakRules", () => {
  it("reads long runs of spaces in linear time", () => {
    const pad = " ".repeat(200_000);
    const t = Date.now();
    const rules = readBreakRules(`h2 { break-before: page${pad}x${pad}!${pad}important }`);
    const c = container(
      `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\nHi\n%PMD:form\nnotes: a${pad}b\n%PMD:end\n`,
    );
    expect(pmdViewData(c).form.notes).toBe(`a${pad}b`.slice(0, 2000));
    expect(rules.at(-1)?.before).toBe(`page${pad}x`);
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it("never reads a declaration out of another property's string", () => {
    expect(readNumberRules(`td { content: "x; number-decimal: ','; y: " }`)).toEqual([]);
    const breaks = readBreakRules(`h2 { content: 'a; break-before: page; b' }`);
    expect(breaks.filter((r) => r.chain[0]?.type === "h2")).toEqual([]);
    expect(readNumberRules(`td { content: "a;b"; number-decimal: "," }`)[0]?.decimal).toBe(",");
    // A quote in an unquoted url starts no string: CSS ends the url at `)`.
    expect(
      readNumberRules(`td { background: url(it's.png); number-decimal: "," }`)[0]?.decimal,
    ).toBe(",");
    const kept = readBreakRules(`h2 { background: URL(a'b.png); break-before: page }`);
    expect(kept.some((r) => r.chain[0]?.type === "h2")).toBe(true);
  });

  it("reads a value marked !important", () => {
    const rules = readBreakRules("h2 { break-before: page !important }");
    expect(rules.at(-1)?.before).toBe("page");
  });

  it("keeps the default sheet's page-break rule first", () => {
    expect(readBreakRules("")).toEqual([...DEFAULT_BREAK_RULES]);
  });

  it("reads break rules and skips at-rules, comments and rules with no break", () => {
    const rules = readBreakRules(
      [
        "/* #skip { break-before: page } */",
        '@font-face { font-family: "x{"; src: url(asset:a); }',
        "@page { @bottom-center { content: counter(page); } }",
        "body { font-size: 11pt; }",
        "h1.cover { font-size: 28pt; break-after: page; }",
        "#why, note p { break-before: page; page-label: decimal 1; }",
      ].join("\n"),
    );
    expect(rules.slice(1).map((r) => [r.chain, r.before, r.after, r.specificity])).toEqual([
      [[{ type: "h1", classes: ["cover"] }], undefined, "page", [0, 1, 1]],
      [[{ id: "why", classes: [] }], "page", undefined, [1, 0, 0]],
      [
        [
          { type: "note", classes: [] },
          { type: "p", classes: [] },
        ],
        "page",
        undefined,
        [0, 0, 2],
      ],
    ]);
  });

  it("drops a selector outside the subset and keeps the rest of its list", () => {
    const rules = readBreakRules("p:first-child, h2 > p, #a { break-before: page }");
    expect(rules.slice(1).map((r) => r.chain)).toEqual([[{ id: "a", classes: [] }]]);
  });

  it("caps the number of rules", () => {
    const css = Array.from(
      { length: MAX_BREAK_RULES + 50 },
      (_, i) => `#x${i} { break-before: page }`,
    ).join("\n");
    expect(readBreakRules(css)).toHaveLength(MAX_BREAK_RULES);
  });

  it("finishes on an unclosed block or string", () => {
    expect(readBreakRules('h1 { content: "x; break-before: page').length).toBeGreaterThanOrEqual(1);
    expect(readBreakRules("h1 { break-before: page").at(-1)?.before).toBe("page");
  });
});

describe("parseCompound", () => {
  it.each([
    ["h1", { type: "h1", classes: [] }],
    [".a.b", { classes: ["a", "b"] }],
    ["note#n.w", { type: "note", id: "n", classes: ["w"] }],
  ])("reads %s", (src, want) => {
    expect(parseCompound(src)).toEqual(want);
  });
  it.each(["", "#a#b", "p:hover", "*", "[x]"])("refuses %j", (src) => {
    expect(parseCompound(src)).toBeNull();
  });
});

describe("resolveBreaks", () => {
  const rules = readBreakRules(
    [
      "#why { break-before: page }",
      "h2 { break-before: auto }",
      "page-break.soft { break-before: auto }",
    ].join("\n"),
  );

  it("lets an id beat a type, whatever the order", () => {
    expect(resolveBreaks(rules, { type: "h2", id: "why" }, [])).toEqual({
      before: true,
      after: false,
    });
    expect(resolveBreaks(rules, { type: "h2" }, [])).toEqual({ before: false, after: false });
  });

  it("lets the document's style turn the default page break off", () => {
    expect(resolveBreaks(rules, { type: "page-break" }, []).before).toBe(true);
    expect(resolveBreaks(rules, { type: "page-break", classes: ["soft"] }, []).before).toBe(false);
  });

  it("matches the descendant combinator through any depth", () => {
    const chain = [
      { type: "note", classes: [] },
      { type: "p", classes: [] },
    ];
    expect(matchesChain(chain, { type: "p" }, [{ type: "note" }, { type: "blockquote" }])).toBe(
      true,
    );
    expect(matchesChain(chain, { type: "p" }, [{ type: "blockquote" }])).toBe(false);
  });

  it("lets the later of two equal rules win", () => {
    const r = readBreakRules("h1 { break-after: page }\nh1 { break-after: avoid }");
    expect(resolveBreaks(r, { type: "h1" }, []).after).toBe(false);
  });
});

describe("readNumberRules", () => {
  it("reads the three marks with their case, and none for no groups", () => {
    const [r] = readNumberRules(
      'table { number-decimal: ","; number-group: "."; number-minus: "−" }',
    );
    expect(r).toMatchObject({ decimal: ",", group: ".", minus: "−" });
    expect(readNumberRules("td.x { number-group: NONE }")[0].group).toBeNull();
  });

  it("skips a mark LAYOUT 7.3 does not allow, keeping an earlier one", () => {
    const [r] = readNumberRules(
      'td { number-decimal: ","; number-decimal: "1"; number-group: "\\"; number-minus: "toolong" }',
    );
    expect(r).toMatchObject({ decimal: "," });
    expect(r.group).toBeUndefined();
    expect(r.minus).toBeUndefined();
    expect(readNumberRules('td { number-decimal: "" }')).toEqual([]);
  });

  it("skips a mark that could make an amount read differently: other digits, bidi, invisible, combining", () => {
    for (const mark of [
      "\uFF11",
      "\u0663",
      "\u00B2",
      "\u202E",
      "\u2066",
      "\u200B",
      "\u0338",
      "\uE000",
      ";",
    ]) {
      expect(readNumberRules(`td { number-group: "${mark}" }`)).toEqual([]);
      expect(isNumberMark(mark, "group")).toBe(false);
    }
    // Spaces a document may group with are fine.
    expect(readNumberRules('td { number-group: "\u2009" }')[0].group).toBe("\u2009");
    expect(isNumberMark("\u00A0", "group")).toBe(true);
  });

  it("refuses a plus sign as a mark, and drops a group mark equal to the decimal mark", () => {
    expect(readNumberRules('td { number-minus: "+" }')).toEqual([]);
    const r = readNumberRules('td { number-decimal: "."; number-group: "." }');
    expect(resolveNumberFormat(r, { type: "td" }, [])).toEqual({
      decimal: ".",
      group: null,
      minus: "-",
    });
  });

  it("refuses a blank minus or decimal mark, and letters that read as digits", () => {
    expect(readNumberRules('td { number-minus: " " }')).toEqual([]);
    expect(readNumberRules('td { number-decimal: "\u2009" }')).toEqual([]);
    expect(readNumberRules('td { number-group: "l" }')).toEqual([]);
    expect(readNumberRules('td { number-minus: "\u3164" }')).toEqual([]);
    expect(readNumberRules('td { number-group: " " }')[0].group).toBe(" ");
  });

  it("draws only marks from each mark's own list, so a minus is never a decimal point", () => {
    for (const minus of [".", ",", "\u2800", "\u2795", "\u207A", "--"]) {
      expect(readNumberRules(`td { number-minus: "${minus}" }`)).toEqual([]);
    }
    expect(readNumberRules('td { number-decimal: "-" }')).toEqual([]);
    expect(readNumberRules('td { number-minus: "\u2212" }')[0].minus).toBe("\u2212");
    expect(readNumberRules('td { number-decimal: "\u066B" }')[0].decimal).toBe("\u066B");
  });

  it("reads a mark in single quotes too", () => {
    expect(readNumberRules("table { number-decimal: ','; number-group: '.' }")[0]).toMatchObject({
      decimal: ",",
      group: ".",
    });
  });

  it("ignores a property named after an Object member", () => {
    const text =
      'td { constructor: "."; toString: ","; __proto__: "." }\ntd { number-decimal: "," }';
    expect(() => readNumberRules(text)).not.toThrow();
    expect(readNumberRules(text)).toHaveLength(1);
  });

  it("decodes a mark's CSS escapes", () => {
    const [r] = readNumberRules('table { number-group: "\\202F"; number-decimal: "\\2C " }');
    expect(r).toMatchObject({ group: "\u202F", decimal: "," });
    expect(readNumberRules('td { number-group: "\\0" }')).toEqual([]);
  });

  it("reads past !important without weighing it (LAYOUT 3.2 has none)", () => {
    const r = readNumberRules(
      'td { number-decimal: "," !important }\n#order td { number-decimal: "." }',
    );
    const f = resolveNumberFormat(r, { type: "td" }, [{ type: "table", id: "order" }]);
    expect(f.decimal).toBe(".");
    // A later mark in the same block wins, as for any declaration.
    const [same] = readNumberRules('td { number-decimal: "," !important; number-decimal: "." }');
    expect(same.decimal).toBe(".");
  });

  it("reads a mark marked !IMPORTANT in any case", () => {
    expect(readNumberRules('td { number-decimal: "," !IMPORTANT }')[0].decimal).toBe(",");
  });

  it("lets the editor drop a malformed number rule from the server", () => {
    const good = readNumberRules('td.x { number-decimal: "," }')[0];
    const bad = [
      {},
      { ...good, chain: [{}] },
      { ...good, decimal: "\uFF11" },
      { ...good, specificity: [1] },
      null,
    ];
    expect([good, ...bad].filter(isNumberRule)).toEqual([good]);
  });

  it("reads the invoice sample's style", () => {
    const text = readFileSync(join(__dirname, "../fixtures/pmd/invoice.pmd"), "utf8");
    const view = pmdViewData(container(text));
    const f = resolveNumberFormat(view.numbers ?? [], { type: "td" }, [{ type: "table" }]);
    expect(f).toEqual({ decimal: ",", group: ".", minus: "-" });
  });
});

describe("pmdViewData", () => {
  it("reads the form's values and the meta's lang", () => {
    const c = container(
      "%PMD-0.1\n%PMD:meta\ntitle: T\nlang: pt-BR\n%PMD:body\nHi\n%PMD:form\nname: Ada\nname: second\nbad line\nterms: yes\n%PMD:end\n",
    );
    expect(pmdViewData(c)).toEqual({
      breaks: [...DEFAULT_BREAK_RULES],
      numbers: [],
      form: { name: "Ada", terms: "yes" },
      lang: "pt-BR",
      plainNote: true,
    });
  });

  it.each([
    ["note { border: 1pt solid #000 }", true],
    ["note { border-left: 2pt solid rgb(0 0 0) }", true],
    ["note { background: #eee }", true],
    ["note { border-style: dashed }", true],
    ["note { border: 1pt solid #000 } note { border-top: none }", true],
    ["note { border: 1pt solid #000 } note { border: none }", false],
    ["note { border-left: 1pt solid #000; border-width: 0 }", false],
    ["note { background: #eee } note { background: transparent !important }", false],
    ["note { border: 0 }", false],
    ["note { border: 1pt #000 }", false],
    ["note { border-inline-start: 2pt solid #1a4f8b; padding: 6pt }", true],
    ["note { border-block-end-style: dotted }", true],
    ["note { border-inline-start: 2pt solid #000 } note { border-inline: none }", false],
    ["note { border: 1pt solid #000; border-width: 2pt }", true],
    ["note { border-collapse: collapse; border-radius: 2pt; color: red }", false],
    ["note.warn { border: 1pt solid #000 } p { border: 1pt solid #000 }", false],
  ])("says whether a box has an edge or a fill: %s", (css, drawn) => {
    expect(drawsNote(css)).toBe(drawn);
  });

  it("keeps a name's first entry even when it is empty", () => {
    const c = container(
      "%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\nHi\n%PMD:form\nterms:\nterms: yes\n%PMD:end\n",
    );
    expect(pmdViewData(c).form).toEqual({ terms: "" });
  });

  it("leaves out a lang that is not a language tag", () => {
    const c = container("%PMD-0.1\n%PMD:meta\nlang: not a tag\n%PMD:body\nHi\n%PMD:end\n");
    expect(pmdViewData(c).lang).toBeUndefined();
  });

  it("reads the spec's article sample: the text starts on a new page at #why", () => {
    const text = readFileSync(join(__dirname, "../fixtures/pmd/article.pmd"), "utf8");
    const view = pmdViewData(container(text));
    expect(resolveBreaks(view.breaks, { type: "h2", id: "why" }, []).before).toBe(true);
    expect(view.lang).toBe("en");
  });
});
