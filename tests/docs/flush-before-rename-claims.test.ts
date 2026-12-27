import ts from "typescript";
import { describe, expect, it } from "vitest";
import { SRC_FILES } from "../helpers/src-tree.js";

/**
 * Every temp-then-rename writer flushes the temp before the rename.
 *
 * A rename is atomic, but it publishes whatever the temp file holds on disk. If
 * the data was never fsynced, a power cut after the rename can leave the real
 * file empty or torn — with the old content already gone. Until 2026-12-27
 * eight writers renamed an unflushed temp (the licence grace date, the kept-
 * edits list, the bridge copy, both token-rotation writes, the uninstall scrub,
 * the app-data migration copy and the pre-overwrite config backup).
 *
 * The rule, by call site rather than by file:
 *  - `RENAME_SITES` lists every `rename(` / `renameSync(` call in `src/`, per
 *    file, in source order. A new call fails until it is classified, and so
 *    does a removed one.
 *  - `"flushed"`: inside the top-level function holding the call, between the
 *    previous rename (or the function's start) and this one, there is at least
 *    one content write and EVERY content write is followed by a flush before
 *    the next write or the rename. Two write-and-rename pairs in one function
 *    (`rotate-token.ts`) are therefore checked separately.
 *  - `{ flushedIn }`: the rename lives in a retry helper; the named function in
 *    the same file is the writer and is held to the same every-write rule.
 *  - `{ move }`: nothing was written; an existing file is renamed aside. Held
 *    to no content write between the previous rename and this one.
 *  - `ONE_SHOT` holds writers that publish with no rename (an exclusive create,
 *    or a write in place) and whose loss matters. Same every-write rule.
 *
 * Comments are stripped by the TypeScript scanner before matching, so a
 * docblock that says `flush: true` proves nothing.
 *
 * Known limits, on purpose rather than by oversight:
 *  - a rename passed by reference (`retry(rename, a, b)`) or published with
 *    `fs.link` is not a call this sees;
 *  - `{ flushedIn }` checks the writer, not that every caller of the retry
 *    helper goes through it;
 *  - a NEW one-shot writer is not found here. The durable-writer census in
 *    `config-writer-set-claims.test.ts` is what notices a new write call.
 *  - no directory is fsynced (as in `atomicWrite`): a lost rename leaves the
 *    whole previous file, and a one-shot file's new name may itself be lost.
 */

type Site = "flushed" | { flushedIn: string } | { move: string };

const RENAME_SITES: Record<string, Site[]> = {
  "src/cli/rotate-token.ts": ["flushed", "flushed"],
  "src/cli/uninstall-scrub.ts": ["flushed"],
  "src/server/annotations/store.ts": [
    { move: "quarantines an unreadable envelope" },
    { move: "archives an older future-version file" },
    { move: "sets a future-version envelope aside" },
  ],
  "src/server/app-data-owner.ts": ["flushed"],
  "src/server/file-io/doc-backup.ts": ["flushed"],
  "src/server/file-io/index.ts": [{ flushedIn: "writeTemp" }],
  "src/server/integrations/apply.ts": ["flushed"],
  "src/server/integrations/backup.ts": [{ flushedIn: "commitReservedBackup" }],
  "src/server/integrations/bridge-copy.ts": ["flushed"],
  "src/server/integrations/client-config-write.ts": ["flushed"],
  "src/server/integrations/opencode-plugin-file.ts": ["flushed"],
  "src/server/integrations/storage.ts": ["flushed"],
  "src/server/license/grace.ts": ["flushed"],
  "src/server/mcp/document-service.ts": [{ move: "the user's rename of an open document" }],
  "src/server/models/chat-answerer.ts": [
    { move: "moves a removed-marker aside; nothing is written" },
    "flushed",
  ],
  "src/server/session/manager.ts": [{ move: "quarantines a corrupt session file" }],
};

/** Writers that publish without a rename: `file` → the functions that write. */
const ONE_SHOT: Record<string, string[]> = {
  // The `-unsaved` snapshot is the only copy of edits a forced reload discards.
  "src/server/file-io/doc-backup.ts": ["writeSnapshotFile"],
  // "The backup is on disk, or this throws."
  "src/server/integrations/backup.ts": ["writeBackup"],
  // The EXDEV fallback writes the config in place.
  "src/server/integrations/storage.ts": ["writeViaOpen"],
  // A torn token file mints a new token and strands every client config.
  "src/server/auth/token-store.ts": ["writeTokenToFile"],
  // The only copy of unreadable annotations once the envelope is replaced.
  "src/server/annotations/partial-envelope.ts": ["preservePartialEnvelope"],
};

/** Every TypeScript module; `.svelte` has its own test below. */
const TS_FILE = /\.(ts|tsx|mts|cts)$/i;
const WRITE = /\b(?:writeFile|writeFileSync|copyFile|writeSync|writeAllThrough)\s*\(/g;
/**
 * A flush: the `flush: true` option (or the `flush` shorthand of a variable the
 * caller decides), a tolerant helper, or a direct fsync.
 */
const FLUSH =
  /\bflush:\s*true\b|\bFLUSHED_0600_WX\b|\bflush\s*[,}]|\bflushHandle\s*\(|\bflushCopiedFile\s*\(|\.sync\s*\(\s*\)|\bfsyncSync\b/;

/**
 * `text` with every comment blanked, positions unchanged.
 *
 * From the parsed tree, not a bare scanner: a scanner cannot tell the `}` that
 * closes a template substitution from a block's, so after the first
 * `${…}` it reads code as template text and keeps the comments in it.
 */
function stripComments(text: string): string {
  const sf = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true);
  const out = text.split("");
  const blank = (ranges: ts.CommentRange[] | undefined) => {
    for (const { pos, end } of ranges ?? []) {
      for (let i = pos; i < end; i++) if (out[i] !== "\n") out[i] = " ";
    }
  };
  const visit = (node: ts.Node) => {
    blank(ts.getLeadingCommentRanges(text, node.getFullStart()));
    blank(ts.getTrailingCommentRanges(text, node.getEnd()));
    for (const child of node.getChildren(sf)) visit(child);
  };
  visit(sf);
  return out.join("");
}

/** A write whose own statement swallows its failure with `.catch(`: nothing relies on it. */
const BEST_EFFORT = /^[^;]*\)\s*\.catch\s*\(/;

/**
 * Does every content write in `region` have a flush before the next write or
 * the end? `skipBestEffort` leaves out a write nothing relies on (a one-shot
 * writer's marker file); it is never set for a write a rename publishes.
 */
function everyWriteFlushed(
  region: string,
  opts: { skipBestEffort?: boolean } = {},
): { writes: number; unflushed: number } {
  const slices = [...region.matchAll(WRITE)]
    .map((m, i, all) => region.slice(m.index, all[i + 1]?.index ?? region.length))
    .filter((slice) => !(opts.skipBestEffort && BEST_EFFORT.test(slice)));
  return { writes: slices.length, unflushed: slices.filter((s) => !FLUSH.test(s)).length };
}

/** The name a call is made by: `rename` for both `rename(…)` and `fs.rename(…)`. */
function calleeName(node: ts.CallExpression): string {
  const callee = node.expression;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return ts.isIdentifier(callee) ? callee.text : "";
}

interface RenameCall {
  /** Where the call starts. */
  at: number;
  /** The outermost function holding it, or null at module level. */
  fn: ts.Node | null;
}

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, stripComments(text), ts.ScriptTarget.Latest, true);
}

function renameCalls(sf: ts.SourceFile): RenameCall[] {
  const out: RenameCall[] = [];
  const visit = (node: ts.Node, fn: ts.Node | null): void => {
    const owner = fn ?? (ts.isFunctionLike(node) ? node : null);
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      if (name === "rename" || name === "renameSync")
        out.push({ at: node.getStart(sf), fn: owner });
    }
    ts.forEachChild(node, (child) => visit(child, owner));
  };
  visit(sf, null);
  return out.sort((a, b) => a.at - b.at);
}

function namedFunction(sf: ts.SourceFile, name: string): ts.Node | null {
  let found: ts.Node | null = null;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    else ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** Judge every rename call of one file against its rows; returns the complaints. */
function judge(file: string, text: string, rows: Site[]): string[] {
  const sf = parse(file, text);
  const src = sf.getFullText();
  const calls = renameCalls(sf);
  const problems: string[] = [];
  if (calls.length !== rows.length) {
    return [`${file}: ${calls.length} rename call(s), ${rows.length} row(s)`];
  }
  calls.forEach((call, i) => {
    const row = rows[i];
    if (typeof row === "object" && "flushedIn" in row) {
      const writer = namedFunction(sf, row.flushedIn);
      if (!writer) return void problems.push(`${file}#${i}: no function ${row.flushedIn}`);
      const got = everyWriteFlushed(writer.getText(sf));
      if (got.writes === 0 || got.unflushed > 0) {
        problems.push(`${file}#${i}: ${row.flushedIn} writes without a flush`);
      }
      return;
    }
    if (!call.fn) return void problems.push(`${file}#${i}: rename at module level`);
    const previous = calls[i - 1];
    const from = previous && previous.fn === call.fn ? previous.at : call.fn.getStart(sf);
    const got = everyWriteFlushed(src.slice(from, call.at));
    if (typeof row === "object") {
      // A move publishes nothing it wrote: a content write here makes it a writer.
      if (got.writes > 0) problems.push(`${file}#${i}: a "move" row with a content write`);
      return;
    }
    if (got.writes === 0) problems.push(`${file}#${i}: no content write before the rename`);
    else if (got.unflushed > 0)
      problems.push(`${file}#${i}: a write is not flushed before the rename`);
  });
  return problems;
}

describe("stripComments", () => {
  it("blanks a comment after a template substitution, and keeps a // inside a template", () => {
    const code = [
      "const a = `${x}-${y}`;",
      "// await fh.sync()",
      "const url = `https://example.com/${a}`; /* flush: true */",
      "const b = { c: `${a}` }; // flushHandle(",
      "",
    ].join("\n");
    const stripped = stripComments(code);
    expect(stripped).toHaveLength(code.length);
    expect(stripped).not.toMatch(/sync|flush/);
    expect(stripped).toContain("`https://example.com/${a}`");
    expect(stripped.split("\n")).toHaveLength(code.split("\n").length);
  });
});

describe("temp-then-rename writers flush before the rename", () => {
  it("every rename call in src/ is classified, and every writer flushes", () => {
    const withRename = [...SRC_FILES.entries()].filter(
      ([file, text]) =>
        TS_FILE.test(file) && text.includes("rename") && renameCalls(parse(file, text)).length > 0,
    );
    expect(
      withRename.map(([file]) => file).sort(),
      "a file gained or lost its rename calls: classify each call in RENAME_SITES",
    ).toEqual(Object.keys(RENAME_SITES).sort());
    const problems = withRename.flatMap(([file, text]) => judge(file, text, RENAME_SITES[file]));
    expect(
      problems,
      "write the temp with `{ flush: true }` inside `tolerateFlushUnsupported` (file-io/flush-unsupported.ts), or `flushHandle` an open handle, before the rename",
    ).toEqual([]);
  });

  it("the one-shot writers flush every write", () => {
    const problems: string[] = [];
    for (const [file, names] of Object.entries(ONE_SHOT)) {
      const text = SRC_FILES.get(file);
      if (text === undefined) {
        problems.push(`${file}: no such file`);
        continue;
      }
      const sf = parse(file, text);
      for (const name of names) {
        const fn = namedFunction(sf, name);
        if (!fn) {
          problems.push(`${file}: no function ${name}`);
          continue;
        }
        const got = everyWriteFlushed(fn.getText(sf), { skipBestEffort: true });
        if (got.writes === 0) problems.push(`${file}: ${name} holds no content write`);
        else if (got.unflushed > 0) problems.push(`${file}: ${name} has an unflushed write`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("a writeFileSync that flushes is given a Buffer", () => {
    // With a string and a UTF-8 encoding Node's writeFileSync takes a fast path
    // that drops `flush` and never fsyncs (measured on Node 22 with strace), so
    // the option would read as durable and do nothing.
    const problems: string[] = [];
    for (const [file, text] of SRC_FILES) {
      if (!TS_FILE.test(file) || !text.includes("writeFileSync")) continue;
      const sf = parse(file, text);
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const [, data, options] = node.arguments;
          if (
            calleeName(node) === "writeFileSync" &&
            options &&
            /\bflush\b/.test(options.getText(sf))
          ) {
            if (!/^Buffer\./.test(data.getText(sf))) problems.push(`${file}: ${node.getText(sf)}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    expect(problems).toEqual([]);
  });

  it("no .svelte file imports node's fs (they are outside the TypeScript walk)", () => {
    const hits = [...SRC_FILES.entries()]
      .filter(
        ([file, text]) =>
          file.endsWith(".svelte") && /from\s*["'](?:node:)?fs(?:\/promises)?["']/.test(text),
      )
      .map(([file]) => file);
    expect(hits).toEqual([]);
  });

  describe("the detector", () => {
    const FILE = "src/x.ts";

    it("accepts a flushed write and refuses an unflushed one", () => {
      const good = `async function w() {
        await tolerateFlushUnsupported(fs.writeFile(tmp, data, { flag: "wx", flush: true }));
        await fs.rename(tmp, dest);
      }`;
      const bad = `async function w() {
        await fs.writeFile(tmp, data, { flag: "wx" });
        await fs.rename(tmp, dest);
      }`;
      expect(judge(FILE, good, ["flushed"])).toEqual([]);
      expect(judge(FILE, bad, ["flushed"])).toEqual([
        `${FILE}#0: a write is not flushed before the rename`,
      ]);
    });

    it("is not satisfied by a flush that only a comment mentions", () => {
      const src = `async function w() {
        // flush: true
        /* await fh.sync() */
        await fs.writeFile(tmp, data);
        await fs.rename(tmp, dest);
      }`;
      expect(judge(FILE, src, ["flushed"])).toHaveLength(1);
    });

    it("checks a second write-and-rename pair in one function by itself", () => {
      const src = `async function w() {
        await fs.writeFile(a, x, { flush: true });
        await fs.rename(a, dest);
        await fs.writeFile(b, y);
        await fs.rename(b, dest);
      }`;
      expect(judge(FILE, src, ["flushed", "flushed"])).toEqual([
        `${FILE}#1: a write is not flushed before the rename`,
      ]);
    });

    it("requires every write arm to flush, not just the first", () => {
      const src = `async function w() {
        if (h) { await writeAllThrough(h, x); await h.sync(); }
        else { await writeFile(tmp, x); }
        await rename(tmp, dest);
      }`;
      expect(judge(FILE, src, ["flushed"])).toHaveLength(1);
    });

    it("finds a rename inside a retry closure and judges the outer function", () => {
      const src = `async function w() {
        await fh.writeFile(x);
        await flushHandle(fh);
        await retry(() => rename(tmp, dest));
      }`;
      expect(judge(FILE, src, ["flushed"])).toEqual([]);
    });

    it("reports a call the table does not list, and a row with no call", () => {
      const src = "async function w() { await fs.rename(a, b); }";
      expect(judge(FILE, src, [])).toEqual([`${FILE}: 1 rename call(s), 0 row(s)`]);
      expect(judge(FILE, "const x = 1;", ["flushed"])).toEqual([
        `${FILE}: 0 rename call(s), 1 row(s)`,
      ]);
    });

    it("holds a { flushedIn } writer to the same rule", () => {
      const src = `async function writeTemp(flush: boolean) {
        await fs.writeFile(tmp, x, { flag: "wx", flush, encoding: "utf-8" });
      }
      async function renameWithRetry() { await fs.rename(tmp, dest); }`;
      expect(judge(FILE, src, [{ flushedIn: "writeTemp" }])).toEqual([]);
      expect(judge(FILE, src.replace("flush, ", ""), [{ flushedIn: "writeTemp" }])).toHaveLength(1);
    });
  });
});
