import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  applyPropertyEdit,
  type Property,
  type PropertyEdit,
  type PropertyKind,
  readProperties,
} from "../../../src/client/editor/properties/properties-source";

const note = (yaml: string) => `---\n${yaml}---`;
const inner = (source: string) => source.slice(4, -3);

/** The YAML after `edit`, or the reason it was refused. */
function after(yaml: string, edit: PropertyEdit): string {
  const result = applyPropertyEdit(note(yaml), edit);
  return result.ok ? inner(result.source) : `refused: ${result.reason}`;
}

const kinds = (yaml: string) => {
  const read = readProperties(note(yaml));
  if (!read.ok) return read.reason;
  return read.properties.map((p) => `${p.name} ${p.kind} ${p.items.join("|") || p.value}`.trim());
};

const set = (name: string, value: string, kind: PropertyKind = "text"): PropertyEdit => ({
  type: "set",
  name,
  value,
  kind,
});

describe("reading", () => {
  it("tells the kinds apart by the value as written", () => {
    expect(
      kinds(
        "title: Notes\nyear: 2026\npi: 3.14\ndone: true\nday: 2026-11-03\nat: 2026-11-03T09:30\n" +
          'quoted: "2026"\nquotedDay: "2026-11-03"\nempty:\nnone: null\ntags: [a, b]\naliases:\n- One\n- Two\n' +
          "nested:\n  a: 1\nlong: |\n  x\n  y\nnotADay: 2026-13-40\n",
      ),
    ).toEqual([
      "title text Notes",
      "year number 2026",
      "pi number 3.14",
      "done checkbox true",
      "day date 2026-11-03",
      "at datetime 2026-11-03T09:30",
      "quoted text 2026",
      "quotedDay text 2026-11-03",
      "empty text",
      "none text",
      "tags tags a|b",
      "aliases list One|Two",
      "nested fixed a: 1",
      "long fixed | x y",
      "notADay fixed 2026-13-40",
    ]);
  });

  it("leaves what a YAML 1.1 program reads as no text to the source", () => {
    const yaml = "at: 2024-01-01T10:00:00Z\npub: yes\nlen: 1:30\nq: 'yes'\n";
    expect(kinds(yaml)).toEqual([
      "at fixed 2024-01-01T10:00:00Z",
      "pub fixed yes",
      "len fixed 1:30",
      "q text yes",
    ]);
    expect(after(yaml, set("pub", "no"))).toBe("refused: unsupported");
  });

  it("leaves a date the browser's own field can't hold to the source", () => {
    const values = [
      "2026-12-24T24:00",
      "2026-12-24T09:60",
      "2026-12-24T09:30:60",
      "2026-12-32T09:30",
      "0000-01-01T00:00",
      "0000-01-01",
    ];
    for (const value of values) expect(kinds(`a: ${value}\n`)).toEqual([`a fixed ${value}`]);
  });

  it("reads a block with nothing in it, or only comments, as no properties", () => {
    expect(kinds("")).toEqual([]);
    expect(kinds("# nothing yet\n\n")).toEqual([]);
  });

  it.each([
    ["a: b: c\n", "invalid"],
    ["a: 1\na: 2\n", "invalid"],
    ["a: 1\n--- b\n", "invalid"],
    ["just text\n", "unsupported"],
    ["- a\n", "unsupported"],
    ["{a: 1}\n", "unsupported"],
    ["  a: 1\n", "unsupported"],
    ["a: &x 1\nb: *x\n", "unsupported"],
    ["a: !!str 1\n", "unsupported"],
    ["a: !foo 1\n", "unsupported"],
    ["2026: x\n", "unsupported"],
    ["<<: {a: 1}\n", "unsupported"],
    ["? a\n: 1\n", "unsupported"],
    [`a: ${"x".repeat(9000)}\n`, "large"],
  ])("leaves %j as text", (yaml, reason) => {
    expect(kinds(yaml)).toBe(reason);
  });

  it("leaves TOML as text", () => {
    expect(readProperties("+++\na = 1\n+++")).toEqual({ ok: false, reason: "toml" });
  });
});

describe("editing a value", () => {
  it("replaces only that value's source", () => {
    const yaml = "# top\ntitle:   Old # keep\n\ntags: [ a,b ]\n";
    expect(after(yaml, set("title", "New"))).toBe("# top\ntitle: New # keep\n\ntags: [ a,b ]\n");
  });

  it.each([
    ["plain text", "plain text"],
    ["2026", '"2026"'],
    ["yes", '"yes"'],
    ["true", '"true"'],
    ["12:30", '"12:30"'],
    ["2026-11-03", '"2026-11-03"'],
    ["null", '"null"'],
    ["~", '"~"'],
    ["a: b", '"a: b"'],
    ["a #b", '"a #b"'],
    ["#a", '"#a"'],
    ["[[Note]]", '"[[Note]]"'],
    ['He said "x"', 'He said "x"'],
    ['"x"', "'\"x\"'"],
    ["it's", "it's"],
    ["'x' \"y\"", '"\'x\' \\"y\\""'],
    ["- a", '"- a"'],
    ["*a", '"*a"'],
    ["&a", '"&a"'],
    ["!a", '"!a"'],
    ["C:\\notes", "C:\\notes"],
    ["https://example.com/a?b=c#d", "https://example.com/a?b=c#d"],
    ["---", "---"],
    ["n", '"n"'],
    ["🎈 日本", "🎈 日本"],
  ])("writes the text %j as %s", (value, written) => {
    expect(after("a: 1\n", set("a", value))).toBe(`a: ${written}\n`);
    expect(parse(`a: ${written}`)).toEqual({ a: value });
  });

  it("keeps the quotes the value had when the user started on it", () => {
    const edit = (quotes: "'" | '"') => ({ ...set("a", "it's"), quotes }) as PropertyEdit;
    expect(after("a: 'x'\n", edit("'"))).toBe("a: 'it''s'\n");
    expect(after('a: "x"\n', edit('"'))).toBe('a: "it\'s"\n');
  });

  it("fills an empty value and empties a full one, and keeps the comment", () => {
    expect(after("a:\nb: 1\n", set("a", "x"))).toBe("a: x\nb: 1\n");
    expect(after("a: \n", set("a", "x"))).toBe("a: x\n");
    expect(after("a: # why\n", set("a", "x"))).toBe("a: x # why\n");
    expect(after("a: null\n", set("a", "x"))).toBe("a: x\n");
    expect(after("a: x\nb: 1\n", set("a", ""))).toBe("a:\nb: 1\n");
    expect(after("a: x # why\n", set("a", ""))).toBe("a: # why\n");
  });

  it("writes numbers, dates and checkboxes as they are, and refuses what isn't one", () => {
    expect(after("a: 1\n", set("a", "4.50", "number"))).toBe("a: 4.50\n");
    expect(after("a: 1\n", set("a", "4,5", "number"))).toBe("refused: invalid-value");
    expect(after("a: true\n", set("a", "false", "checkbox"))).toBe("a: false\n");
    expect(after("a:\n", set("a", "2026-02-28", "date"))).toBe("a: 2026-02-28\n");
    expect(after("a:\n", set("a", "2026-02-30", "date"))).toBe("refused: invalid-value");
    expect(after("a:\n", set("a", "2026-02-28T10:15", "datetime"))).toBe("a: 2026-02-28T10:15\n");
  });

  it("never replaces a list or a nested value", () => {
    expect(after("a: [x]\n", set("a", "y"))).toBe("refused: unsupported");
    expect(after("a:\n  b: 1\n", set("a", "y"))).toBe("refused: unsupported");
  });
});

describe("editing a list", () => {
  const add = (value: string): PropertyEdit => ({
    type: "add-item",
    name: "tags",
    value,
    kind: "tags",
  });
  const remove = (index: number): PropertyEdit => ({ type: "remove-item", name: "tags", index });

  it("adds after the last item, in the list's own style", () => {
    expect(after("tags:\n- a\n- b # c\n\n# end\nz: 1\n", add("new"))).toBe(
      "tags:\n- a\n- b # c\n- new\n\n# end\nz: 1\n",
    );
    expect(after("tags:\n    -   a\n", add("new"))).toBe("tags:\n    -   a\n    -   new\n");
    expect(after("tags: [a, 'b']\n", add("new"))).toBe("tags: [a, 'b', new]\n");
    expect(after("tags: [a]\n", add("x, y"))).toBe('tags: [a, "x, y"]\n');
  });

  it("starts a list where there is none", () => {
    expect(after("tags:\nz: 1\n", add("new"))).toBe("tags:\n  - new\nz: 1\n");
    expect(after("tags: []\n", add("new"))).toBe("tags:\n  - new\n");
    expect(after("tags: [] # c\n", add("2026"))).toBe('tags: # c\n  - "2026"\n');
    expect(after("tags: a\n", add("new"))).toBe("refused: unsupported");
  });

  it("removes one item, and leaves an empty list", () => {
    expect(after("tags:\n  - a\n  # about b\n  - b # gone\n  - c\n", remove(1))).toBe(
      "tags:\n  - a\n  # about b\n  - c\n",
    );
    expect(after("tags: # c\n  - a\nz: 1\n", remove(0))).toBe("tags: [] # c\nz: 1\n");
    expect(after("tags: [a, b]\n", remove(0))).toBe("tags: [b]\n");
    expect(after("tags: [a]\n", remove(0))).toBe("tags: []\n");
  });

  it("refuses a list it can't change without rewriting it", () => {
    expect(after("tags: [a,\n  b]\n", add("new"))).toBe("refused: unsupported");
  });
});

it("removes an item folded over two lines, and edits a value that ends in a no-break space", () => {
  const folded = "a:\n  - x\n    z\n  - y\n";
  expect(after(folded, { type: "remove-item", name: "a", index: 0 })).toBe("a:\n  - y\n");
  expect(after("a: x\u00a0\n", set("a", "y"))).toBe('a: "y"\n');
});

describe("names, new properties and removal", () => {
  it("refuses a removal that would add a blank line to the text above", () => {
    const yaml = "a: |+\n  x\nb: 1\n\nc: 2\n";
    expect(after(yaml, { type: "remove", name: "b" })).toBe("refused: unsupported");
    expect(after(yaml, { type: "remove", name: "c" })).toBe("a: |+\n  x\nb: 1\n\n");
  });

  it("renames in place, quoting a name that needs it", () => {
    const rename = (to: string): PropertyEdit => ({ type: "rename", name: "a", to });
    expect(after("a: 1 # c\nb: 2\n", rename("x y"))).toBe("x y: 1 # c\nb: 2\n");
    expect(after("a: 1\n", rename("true"))).toBe('"true": 1\n');
    expect(after("a: 1\n", rename("x: y"))).toBe('"x: y": 1\n');
    expect(after("a: 1\nb: 2\n", rename("b"))).toBe("refused: name-taken");
    expect(after("a: 1\n", rename(" "))).toBe("refused: invalid-name");
    expect(after("a: [x]\n", rename("tags"))).toBe("tags: [x]\n");
  });

  it("adds at the end", () => {
    const add = (name: string, kind: PropertyKind): PropertyEdit => ({ type: "add", name, kind });
    expect(after("", add("a", "text"))).toBe("a:\n");
    expect(after("a: 1\n# end\n", add("b", "checkbox"))).toBe("a: 1\n# end\nb: false\n");
    expect(after("a: 1\n", add("tags", "tags"))).toBe("a: 1\ntags: []\n");
    expect(after("a: |\n  x\n", add("b", "date"))).toBe("a: |\n  x\nb:\n");
    expect(after("a: 1\n", add("a", "text"))).toBe("refused: name-taken");
  });

  it("removes a property with its value and leaves the comments above it", () => {
    const remove = (name: string): PropertyEdit => ({ type: "remove", name });
    const yaml = "# one\na: 1 # c\n# two\nb:\n  - x\n  - y\n\n# three\nc:\n  d: 1\n";
    expect(after(yaml, remove("a"))).toBe(yaml.replace("a: 1 # c\n", ""));
    expect(after(yaml, remove("b"))).toBe(yaml.replace("b:\n  - x\n  - y\n", ""));
    expect(after(yaml, remove("c"))).toBe(yaml.replace("c:\n  d: 1\n", ""));
  });
});

/** mulberry32: the same numbers every run. */
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("any edit of any properties", () => {
  const VALUES = [
    " plain", " 'q''q'", ' "d\\"q" # c', "", " # only a comment", " 12", " 4.5 # c", " true", " null",
    " 2026-11-03", " 2026-11-03T10:00", " |\n  one\n  # not a comment\n  two", " >-\n  folded\n  text",
    " [a, 'b', 3]", " []", " [] # c", " {x: 1, y: [2]}", "\n  - a\n  - b # c\n  # own line\n  - \"c\"",
    "\n- a\n\n- 2026", "\n  deep:\n    - 1\n  more: x # c", " a plain\n  over lines", " http://x.y/z#a",
  ]; // biome-ignore format: a table
  const BETWEEN = ["", "", "\n", "# note\n", "\n# note: with colon\n\n", "  # indented\n"];
  const TEXTS = [
    "x", "true", "no", "1e3", "0x1F", "08", "-", "?", ": ", "a:", "a: b", "a #b", "#t", "'", '"', "\\", "@a", "`a", "%a",
    "[x", "]", "{", "}", "a, b", "|", ">", "!x", "&x", "*x", "a\tb", "é", "🎈", "\u2028", "\u0085", "\ud800", "...", "---",
    "[[L|a]]", "a'b\"c", "2026-01-01", "1:20", "=", "<<", "null", "~", ".nan", ".inf", "+1", "x".repeat(1500),
  ]; // biome-ignore format: a table

  it("changes what was asked, and no other property", () => {
    const next = rng(20261224);
    const pick = <T>(from: readonly T[]) => from[Math.floor(next() * from.length)] as T;
    let made = 0;
    for (let run = 0; run < 1500; run++) {
      const names = ["title", "tags", '"q: k"', "long name", "é"].filter(() => next() < 0.7);
      const yaml =
        names.map((n) => `${pick(BETWEEN)}${n}:${pick(VALUES)}\n`).join("") + pick(BETWEEN);
      const read = readProperties(note(yaml));
      if (!read.ok) throw new Error(`${read.reason}: ${JSON.stringify(yaml)}`);
      for (const p of read.properties) {
        const value = pick(TEXTS);
        const edits: PropertyEdit[] = [
          { ...set(p.name, value), quotes: p.quotes } as PropertyEdit,
          { type: "add-item", name: p.name, value, kind: p.name === "tags" ? "tags" : "list" },
          { type: "remove-item", name: p.name, index: 0 },
          { type: "rename", name: p.name, to: value },
          { type: "remove", name: p.name },
          { type: "add", name: value, kind: pick(["text", "checkbox", "list"] as const) },
        ];
        const edit = pick(edits);
        const result = applyPropertyEdit(note(yaml), edit);
        if (!result.ok) {
          expectRefusal(p, edit, result.reason, yaml);
          continue;
        }
        made++;
        // Read by the parser itself, not by the code under test.
        const was = parse(yaml) ?? {};
        const now = parse(inner(result.source)) ?? {};
        const about = edit.type === "add" ? value : p.name;
        const others = (o: Record<string, unknown>, extra: string) =>
          Object.fromEntries(Object.entries(o).filter(([k]) => k !== about && k !== extra));
        expect(others(now, edit.type === "rename" ? edit.to : about)).toEqual(others(was, about));
        if (edit.type === "set") expect(now[about]).toBe(value);
        if (edit.type === "add-item") expect(now[about].at(-1)).toBe(value);
        if (edit.type === "rename") expect(now[edit.to]).toEqual(was[about]);
      }
    }
    expect(made).toBeGreaterThan(1500);
  });

  /** An edit a user can ask for is refused only where the source can't take it. */
  function expectRefusal(p: Property, edit: PropertyEdit, reason: string, yaml: string) {
    const about = `${JSON.stringify(edit)} in ${JSON.stringify(yaml)}`;
    if (edit.type === "set") expect(["fixed", "list", "tags"], about).toContain(p.kind);
    else if (edit.type === "add-item") {
      expect(p.kind === "list" || p.kind === "tags" || p.value === "", about).toBe(false);
    } else if (edit.type === "remove-item") expect(p.items, about).toEqual([]);
    else if (edit.type === "rename" || edit.type === "add") {
      const long = (edit.type === "add" ? edit.name : edit.to).length > 1000;
      expect(long || reason !== "unsupported", about).toBe(true);
    } else expect.unreachable(about);
  }
});
