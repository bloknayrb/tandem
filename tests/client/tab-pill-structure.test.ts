/**
 * What `measureTabFloor` (`src/client/tabs/tab-floor.ts`) assumes about the tab
 * pill, pinned from `TabItem.svelte`'s source (#1845). It sums the pill's
 * in-flow children, so three edits change every adaptive tab's width with no
 * error: a new in-flow child (its width and a gap), an in-flow child that can
 * shrink or has a margin (measured wrong), and a name span that grows (the
 * function then measures its own output, and adaptive tabs become uniform).
 *
 * The owner mark's width and padding are NOT pinned: they are measured live, so
 * the floor follows them. The real-layout check is `tests/e2e/tab-overflow.spec.ts`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AST, parse } from "svelte/compiler";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(
  join(import.meta.dirname, "../../src/client/tabs/TabItem.svelte"),
  "utf8",
);
const HINT =
  "measureTabFloor (src/client/tabs/tab-floor.ts) sums the pill's in-flow children; teach it about this one, or make it position: absolute";

type Node = AST.Fragment["nodes"][number];
type El = Extract<Node, { attributes: unknown[] }>;

const attr = (el: El, name: string): string | undefined => {
  const a = el.attributes.find((x) => x.type === "Attribute" && x.name === name);
  return a ? SOURCE.slice(a.start, a.end) : undefined;
};
const classes = (el: El): string[] =>
  (attr(el, "class") ?? "").match(/^class="([^"{]*)"$/)?.[1].split(/\s+/) ?? [];

function find(nodes: Node[], test: (el: El) => boolean): El | undefined {
  for (const n of nodes) {
    if ("attributes" in n && test(n as El)) return n as El;
    const inner = "fragment" in n ? find((n.fragment as AST.Fragment).nodes, test) : undefined;
    if (inner) return inner;
  }
  return undefined;
}

/** Every element the pill can hold directly. Throws on a node it can't see into. */
function directChildren(nodes: Node[]): El[] {
  return nodes.flatMap((n): El[] => {
    if (n.type === "Comment" || (n.type === "Text" && n.data.trim() === "")) return [];
    if (n.type === "IfBlock") {
      return [...directChildren(n.consequent.nodes), ...directChildren(n.alternate?.nodes ?? [])];
    }
    if (n.type === "RegularElement" || n.type === "Component") return [n as El];
    throw new Error(`${n.type} directly in the tab pill: ${HINT}`);
  });
}

const ast = parse(SOURCE, { modern: true });
const css = SOURCE.slice(ast.css?.content.start, ast.css?.content.end).replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);
/** Bodies of every rule, `@media` ones included, that styles `.cls` itself. */
const rulesFor = (cls: string): string[] =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector]) =>
      selector.split(",").some((s) => new RegExp(`\\.${cls}(?![\\w-])[^\\s>+~]*$`).test(s.trim())),
    )
    .filter(([, selector]) => !selector.includes("::"))
    .map(([, , body]) => body);

const pill = find(ast.fragment.nodes, (el) => classes(el).includes("tab-pill"));
const kids = pill ? directChildren(pill.fragment.nodes) : [];
const isAbsolute = (el: El) => {
  const positions = classes(el)
    .flatMap(rulesFor)
    .flatMap((body) => [...body.matchAll(/(?:^|[;\s])position:\s*([\w-]+)/g)].map((m) => m[1]));
  return positions.length > 0 && positions.every((v) => v === "absolute");
};
const inFlow = kids.filter((el) => !isAbsolute(el));
const nameSpan = inFlow.find((el) => attr(el, "data-testid")?.includes("tab-name-"));

describe("the tab pill's structure, as measureTabFloor reads it", () => {
  it("has only the owner mark and the name (or the rename input) in flow", () => {
    const ids = inFlow.map((el) =>
      el === nameSpan ? "name" : el.type === "Component" ? el.name : classes(el).join("."),
    );
    expect(ids.sort(), HINT).toEqual(["TabRenameInput", "name", "tab-owner-badge"]);
    // The absolute ones were seen, so a broken lookup can't pass as "none".
    expect(kids.length).toBeGreaterThanOrEqual(inFlow.length + 3);
  });

  it("keeps the owner mark at a fixed size with no margin", () => {
    const body = rulesFor("tab-owner-badge").join(";");
    expect(body).toMatch(/(?:^|[;\s])flex:\s*none/);
    expect(body.match(/(?:^|[;\s])flex(?:-[a-z]+)?:/g), HINT).toHaveLength(1);
    // getBoundingClientRect leaves margins out.
    expect(body, HINT).not.toMatch(/(?:^|[;\s])margin/);
  });

  it("never lets the name span grow", () => {
    expect(nameSpan).toBeDefined();
    if (!nameSpan) return;
    const style = attr(nameSpan, "style") ?? "";
    expect(style).toContain("min-width: 0;");
    expect(style, "a grown name makes measureTabFloor measure its own output").not.toMatch(
      /(?:^|[\s`;])(?:flex(?:-[a-z]+)?|width):/,
    );
    const other = nameSpan.attributes.filter(
      (a) =>
        a.type === "StyleDirective" || a.type === "ClassDirective" || a.type === "SpreadAttribute",
    );
    expect(other, "style the name span only in its `style` attribute").toEqual([]);
    expect(attr(nameSpan, "class")).toBeUndefined();
  });
});
