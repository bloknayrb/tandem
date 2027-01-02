// @vitest-environment node
import mermaid from "mermaid";
import { beforeAll, describe, expect, it } from "vitest";
import { drawDiagram, setUpMermaid } from "../../src/client/editor/diagram/draw-diagram";
import { gateSvg } from "../../src/client/editor/diagram/gate-svg";
import { closeWaysOut } from "../../src/client/editor/diagram/no-network";

/** The worker's half, with the real Mermaid, which needs no page to draw. */

beforeAll(() => setUpMermaid(mermaid));

const draw = async (source: string, dark = false) => {
  const r = await drawDiagram(mermaid, { source, dark, background: dark ? "#26262c" : "#ffffff" });
  return "src" in r ? { ...r, svg: decodeURIComponent(r.src) } : r;
};
const svgOf = async (source: string, dark = false) => {
  const r = await draw(source, dark);
  if (!("svg" in r)) throw new Error(r.error);
  return r.svg;
};

describe("drawDiagram", () => {
  it.each([
    ["flowchart", "graph TD\n A --> B"],
    ["sequence", "sequenceDiagram\n A-->>B: Hi"],
    ["state", "stateDiagram-v2\n [*] --> S"],
    ["class", "classDiagram\n A ..> B : uses"],
    ["entities", "erDiagram\n A }|..|{ B : x"],
    ["gantt", "gantt\n dateFormat YYYY-MM-DD\n T :2026-01-01, 3d"],
    ["pie", 'pie\n "a" : 1\n "b" : 2'],
    ["mind map", "mindmap\n r((x))\n  a"],
  ])("draws a %s as a picture of a known size", async (_kind, source) => {
    const r = await draw(source);
    expect(r).toMatchObject({ src: expect.stringMatching(/^data:image\/svg\+xml,/) });
    expect("width" in r && r.width > 0 && r.height > 0).toBe(true);
  });

  // Each kind Mermaid has, and the options that change what it writes: the gate stops none of them.
  it.each([
    "flowchart LR\n A --> B",
    '%%{init: {"flowchart": {"htmlLabels": true, "useMaxWidth": false}}}%%\ngraph TD\n A["`**a** b`"] --> B',
    "gitGraph\n commit\n branch b\n commit\n checkout main\n merge b",
    "timeline\n title T\n 2026 : a : b",
    "journey\n title T\n section S\n  a: 5: Me",
    "quadrantChart\n x-axis a --> b\n y-axis c --> d\n P: [0.3, 0.6]",
    "xychart-beta\n x-axis [a, b]\n bar [1, 2]\n line [2, 1]",
    "requirementDiagram\n requirement r {\n id: 1\n text: t\n risk: high\n verifymethod: test\n }",
    "block-beta\n columns 2\n a b",
    "architecture-beta\n group g(cloud)[G]\n service s(server)[S] in g",
    "kanban\n todo[Todo]\n  a[One]",
    'packet-beta\n 0-15: "a"\n 16-31: "b"',
    "radar-beta\n axis a, b, c\n curve x{1,2,3}",
    'treemap-beta\n "A"\n  "B": 1\n  "C": 2',
  ])("draws %j", async (source) => {
    expect(await draw(source)).toMatchObject({ src: expect.stringMatching(/^data:/) });
  });

  it("leaves nothing in the picture that a picture can't show, follow or stop", async () => {
    const svg = await svgOf(
      'graph TD\n A e1@--> B\n e1@{ animate: true }\n click A "https://example.com"',
    );
    const lower = svg.toLowerCase();
    for (const not of ["var(", "color(", "<animate", "<script", "<a ", "<a>", "example.com"]) {
      expect(lower).not.toContain(not);
    }
  });

  // The gate reads attributes and refuses CSS, so this is what every kind has to stay drawable by.
  it("writes no CSS for what a source styles, animates or hides in a label", async () => {
    for (const source of [
      "graph TD\n A --> B\n classDef default stroke-dash\\61rray:0.001 0.001,stroke:#f00",
      "graph TD\n A --> B\n classDef default stroke-dasharray/**/:0.001 0.001",
      "graph TD\n A --> B\n classDef default animation:spin 1s infinite,transition:all 1s",
      '%%{init: {"themeCSS": ".node{stroke-dasharray:0.001}"}}%%\ngraph TD\n A --> B',
      'graph TD\n A["a style=#quot;zoom:9#quot; #lt;style#gt;"] --> B',
      "sankey-beta\na,b,3",
      "venn-beta\n set A\n set B\n union A,B",
      'C4Context\n Person(a, "b")',
    ]) {
      const svg = await svgOf(source);
      expect(svg).not.toMatch(/0\.001|animation:|transition|zoom:9"/);
    }
  });

  it("says where the source goes wrong, in lines of the whole source", async () => {
    expect(await draw("graph TD\n A[Start --> B")).toMatchObject({
      error: expect.stringMatching(/^Line 2: /),
    });
    expect(await draw("---\ntitle: x\n---\ngraph TD\n A[Start --> B")).toMatchObject({
      error: expect.stringMatching(/^Line 5: /),
    });
    expect(await draw("hello there")).toEqual({
      error: "This does not start with a kind of Mermaid diagram.",
    });
  });

  it("does not let the source lift a limit", async () => {
    const chain = Array.from({ length: 2_100 }, (_, i) => `n${i} --> n${i + 1}`).join("\n");
    const lifted = '%%{init: {"maxEdges": 99999, "limits": {"maxEdges": 99999}}}%%\n';
    expect(await draw(`${lifted}graph TD\n${chain}`)).toEqual({
      error: "This diagram is too large to draw.",
    });
    expect(await draw(`graph TD\n A\n%% ${"x".repeat(50_000)}`)).toEqual({
      error: "This diagram is too large to draw.",
    });
  });

  it("goes by the page, or by the theme that the source picks", async () => {
    const plain = "graph TD\n A --> B";
    expect(await svgOf(plain, true)).not.toBe(await svgOf(plain));
    expect(await draw(plain, true)).toMatchObject({ paper: undefined });
    const themed = (theme: string) => `---\nconfig:\n  theme: ${theme}\n---\n${plain}`;
    expect(await draw(themed("forest"), true)).toMatchObject({ paper: "#ffffff" });
    expect(await draw(themed("dark"))).toMatchObject({ paper: "#1f2020" });
    // Forest's own green, on a dark page too.
    expect(await svgOf(themed("forest"), true)).toContain('fill="#cde498"');
    const colors = (lines: string) => themed(`base\n  themeVariables:\n${lines}`);
    expect(await draw(colors("    darkMode: true"))).toMatchObject({ paper: "#1f2020" });
    expect(await draw(colors('    background: "#123456"'))).toMatchObject({ paper: "#123456" });
    expect(await draw(colors('    background: "url(x)"'))).toMatchObject({ paper: "#ffffff" });
  });

  it("refuses pictures and dashes that the source brings", async () => {
    expect(
      await draw('graph TD\n a@{ img: "data:image/png;base64,iVBORw0KGgo=", h: 50 }'),
    ).toHaveProperty("error");
    expect(
      await draw("graph TD\n a((x))\n classDef default stroke-dasharray:0.001 0.001"),
    ).toMatchObject({ error: expect.stringContaining("dashes") });
  });
});

describe("gateSvg", () => {
  const gate = (body: string) => gateSvg(`<svg>${body}</svg>`, 10, 10);

  it.each(["5 5", "3", "0", "none", "2px, 2px", "0 4"])("lets dashes of %s through", (dashes) => {
    expect(gate(`<path stroke-dasharray="${dashes}"/>`)).toHaveProperty("svg");
  });
  it.each(["0.001 0.001", ".1", "0.0001em", "1e-3", "calc(1px)", "1%", "0 0.01"])(
    "refuses dashes of %s",
    (dashes) => {
      expect(gate(`<path stroke-dasharray='${dashes}'/>`)).toHaveProperty("error");
    },
  );
  it("reads what is left once animations are taken out", () => {
    expect(gate("<sty<set/>le>a{}</style>")).toHaveProperty("error");
  });

  it("refuses CSS, which it can't read, but for the two things Mermaid writes", () => {
    for (const known of ["", "max-width:168.5px", "mix-blend-mode:multiply"])
      expect(gate(`<path style="${known}"/>`)).toHaveProperty("svg");
    for (const body of [
      "<style>a{}</style>",
      "<foreignObject/>",
      '<path style="animation:a 1s"/>',
      '<path style="max-width:1px;stroke-dash\\61rray:0.001"/>',
    ])
      expect(gate(body)).toHaveProperty("error");
  });
  it("refuses a size that is none, or too large", () => {
    for (const [w, h] of [
      [0, 5],
      [Number.NaN, 5],
      [5, 20_001],
      [Number.POSITIVE_INFINITY, 5],
    ])
      expect(gateSvg("<svg/>", w, h)).toHaveProperty("error");
  });
  it("takes animations out", () => {
    expect(gate('<path><animate x="1"/><set a="b"></set></path>')).toEqual({
      svg: "<svg><path></path></svg>",
    });
  });
});

describe("closeWaysOut", () => {
  it("takes them off the scope and what it inherits from, for good", () => {
    const base = { fetch: () => 1, WebSocket: class {} };
    const scope = Object.create(base) as Record<string, unknown>;
    scope.XMLHttpRequest = class {};
    closeWaysOut(scope);
    expect([scope.fetch, scope.WebSocket, scope.XMLHttpRequest]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(base).not.toHaveProperty("fetch");
    expect(() => {
      "use strict";
      scope.fetch = () => 2;
    }).toThrow();
  });
});
