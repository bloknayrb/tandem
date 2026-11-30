/**
 * #1920: the write arbiter (`src/server/annotations/write-arbiter.ts`) lets a
 * concurrent DELETE win over a remote `set` of the same key: a `set` landing on
 * a key the server already deleted is deleted again. That is only right if no
 * browser ever re-creates a key it has SEEN deleted — otherwise a deliberate
 * re-creation would be silently deleted too. Nothing enforces that at runtime,
 * so this scan pins the client contract: every `set` on the `Y_MAP_ANNOTATIONS`
 * map in `src/client` either writes under a key freshly minted by
 * `generateAnnotationId()` in the same function, or first reads the record by
 * that key and returns (or continues) when it is absent.
 *
 * What it recognises: a map bound in the same function as
 * `const <name> = <doc>.getMap(Y_MAP_ANNOTATIONS)` (type arguments allowed) and
 * then `<name>.set(key, …)`, or the inline
 * `<doc>.getMap(Y_MAP_ANNOTATIONS).set(key, …)`. A writer reaching the map
 * another way (a parameter, a helper) is invisible to it; the positive anchor
 * below at least fails if today's writers stop being found.
 *
 * Two further scans (#2553) use a looser, file-wide binding rule:
 *
 * - No `delete` or `clear` on `Y_MAP_ANNOTATIONS` in `src/client`. A browser
 *   delete that loses to a concurrent server `set` leaves nothing in the
 *   transaction the arbiter can detect, so the highlight toggle-off and eraser
 *   ask `POST /api/remove-annotation` instead, and the server deletes.
 * - No `set`, `delete` or `clear` on `Y_MAP_ANNOTATION_REPLIES` in `src/client`.
 *   Replies are not arbitrated because no two legitimate writers of that map can
 *   race: every one is a server-local transaction on the one authoritative doc.
 *   A browser writer would have to join the arbiter AND the ownership undo
 *   (`reply-client-undo.ts`); this scan fails first.
 *
 * Same limit as above: a writer reaching the map through a parameter or an
 * aliased helper is invisible to these scans.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const CLIENT = join(ROOT, "src", "client");

interface Writer {
  file: string;
  line: number;
  key: string;
  ok: boolean;
  why: string;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** `<doc>.getMap(<CONST>)`, with type arguments one level of nesting deep. */
const getMapOf = (constant: string) =>
  String.raw`[\w.?]+\.getMap(?:<(?:[^<>]|<[^<>]*>)*>)?\(\s*${constant}\s*\)`;
const GET_MAP = getMapOf("Y_MAP_ANNOTATIONS");

/** Scan one source text. Exported shape kept local; `file` is only a label. */
function scan(file: string, src: string): Writer[] {
  const out: Writer[] = [];
  const lineOf = (pos: number) => src.slice(0, pos).split("\n").length;
  const windowAt = (pos: number) => {
    // The enclosing named function: the last `function name(` before the call.
    const re = /\bfunction\s+\w+\s*(?:<[^>]*>)?\s*\(/g;
    let start = 0;
    for (let m = re.exec(src); m && m.index < pos; m = re.exec(src)) start = m.index;
    return src.slice(start, pos);
  };

  const check = (pos: number, key: string, receiver: string | null): void => {
    const win = windowAt(pos);
    const k = esc(key);
    if (new RegExp(String.raw`\b${k}\s*=\s*generateAnnotationId\(\)`).test(win)) {
      out.push({ file, line: lineOf(pos), key, ok: true, why: "fresh id" });
      return;
    }
    const source = receiver ? `(?:${GET_MAP}|${esc(receiver)})` : GET_MAP;
    const read = new RegExp(String.raw`\b(\w+)\s*=\s*${source}\.get\(\s*${k}\s*\)`, "g");
    for (let m = read.exec(win); m; m = read.exec(win)) {
      const v = esc(m[1]);
      const guard = new RegExp(
        String.raw`if\s*\(\s*!${v}\b[^)]*\)\s*(?:\{[^}]*?\b(?:return|continue)\b|(?:return|continue)\b)`,
      );
      if (guard.test(win.slice(m.index))) {
        out.push({ file, line: lineOf(pos), key, ok: true, why: "presence check" });
        return;
      }
    }
    if (receiver) {
      const has = new RegExp(
        String.raw`if\s*\(\s*!${esc(receiver)}\.has\(\s*${k}\s*\)\s*\)\s*(?:\{[^}]*?\b)?(?:return|continue)\b`,
      );
      if (has.test(win)) {
        out.push({ file, line: lineOf(pos), key, ok: true, why: "presence check" });
        return;
      }
    }
    out.push({
      file,
      line: lineOf(pos),
      key,
      ok: false,
      why: "neither a fresh id nor a presence check",
    });
  };

  // Inline: `<doc>.getMap(Y_MAP_ANNOTATIONS).set(key, …)`.
  const inline = new RegExp(String.raw`${GET_MAP}\.set\(\s*([^,()]+?)\s*,`, "g");
  for (let m = inline.exec(src); m; m = inline.exec(src)) check(m.index, m[1], null);

  // Bound: `const name = <doc>.getMap(Y_MAP_ANNOTATIONS)` … `name.set(key, …)`.
  const names = new Set<string>();
  const bind = new RegExp(String.raw`\b(?:const|let)\s+(\w+)\s*=\s*${GET_MAP}`, "g");
  for (let m = bind.exec(src); m; m = bind.exec(src)) names.add(m[1]);
  for (const name of names) {
    const set = new RegExp(String.raw`\b${esc(name)}\.set\(\s*([^,()]+?)\s*,`, "g");
    for (let m = set.exec(src); m; m = set.exec(src)) {
      const win = windowAt(m.index);
      // Only where `name` is the annotations map in this function; the same
      // name bound to another map elsewhere in the file is not a writer.
      const local = new RegExp(String.raw`\b(?:const|let)\s+${esc(name)}\s*=\s*([^;\n]+)`, "g");
      let binding: string | undefined;
      for (let b = local.exec(win); b; b = local.exec(win)) binding = b[1];
      if (binding === undefined || !/Y_MAP_ANNOTATIONS\b/.test(binding)) continue;
      check(m.index, m[1], name);
    }
  }
  return out;
}

interface Call {
  file: string;
  line: number;
  method: string;
}

/**
 * Every call of one of `methods` on the `constant` map: inline
 * (`getMap(C).delete(`, or through a cast, `(getMap(C) as Y.Map<X>).set(`), or
 * through a name whose latest binding before the call is to `getMap(C)`.
 */
function mapCalls(file: string, src: string, constant: string, methods: string[]): Call[] {
  const out: Call[] = [];
  const lineOf = (pos: number) => src.slice(0, pos).split("\n").length;
  const m = methods.join("|");
  const inline = new RegExp(
    String.raw`${getMapOf(constant)}(?:\s+as\s+[^;()]*?)?\)?\s*\.(${m})\(`,
    "g",
  );
  for (let x = inline.exec(src); x; x = inline.exec(src)) {
    out.push({ file, line: lineOf(x.index), method: x[1] });
  }
  const bind = new RegExp(String.raw`\b(?:const|let)\s+(\w+)\s*=\s*${getMapOf(constant)}`, "g");
  const names = new Set<string>();
  for (let x = bind.exec(src); x; x = bind.exec(src)) names.add(x[1]);
  for (const name of names) {
    const call = new RegExp(String.raw`\b${esc(name)}\.(${m})\(`, "g");
    for (let x = call.exec(src); x; x = call.exec(src)) {
      const before = src.slice(0, x.index);
      const local = new RegExp(String.raw`\b(?:const|let)\s+${esc(name)}\s*=\s*([^;\n]+)`, "g");
      let binding: string | undefined;
      for (let b = local.exec(before); b; b = local.exec(before)) binding = b[1];
      if (binding !== undefined && new RegExp(String.raw`\b${constant}\b`).test(binding)) {
        out.push({ file, line: lineOf(x.index), method: x[1] });
      }
    }
  }
  return out;
}

function clientFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...clientFiles(p));
    else if (/\.(ts|svelte)$/.test(e.name) && !/\.test\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

const sources = clientFiles(CLIENT).map((p) => ({
  file: relative(ROOT, p).replace(/\\/g, "/"),
  src: readFileSync(p, "utf8"),
}));
const writers = sources.flatMap(({ file, src }) => scan(file, src));

describe("browser writers of the annotations map (#1920 delete-wins contract)", () => {
  it("finds today's writers (the scan is not vacuous)", () => {
    const count = (file: string) => writers.filter((w) => w.file === file).length;
    expect(count("src/client/editor/toolbar/highlight-toggle.ts")).toBeGreaterThanOrEqual(2);
    expect(count("src/client/panels/annotation-actions.ts")).toBeGreaterThanOrEqual(4);
    expect(count("src/client/panels/useAnnotationReview.svelte.ts")).toBeGreaterThanOrEqual(4);
    expect(count("src/client/editor/toolbar/Toolbar.svelte")).toBeGreaterThanOrEqual(1);
  });

  it("every one writes a fresh id or returns when the record is absent", () => {
    expect(writers.filter((w) => !w.ok)).toEqual([]);
  });

  it("the scan flags a writer that does neither, and accepts both legal shapes", () => {
    const bad = scan(
      "bad.ts",
      `function reCreate(ydoc, id, ann) {
        const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
        withBrowser(ydoc, () => map.set(id, ann));
      }
      function inlineBad(ydoc, id, ann) {
        withBrowser(ydoc, () => ydoc.getMap(Y_MAP_ANNOTATIONS).set(id, ann));
      }
      function readNoGuard(ydoc, id) {
        const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
        const raw = map.get(id);
        map.set(id, { ...raw, status: "accepted" });
      }`,
    );
    expect(bad.map((w) => w.ok)).toEqual([false, false, false]);

    const good = scan(
      "good.ts",
      `function create(ydoc, ann) {
        const id = generateAnnotationId();
        withBrowser(ydoc, () => ydoc.getMap(Y_MAP_ANNOTATIONS).set(id, ann));
      }
      function edit(ydoc, id) {
        const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
        const raw = map.get(id);
        if (!raw || raw.status !== "pending") {
          cleanup();
          return false;
        }
        withBrowser(ydoc, () => map.set(id, { ...raw, status: "accepted" }));
      }
      function other(ctrl) {
        const map = ctrl.getMap(Y_MAP_USER_AWARENESS);
        map.set(KEY, 1);
      }`,
    );
    expect(good.map((w) => w.ok)).toEqual([true, true]);
  });
});

describe("the browser never deletes from the annotations map (#2553)", () => {
  it("finds no delete or clear on Y_MAP_ANNOTATIONS in src/client", () => {
    const calls = sources.flatMap(({ file, src }) =>
      mapCalls(file, src, "Y_MAP_ANNOTATIONS", ["delete", "clear"]),
    );
    expect(calls).toEqual([]);
  });

  it("the scan flags a bound, an inline and a cast delete or clear", () => {
    const found = mapCalls(
      "bad.ts",
      `function a(ydoc, id) {
        const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
        withBrowser(ydoc, () => map.delete(id));
      }
      function b(ydoc) {
        ydoc.getMap(Y_MAP_ANNOTATIONS).clear();
        (ydoc.getMap(Y_MAP_ANNOTATIONS) as unknown as Y.Map<Annotation>).delete("x");
      }
      function c(ydoc) {
        const map = ydoc.getMap(Y_MAP_OTHER);
        map.delete("x");
      }`,
      "Y_MAP_ANNOTATIONS",
      ["delete", "clear"],
    );
    expect(found.map((c) => c.method).sort()).toEqual(["clear", "delete", "delete"]);
  });
});

describe("the browser never writes the replies map (#2553: replies are not arbitrated)", () => {
  it("finds no set, delete or clear on Y_MAP_ANNOTATION_REPLIES in src/client", () => {
    const calls = sources.flatMap(({ file, src }) =>
      mapCalls(file, src, "Y_MAP_ANNOTATION_REPLIES", ["set", "delete", "clear"]),
    );
    expect(calls).toEqual([]);
  });

  it("finds today's readers (the scan is not vacuous)", () => {
    const readers = sources.filter(({ src }) =>
      new RegExp(getMapOf("Y_MAP_ANNOTATION_REPLIES")).test(src),
    );
    expect(readers.length).toBeGreaterThanOrEqual(4);
    expect(readers.map((r) => r.file)).toContain("src/client/panels/SidePanel.svelte");
  });

  it("the scan flags a bound set, a generic getMap, and a cast", () => {
    const found = mapCalls(
      "bad.svelte",
      `const ymap = ydoc.getMap<Record<string, AnnotationReply>>(Y_MAP_ANNOTATION_REPLIES);
      ymap.set("r1", reply);
      const r = ydoc.getMap(Y_MAP_ANNOTATION_REPLIES) as unknown as Y.Map<AnnotationReply>;
      r.delete("r1");
      (ydoc.getMap(Y_MAP_ANNOTATION_REPLIES) as unknown as Y.Map<AnnotationReply>).set("r2", reply);`,
      "Y_MAP_ANNOTATION_REPLIES",
      ["set", "delete", "clear"],
    );
    expect(found.map((c) => c.method)).toEqual(["set", "set", "delete"]);
  });
});
