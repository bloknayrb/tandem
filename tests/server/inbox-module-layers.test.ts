/**
 * The inbox's files import each other in one direction only, and the rest of
 * the server reaches them through a listed set of doors.
 *
 * `src/server/mcp/awareness.ts` was one 4,200-line file until tech-debt plan
 * step D1.2 split it into `src/server/inbox/` plus `mcp/inbox-tools.ts`. Inside
 * one file every function could reach every other and all the module state. As
 * separate files that reach is an import, so it can be pinned: a file may import
 * only files earlier in `LAYERS`, and the files outside the directory that
 * import each inbox file are listed exactly. A new importer of `state.ts` (the
 * module-level ledgers and maps) is the change this exists to make visible.
 *
 * Read from the resolved import graph `tests/docs/import-cycles.test.ts` uses,
 * so static, type-only, re-export and quoted dynamic imports all count, by
 * whatever spelling (alias, no extension) they are written in.
 */
import { describe, expect, it } from "vitest";
import { IMPORTS } from "../helpers/import-graph.js";
import { INBOX_DIR, INBOX_TOOLS_FILE, inboxFiles } from "../helpers/inbox-source.js";
import { filesMentioning, SRC_FILES } from "../helpers/src-tree.js";

/** Lowest first. A file imports only from files above it in this list. */
const LAYERS = [
  "types",
  "state",
  "annotations",
  "ledgers",
  "waiting",
  "collect-document",
  "collect",
  "chat",
  "chat-settle",
  "response-text",
] as const;

/** Files outside `src/server/inbox/` that import each inbox file. */
const OUTSIDE_IMPORTERS: Record<(typeof LAYERS)[number], readonly string[]> = {
  types: [INBOX_TOOLS_FILE],
  state: ["src/server/index.ts", INBOX_TOOLS_FILE],
  annotations: [],
  ledgers: [INBOX_TOOLS_FILE],
  waiting: [
    "src/server/acp/unanswered.ts",
    "src/server/codex-wake/waiting.ts",
    "src/server/index.ts",
  ],
  "collect-document": [],
  collect: [INBOX_TOOLS_FILE],
  chat: ["src/server/local-period-wiring.ts", "src/server/mcp/channel-routes.ts", INBOX_TOOLS_FILE],
  "chat-settle": ["src/server/codex-wake/waiting.ts", "src/server/index.ts", INBOX_TOOLS_FILE],
  "response-text": [INBOX_TOOLS_FILE],
};

/** `src/server/inbox/<name>.ts` to its layer name, or null for any other file. */
function layerOf(file: string): (typeof LAYERS)[number] | null {
  const match = new RegExp(`^${INBOX_DIR}/([a-z-]+)\\.ts$`).exec(file);
  return match && (LAYERS as readonly string[]).includes(match[1] as string)
    ? (match[1] as (typeof LAYERS)[number])
    : null;
}

/** What a file imports, resolved to `src/` paths (aliases and extensionless forms included). */
function importsOf(file: string): string[] {
  const targets = IMPORTS.get(file);
  expect(targets, file).toBeDefined();
  return targets as string[];
}

describe("the inbox's files (tech-debt D1.2)", () => {
  it("are exactly the listed layers plus the tool registration", () => {
    expect(inboxFiles()).toEqual([
      ...LAYERS.map((name) => `${INBOX_DIR}/${name}.ts`).sort(),
      INBOX_TOOLS_FILE,
    ]);
  });

  it("each import only files below them", () => {
    for (const [rank, name] of LAYERS.entries()) {
      for (const target of importsOf(`${INBOX_DIR}/${name}.ts`)) {
        if (!target.startsWith(`${INBOX_DIR}/`)) continue;
        const layer = layerOf(target);
        expect(layer, `${name} imports ${target}`).not.toBeNull();
        expect(
          LAYERS.indexOf(layer as (typeof LAYERS)[number]),
          `${name} imports ${target}`,
        ).toBeLessThan(rank);
      }
    }
    // The positive anchor: the graph holds real edges.
    expect(importsOf(`${INBOX_DIR}/collect.ts`)).toContain(`${INBOX_DIR}/collect-document.ts`);
    // The graph resolves quoted specifiers only, so a template-literal
    // `import()` of an inbox file would be an edge it cannot see.
    const templated = [...SRC_FILES].filter(([, text]) => /\bimport\s*\(\s*`[^`]*inbox/.test(text));
    expect(templated.map(([file]) => file)).toEqual([]);
  });

  it("never import the tool registration, the MCP server or the entry point", () => {
    const upward = [INBOX_TOOLS_FILE, "src/server/mcp/server.ts", "src/server/index.ts"];
    for (const name of LAYERS) {
      expect(
        importsOf(`${INBOX_DIR}/${name}.ts`).filter((target) => upward.includes(target)),
        name,
      ).toEqual([]);
    }
  });

  it("are imported from outside their directory by the listed files only", () => {
    const found: Record<string, string[]> = Object.fromEntries(LAYERS.map((name) => [name, []]));
    for (const [file, targets] of IMPORTS) {
      if (file.startsWith(`${INBOX_DIR}/`)) continue;
      for (const target of targets) {
        const layer = layerOf(target);
        if (layer && !found[layer]?.includes(file)) found[layer]?.push(file);
      }
    }
    for (const name of LAYERS) {
      expect(found[name]?.sort(), name).toEqual([...OUTSIDE_IMPORTERS[name]].sort());
    }
  });

  it("the module state is taken from outside by name: the handover and two test faults", () => {
    // `state.ts` exports its ledgers and maps so the other inbox files can
    // reach them. Outside the directory only these names may be imported.
    const names = (file: string): string[] => {
      const text = SRC_FILES.get(file) as string;
      const lists = [
        ...text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*"[^"]*inbox\/state(?:\.js)?"/g),
      ];
      expect(lists.length, file).toBe(1);
      return (lists[0]?.[1] as string)
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean)
        .sort();
    };
    expect(names("src/server/index.ts")).toEqual(["handOverDocumentInbox"]);
    expect(names(INBOX_TOOLS_FILE)).toEqual(["noticeFaultForTests", "responseCorruptorForTests"]);
    for (const file of OUTSIDE_IMPORTERS.state) {
      expect((SRC_FILES.get(file) as string).match(/inbox\/state\b/g), file).toHaveLength(1);
    }
  });

  it("the tool registration is imported by the MCP server only", () => {
    const importers = [...IMPORTS]
      .filter(([, targets]) => targets.includes(INBOX_TOOLS_FILE))
      .map(([file]) => file);
    expect(importers).toEqual(["src/server/mcp/server.ts"]);
  });

  it("the read stamp on a user's chat row is named by the inbox's two chat files only", () => {
    expect(filesMentioning("stampUserChat")).toEqual([
      `${INBOX_DIR}/chat-settle.ts`,
      `${INBOX_DIR}/chat.ts`,
    ]);
  });
});
