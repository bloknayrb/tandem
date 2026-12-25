/**
 * ADR-035 Unit 8h: who may write an imported annotation.
 *
 * `.docx` ingest is the fourth annotation write family and the one that does
 * NOT go through `AnnotationLifecycle` — it writes into the Y.Doc directly,
 * inside a single `withInternal` batch. That exemption is deliberate (the unit
 * declines the migration, and `docs/decisions.md` ADR-035 records why), but
 * until now it lived only as a sentence in `addUserReply`'s docblock. A rule
 * about who may write a record is exactly the kind of claim that rots in prose,
 * which is what Units 8e and 8f replaced with censuses.
 *
 * `docx-comments.test.ts` pins what the import path DOES — including that every
 * stored record carries `author: "import"`, asserted off a real import in four
 * places. This file deliberately holds no behavioural spec of its own: an
 * earlier draft rebuilt a fixture to re-reach that same conclusion, and the
 * mutation battery showed it added no detection, since the stamp-removed
 * mutation is killed by the source-anchored spec below. What this file pins is
 * who is allowed to write, which no behavioural spec can see.
 *
 * Three directions, asserted separately because they fail separately:
 *
 * Since #1693 there are THREE writers, not two: `writeReconciledCommentId`
 * joins them for the one annotation write a `.docx` SAVE owes the map — pointing
 * a stored `importSource.commentId` at the `w:id` the export actually wrote. It
 * is inside this module rather than in `docx-comment-export.ts`, which is where
 * the id was allocated, precisely so it lands inside the in-file census instead
 * of in a sibling module, which only the literal sweep below can see.
 *
 * 1. **Every write funnels through the three writers.** Rev 1 of this guard
 *    censused the literal `author: "import"` instead — and three of the four
 *    annotation write sites SPREAD an existing record rather than restating the
 *    tag, so against the pre-8h shape that census saw one of the four (two
 *    overall, counting the reply write) and was wrong before anyone attacked
 *    it. Do not re-derive that count on THIS tree: routing the writes through
 *    the writers added the literal at the migrate and backfill branches, so a
 *    grep here now finds three of four. Funnelling the write rather than the
 *    construction is what makes the set countable at all.
 *
 *    **In-file, the census is over RECEIVERS, not over handles (#1950).** Rev 2
 *    keyed it on the two local handles bound from `doc.getMap(...)`, so a third
 *    handle (`const m = doc.getMap(Y_MAP_ANNOTATIONS); m.set(...)`) or an alias
 *    (`const k = map`) wrote past it green. Keying on the constant instead is no
 *    better: `getMap(variable)` exists elsewhere in `src/`. So every `.set(` in
 *    the file is censused by its receiver against a pinned multiset, the total
 *    `.set(` count must equal that tally (a non-identifier receiver such as
 *    `getMap(x).set(` or `a?.set(` is counted in the total but not the tally),
 *    and the file's `getMap(` calls are pinned whatever their argument.
 *
 *    **Repo-wide, the sweep is over the literal (#1950).** A sibling module that
 *    writes an import-shaped record never mentions the writers, so no census of
 *    them sees it. Every file under `src/` other than this one must hold no
 *    `author: "import"` key outside a comment. **Residual, stated rather than
 *    claimed closed:** a sibling write spelled through a constant
 *    (`author: IMPORT`) or by spreading a stored import record it read back is
 *    not caught — a static scan cannot tell a record's provenance without a
 *    type-aware pass. Pinning the list of files that bind a
 *    `getMap(Y_MAP_ANNOTATION*)` handle was considered and declined: it is most
 *    of the annotation code, churns on unrelated changes, says nothing about
 *    import provenance and still misses `getMap(variable)`.
 * 2. **The writers stay module-private.** An exported one is reachable from a
 *    second module, which is the same hole one level out.
 * 3. **The writers stamp the author rather than trusting it, and the stamp is
 *    the literal's LAST key.** Review supplied the defeat that motivated the
 *    stamp: a call site builds its record with `author: "claude"` and hands it
 *    through the unmodified writer, leaving directions 1 and 2 green. Typing the
 *    parameter to a literal was the first answer and it is weaker — a cast
 *    satisfies a type. Overwriting the field means the wrong author is not
 *    expressible — but only if nothing spreads after it: `{ author: "import",
 *    ...record }` lets the record re-assert its own author (#1950), and so does a
 *    trailing `...override`. The writer bodies are matched whole for that reason.
 *
 * Each matcher is a pure function, and each defeat above has a permanent spec
 * feeding it a mutated copy of the real source (or a synthetic file map), so the
 * detection is pinned rather than measured once in a PR.
 *
 * Citations name symbols and test titles, never line numbers: nothing pins a
 * line number, so one inserted line desyncs it with nothing failing.
 */

import { describe, expect, it } from "vitest";
import { filesMentioning, SRC_FILES, stripComments } from "../helpers/src-tree.js";

const DOCX_COMMENTS = "src/server/file-io/docx-comments.ts";

/** A `.pmd`'s own comments; `pmd-comments-in.test.ts` pins its writers. */
const PMD_COMMENTS = "src/server/documents/pmd-comments-in.ts";

const source = () => {
  const src = SRC_FILES.get(DOCX_COMMENTS);
  if (!src) throw new Error(`${DOCX_COMMENTS} is missing from the src sweep`);
  return src;
};

/**
 * Every `.set(` in `body`, tallied by receiver. `receivers` counts only a bare
 * identifier receiver (not preceded by `.`, `)` or `]`, so `this.map.set(` and
 * `getMap(x).set(` are NOT tallied under `map`); `total` counts every `.set(`
 * whatever precedes it, `?.set(` included. A gap between the two is a write
 * through a receiver the census cannot name, and fails the pin.
 */
function setCensus(body: string): { receivers: Record<string, number>; total: number } {
  const receivers: Record<string, number> = {};
  for (const m of body.matchAll(/(?<![\w$.)\]])([A-Za-z_$][\w$]*)\.set\(/g)) {
    const name = m[1] as string;
    receivers[name] = (receivers[name] ?? 0) + 1;
  }
  return { receivers, total: [...body.matchAll(/\.set\(/g)].length };
}

/** The pinned receiver multiset of `docx-comments.ts`. Two Y.Doc handles, the rest parse/index locals. */
const PINNED_SET_RECEIVERS: Record<string, number> = {
  // Y.Doc writes: writeImportAnnotation, writeReconciledCommentId, writeImportReply.
  map: 2,
  repliesMap: 1,
  // Parse-time and index locals (plain `Map`s, never a Y.Doc handle).
  byCommentId: 2,
  metaMap: 1,
  openRanges: 1,
  paraIdToCommentId: 1,
  ranges: 1,
  replyBuckets: 1,
  threadMap: 1,
};

const PINNED_GETMAP_CALLS = 3;

/**
 * Whether `body` holds the writer `fn` as exactly
 * `function fn(...) { receiver.set(id, { ...record, author: "import" } ...`,
 * with the stamp as the literal's last key. Anchored on the whole literal, so
 * the reversed order and a trailing spread both fail it.
 */
function writerStampsLast(body: string, fn: string, receiver: string): boolean {
  return new RegExp(
    `function ${fn}\\([^)]*\\)[^{]*\\{\\s*${receiver}\\.set\\(id,\\s*\\{\\s*\\.\\.\\.record\\s*,\\s*author:\\s*"import"\\s*\\}`,
  ).test(body);
}

const IMPORT_AUTHOR_LITERAL = /author\s*:\s*["']import["']/;

/** Paths whose comment-stripped text holds an `author: "import"` key, sorted. */
function filesWritingImportAuthor(files: ReadonlyMap<string, string>): string[] {
  return [...files]
    .filter(([, contents]) => IMPORT_AUTHOR_LITERAL.test(stripComments(contents)))
    .map(([rel]) => rel)
    .sort();
}

/** `source` with `from` replaced once, refusing a no-op so a mutation cannot silently miss. */
function mutate(src: string, from: string, to: string): string {
  expect(src.includes(from), `mutation anchor present: ${from}`).toBe(true);
  return src.replace(from, to);
}

describe("ADR-035 Unit 8h: who may write an imported annotation", () => {
  it("censuses every .set( receiver and getMap( call in the import module (#1950)", () => {
    const census = setCensus(stripComments(source()));
    expect(census.receivers).toStrictEqual(PINNED_SET_RECEIVERS);
    const tally = Object.values(census.receivers).reduce((a, b) => a + b, 0);
    expect(census.total, "every .set( has an identifier receiver the census names").toBe(tally);
    expect([...stripComments(source()).matchAll(/\bgetMap\s*\(/g)].length).toBe(
      PINNED_GETMAP_CALLS,
    );
    // A bracketed `["set"](` would evade both regexes; there is none, and there must stay none.
    expect(stripComments(source())).not.toMatch(/\[\s*["'`]set["'`]\s*\]/);
  });

  it("turns the receiver census red on a third handle, an alias or a chained receiver", () => {
    const real = source();
    const pinned = (src: string) => {
      const c = setCensus(stripComments(src));
      const tally = Object.values(c.receivers).reduce((a, b) => a + b, 0);
      const getMaps = [...stripComments(src).matchAll(/\bgetMap\s*\(/g)].length;
      const sorted = (r: Record<string, number>) => JSON.stringify(Object.entries(r).sort());
      return (
        sorted(c.receivers) === sorted(PINNED_SET_RECEIVERS) &&
        c.total === tally &&
        getMaps === PINNED_GETMAP_CALLS
      );
    };
    // Control: the unmutated source passes the same predicate.
    expect(pinned(real)).toBe(true);
    const thirdHandle = `${real}\nconst m = doc.getMap(Y_MAP_ANNOTATIONS);\nm.set("x", {});\n`;
    const alias = `${real}\nconst k = map;\nk.set("x", {});\n`;
    const chained = `${real}\ndoc.getMap(key).set("x", {});\n`;
    const optional = `${real}\nmap?.set("x", {});\n`;
    // Same receiver name, one extra write: the multiset count moves.
    const extraOnKnownName = `${real}\nmap.set("x", {});\n`;
    for (const [label, src] of Object.entries({
      thirdHandle,
      alias,
      chained,
      optional,
      extraOnKnownName,
    })) {
      expect(pinned(src), label).toBe(false);
    }
  });

  it("routes every Y.Doc annotation and reply write through the three writers", () => {
    // Control first: a sweep that silently read nothing satisfies every
    // "no unexpected writes" assertion below it.
    expect(SRC_FILES.size, "control: the sweep found source files").toBeGreaterThan(100);

    const body = stripComments(source());

    // The two parse helpers used to hold their own `const map = new Map(...)`,
    // which made this scan unable to tell a parse-time local from a Y.Doc
    // write. They are `metaMap`/`threadMap` now precisely so this assertion can
    // be an absolute zero rather than a pinned count — a count is satisfied by
    // deleting one legitimate write and adding one illegitimate one.
    const directWrites = [...body.matchAll(/\b(?:map|repliesMap)\.set\(/g)];

    // Exactly three: the bodies of the writers themselves. The third
    // (`writeReconciledCommentId`, #1693) is not an injection — it rewrites
    // `importSource.commentId` on a record that already exists, after the
    // `.docx` save has written a freshly minted `w:id` for it — and it could not
    // route through `writeImportAnnotation`, whose stamp would set
    // `author: "import"` on the PROMOTED (`author: "user"`) records that are its
    // main population and silently un-promote them.
    expect(
      directWrites.length,
      "every import write goes through writeImportAnnotation/writeImportReply/" +
        "writeReconciledCommentId; the only direct .set calls left are the three inside them",
    ).toBe(3);

    // And they really are inside the writers, not somewhere else that happens
    // to total three.
    expect(body).toMatch(/function writeImportAnnotation\([^)]*\)[^{]*\{\s*map\.set\(/);
    expect(body).toMatch(/function writeImportReply\([^)]*\)[^{]*\{\s*repliesMap\.set\(/);
    expect(body).toMatch(/function writeReconciledCommentId\([\s\S]{0,400}?map\.set\(/);
  });

  it("gives the third writer no caller-supplied record to smuggle a field through", () => {
    // Direction 3 for `writeReconciledCommentId`, and it is a STRONGER property
    // than the stamp rather than a weaker one: the two injecting writers accept
    // a whole record and defend one field of it, while this one accepts no
    // record at all — it reads the stored annotation itself and replaces exactly
    // `importSource.commentId` (plus the `rev` bump every durable write owes).
    // So no call site can express a different author, range, body or type,
    // whatever it happens to be holding.
    const body = stripComments(source());
    const signature = body.match(/function writeReconciledCommentId\(([^)]*)\)/);
    expect(signature, "writeReconciledCommentId is present").not.toBeNull();
    // `Annotation` never appears in the parameter list — the record is READ, not
    // passed. A parameter typed `Annotation` is exactly the smuggling route.
    expect(signature?.[1]).not.toMatch(/Annotation/);
    expect(body).toMatch(/function writeReconciledCommentId[\s\S]{0,400}?map\.get\(id\)/);
  });

  it("keeps both writers module-private and unaliased", () => {
    const body = source();

    // Not exported: an exported writer is callable from a second module, which
    // is the same capability spread one level out.
    expect(body).not.toMatch(/export\s+(?:async\s+)?function\s+writeImportAnnotation\b/);
    expect(body).not.toMatch(/export\s+(?:async\s+)?function\s+writeImportReply\b/);
    expect(body).not.toMatch(/export\s+(?:async\s+)?function\s+writeReconciledCommentId\b/);

    // Nor re-exported under another name, which an export-scan alone misses.
    expect(body).not.toMatch(
      /export\s+(?:const|let|var)\s+\w+\s*=\s*writeImport(?:Annotation|Reply)\b/,
    );
    expect(body).not.toMatch(/export\s*\{[^}]*\bwriteImport(?:Annotation|Reply)\b/);

    // Keyed on the SYMBOL rather than the module specifier: a specifier scan is
    // beaten by a dropped extension, since `moduleResolution: "bundler"` makes
    // an extensionless import legal. Equality against a non-empty list, so an
    // empty result cannot pass.
    expect(filesMentioning("writeImportAnnotation")).toStrictEqual([DOCX_COMMENTS]);
    expect(filesMentioning("writeImportReply")).toStrictEqual([DOCX_COMMENTS]);
    expect(filesMentioning("writeReconciledCommentId")).toStrictEqual([DOCX_COMMENTS]);
  });

  it("keeps the stamp in the writer, where a call site cannot opt out of it", () => {
    // The behavioural spec above passes whether the author is stamped by the
    // writer or merely set correctly at all four call sites today. This is the
    // half that distinguishes them: the stamp has to be in the writer, so a
    // fifth call site inherits it without anyone remembering.
    //
    // Anchored on the writer's whole literal (#1950): the earlier
    // `function writeImportAnnotation[\s\S]{0,200}?author: "import"` also
    // matched `{ author: "import", ...record }`, where the record's own author
    // wins.
    const body = stripComments(source());
    expect(writerStampsLast(body, "writeImportAnnotation", "map")).toBe(true);
    expect(writerStampsLast(body, "writeImportReply", "repliesMap")).toBe(true);
  });

  it("turns the stamp check red when anything spreads after the stamp", () => {
    const real = stripComments(source());
    const literal = '{ ...record, author: "import" }';
    const reversed = mutate(real, literal, '{ author: "import", ...record }');
    const trailing = mutate(real, literal, '{ ...record, author: "import", ...extra }');
    expect(writerStampsLast(reversed, "writeImportAnnotation", "map")).toBe(false);
    expect(writerStampsLast(trailing, "writeImportAnnotation", "map")).toBe(false);

    const replyAt = real.indexOf("function writeImportReply");
    expect(replyAt, "writeImportReply is present").toBeGreaterThan(-1);
    const head = real.slice(0, replyAt);
    const tail = real.slice(replyAt);
    const replyReversed = head + mutate(tail, literal, '{ author: "import", ...record }');
    const replyTrailing = head + mutate(tail, literal, '{ ...record, author: "import", ...extra }');
    expect(writerStampsLast(replyReversed, "writeImportReply", "repliesMap")).toBe(false);
    expect(writerStampsLast(replyTrailing, "writeImportReply", "repliesMap")).toBe(false);
  });

  it('holds the only author: "import" literals in src/ in the two import modules (#1950)', () => {
    // Control first, as above: an empty sweep would pass any "only here" pin.
    expect(SRC_FILES.size, "control: the sweep found source files").toBeGreaterThan(100);
    expect(filesWritingImportAuthor(SRC_FILES)).toStrictEqual([PMD_COMMENTS, DOCX_COMMENTS]);
  });

  it("turns the repo-wide literal sweep red on a sibling writer, and only on one", () => {
    const sibling = "src/server/annotations/sibling.ts";
    const files = new Map<string, string>([
      [DOCX_COMMENTS, source()],
      [sibling, 'map.set(id, { ...rec, author: "import" });'],
    ]);
    expect(filesWritingImportAuthor(files)).toStrictEqual([sibling, DOCX_COMMENTS].sort());
    expect(
      filesWritingImportAuthor(new Map([[sibling, "const r = { author: 'import' };"]])),
    ).toStrictEqual([sibling]);

    // Read-side mentions stay green: a comment, a comparison, a type union.
    const reader = new Map<string, string>([
      [DOCX_COMMENTS, source()],
      [
        sibling,
        [
          '// stored as author: "import" until promoted',
          '/* author: "import" */',
          'if (a.author === "import") skip();',
          'type Author = "user" | "claude" | "import";',
        ].join("\n"),
      ],
    ]);
    expect(filesWritingImportAuthor(reader)).toStrictEqual([DOCX_COMMENTS]);
  });
});
