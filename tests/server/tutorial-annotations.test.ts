/**
 * Anchor-drift regression test for tutorial annotations.
 *
 * Guards against the silent-failure mode documented in
 * `feedback_tutorial_anchors_drift_silently`: when `sample/welcome.md` copy
 * changes, `injectTutorialAnnotations` falls back to a stderr log and skips
 * the annotation without any test failure. This test asserts:
 *
 *   1. Count: every TUTORIAL_ANNOTATION definition produces an entry.
 *   2. Range correctness: each injected range slices to the configured targetText.
 *   3. Uniqueness: each targetText appears exactly once in the snapshot, so
 *      `indexOf` cannot drift to a second occurrence on a future copy edit.
 *
 * The test pins to a committed fixture (`tests/fixtures/welcome-snapshot.md`)
 * rather than the live `sample/welcome.md` so concurrent worktree edits cannot
 * influence the result.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { docHash } from "../../src/server/annotations/doc-hash.js";
import {
  getTombstones,
  recordTombstone,
  resetForTesting,
} from "../../src/server/annotations/sync.js";
import { extractText } from "../../src/server/mcp/document-model.js";
import {
  injectTutorialAnnotations,
  resetTutorialAnnotations,
  TUTORIAL_ANNOTATIONS,
} from "../../src/server/mcp/tutorial-annotations.js";
import { type SanitizationEvent, sanitizeAnnotation } from "../../src/shared/sanitize.js";
import type { Annotation } from "../../src/shared/types.js";
import { isPendingReviewTarget, isReviewTarget } from "../../src/shared/types.js";
import { getAnnotationsMap, makeMarkdownDoc } from "../helpers/ydoc-factory.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(__dirname, "..", "fixtures", "welcome-snapshot.md");

/** A never-written path: the injector only hashes it to key the tombstone ledger. */
function freshWelcomePath(): string {
  return path.join(os.tmpdir(), `tandem-tutorial-${randomUUID()}`, "sample", "welcome.md");
}

afterEach(() => {
  resetForTesting();
});

// Derived from the production definitions so a `targetText` VALUE edit (not
// just an add/remove) is caught — a hand-mirrored list would silently validate
// stale strings.
const EXPECTED_TARGETS = TUTORIAL_ANNOTATIONS.map((d) => d.targetText);

describe("tutorial-annotations tombstone guard (#1696)", () => {
  it("does not re-create a seed whose id is tombstoned for this path", () => {
    const p = freshWelcomePath();
    recordTombstone(docHash(p), "tutorial-comment-1", 1);
    const doc = makeMarkdownDoc(readFileSync(FIXTURE_PATH, "utf8"));
    try {
      injectTutorialAnnotations(doc, p);
      const map = getAnnotationsMap(doc);
      expect(map.has("tutorial-comment-1")).toBe(false);
      const others = TUTORIAL_ANNOTATIONS.map((d) => d.id).filter(
        (id) => id !== "tutorial-comment-1",
      );
      // Guard the guard: the three untombstoned seeds still inject, so the
      // absence above is the tombstone's doing and not a failed injection.
      expect(others).toHaveLength(3);
      for (const id of others) expect(map.has(id), id).toBe(true);
    } finally {
      doc.destroy();
    }
  });
});

describe("a stored seed that is not on its own text", () => {
  const at = (doc: Parameters<typeof getAnnotationsMap>[0], id: string) => {
    const { range } = getAnnotationsMap(doc).get(id) as Annotation;
    return extractText(doc).slice(range.from, range.to);
  };
  /** The welcome text with a seed placed as an older text had it. */
  function withStray(id: string, extra: Partial<Annotation> = {}) {
    const p = freshWelcomePath();
    const doc = makeMarkdownDoc(readFileSync(FIXTURE_PATH, "utf8"));
    injectTutorialAnnotations(doc, p);
    const map = getAnnotationsMap(doc);
    const { relRange: _dead, ...seed } = map.get(id) as Annotation;
    const range = { from: seed.range.from + 12, to: seed.range.to + 12 };
    map.set(id, { ...seed, range, content: "Mine now", ...extra } as Annotation);
    return { doc, p };
  }

  it.each(TUTORIAL_ANNOTATIONS.map((d) => [d.id, d.targetText]))("%s is put back", (id, text) => {
    const { doc, p } = withStray(id);
    expect(at(doc, id)).not.toBe(text);
    injectTutorialAnnotations(doc, p);
    expect(at(doc, id)).toBe(text);
    expect(getAnnotationsMap(doc).get(id)).toMatchObject({ content: "Mine now" });
    doc.destroy();
  });

  it.each<[string, Partial<Annotation>]>([
    ["an answered one", { status: "dismissed" }],
    ["another's record under its id", { author: "import" }],
  ])("not %s", (_name, extra) => {
    const { doc, p } = withStray("tutorial-suggest-1", extra);
    const before = getAnnotationsMap(doc).get("tutorial-suggest-1");
    injectTutorialAnnotations(doc, p);
    expect(getAnnotationsMap(doc).get("tutorial-suggest-1")).toBe(before);
    doc.destroy();
  });
});

it("a seed whose text was deleted does not jump to another copy of it", () => {
  const p = freshWelcomePath();
  const doc = makeMarkdownDoc(readFileSync(FIXTURE_PATH, "utf8"));
  injectTutorialAnnotations(doc, p);
  const map = getAnnotationsMap(doc);
  const { relRange: _gone, ...seed } = map.get("tutorial-suggest-1") as Annotation;
  expect(extractText(doc)).toContain(seed.textSnapshot);
  const detached = { ...seed, range: { from: seed.range.from, to: seed.range.from } };
  map.set(seed.id, detached);
  injectTutorialAnnotations(doc, p);
  expect(map.get(seed.id)).toBe(detached);
  doc.destroy();
});

describe("resetTutorialAnnotations: Settings > Replay tutorial (#2605)", () => {
  it("brings back a tombstoned seed at a rev above its tombstone", () => {
    const p = freshWelcomePath();
    recordTombstone(docHash(p), "tutorial-comment-1", 1);
    const doc = makeMarkdownDoc(readFileSync(FIXTURE_PATH, "utf8"));
    try {
      injectTutorialAnnotations(doc, p);
      const map = getAnnotationsMap(doc);
      expect(map.has("tutorial-comment-1"), "control: a plain inject keeps the delete").toBe(false);

      // The user's own seeds are still in the map, so only Claude's are reset.
      expect(resetTutorialAnnotations(doc, p).sort()).toEqual(
        TUTORIAL_ANNOTATIONS.filter((d) => d.author !== "user")
          .map((d) => d.id)
          .sort(),
      );
      const seed = map.get("tutorial-comment-1") as Annotation | undefined;
      expect(seed?.status).toBe("pending");
      // A seed at or below its tombstone's rev loses every later merge.
      const [stone] = getTombstones(docHash(p));
      expect(seed!.rev).toBeGreaterThan(stone!.rev);
    } finally {
      doc.destroy();
    }
  });

  it("turns an accepted seed back to pending, above its stored rev, with no resolution stamps", () => {
    const p = freshWelcomePath();
    const doc = makeMarkdownDoc(readFileSync(FIXTURE_PATH, "utf8"));
    try {
      injectTutorialAnnotations(doc, p);
      const map = getAnnotationsMap(doc);
      const before = map.get("tutorial-suggest-1") as Annotation;
      map.set("tutorial-suggest-1", {
        ...before,
        status: "accepted",
        rev: 7,
        resolvedBy: "user",
      } as Annotation);
      map.set("tutorial-comment-1", {
        ...(map.get("tutorial-comment-1") as Annotation),
        status: "dismissed",
        rev: 3,
      } as Annotation);

      resetTutorialAnnotations(doc, p);
      const suggest = map.get("tutorial-suggest-1") as Annotation & { resolvedBy?: string };
      expect(suggest.status).toBe("pending");
      expect(suggest.rev).toBe(8);
      expect(suggest.resolvedBy).toBeUndefined();
      expect(suggest.suggestedText).toBe("streamline onboarding");
      const comment = map.get("tutorial-comment-1") as Annotation;
      expect(comment.status).toBe("pending");
      expect(comment.rev).toBe(4);
    } finally {
      doc.destroy();
    }
  });

  it("leaves a record that is not the seed alone, and keeps non-seed records", () => {
    const p = freshWelcomePath();
    const doc = makeMarkdownDoc(readFileSync(FIXTURE_PATH, "utf8"));
    try {
      injectTutorialAnnotations(doc, p);
      const map = getAnnotationsMap(doc);
      // A browser can write any key: a user's own note stored under a seed id.
      const impostor = {
        ...(map.get("tutorial-comment-1") as Annotation),
        author: "user",
        type: "note",
        audience: "private",
        content: "mine",
        rev: 2,
      } as Annotation;
      map.set("tutorial-comment-1", impostor);
      const own = { ...impostor, id: "user-own-1", content: "also mine" } as Annotation;
      map.set("user-own-1", own);

      const reset = resetTutorialAnnotations(doc, p);
      expect(reset).not.toContain("tutorial-comment-1");
      expect(reset).toEqual(["tutorial-suggest-1"]); // the impostor and the user's seeds stay
      expect(map.get("tutorial-comment-1")).toEqual(impostor);
      expect(map.get("user-own-1")).toEqual(own);
    } finally {
      doc.destroy();
    }
  });
});

describe("tutorial-annotations seed authorship (#1725)", () => {
  /** Inject the seeds into a fresh snapshot doc and read them back by id. */
  function injectSeeds(): { seeds: Map<string, Annotation>; destroy: () => void } {
    const doc = makeMarkdownDoc(readFileSync(FIXTURE_PATH, "utf8"));
    injectTutorialAnnotations(doc, freshWelcomePath());
    const seeds = new Map<string, Annotation>();
    for (const [id, value] of getAnnotationsMap(doc).entries()) {
      seeds.set(id, value as Annotation);
    }
    return { seeds, destroy: () => doc.destroy() };
  }

  it("the highlight seed is the user's own: private, and no review target", () => {
    const { seeds, destroy } = injectSeeds();
    try {
      const highlight = seeds.get("tutorial-highlight-1");
      expect(highlight?.type).toBe("highlight");
      expect(highlight?.author).toBe("user");
      expect(highlight?.audience).toBe("private");
      expect(isReviewTarget(highlight!)).toBe(false);
    } finally {
      destroy();
    }
  });

  it("the two comment seeds are Claude's outbound review targets; the note is the user's", () => {
    const { seeds, destroy } = injectSeeds();
    try {
      for (const id of ["tutorial-comment-1", "tutorial-suggest-1"]) {
        const seed = seeds.get(id);
        expect(seed?.author, id).toBe("claude");
        expect(seed?.audience, id).toBe("outbound");
        expect(isReviewTarget(seed!), id).toBe(true);
      }
      const note = seeds.get("tutorial-note-1");
      expect(note?.author).toBe("user");
      expect(note?.audience).toBe("private");
      // What the welcome document offers to accept or dismiss, which is
      // what Accept All and the tutorial's step 0 count.
      expect([...seeds.values()].filter(isPendingReviewTarget)).toHaveLength(2);
    } finally {
      destroy();
    }
  });

  it("every stored seed already reads as sanitize would derive it (no demotion on read)", () => {
    const { seeds, destroy } = injectSeeds();
    try {
      expect(seeds.size).toBe(TUTORIAL_ANNOTATIONS.length);
      for (const [id, seed] of seeds) {
        const events: SanitizationEvent[] = [];
        const read = sanitizeAnnotation(seed, (e) => events.push(e));
        expect(read.author, id).toBe(seed.author);
        expect(read.audience, id).toBe(seed.audience);
        expect(events, id).toEqual([]);
      }
    } finally {
      destroy();
    }
  });
});

describe("tutorial-annotations anchor drift", () => {
  it("injects every defined annotation against the welcome.md snapshot", () => {
    const markdown = readFileSync(FIXTURE_PATH, "utf8");
    const doc = makeMarkdownDoc(markdown);
    try {
      injectTutorialAnnotations(doc, freshWelcomePath());

      const injected = Array.from(getAnnotationsMap(doc).values()) as Annotation[];

      // Assertion 1: every defined annotation injects (count pinned to the
      // production list directly).
      expect(injected.length).toBe(TUTORIAL_ANNOTATIONS.length);

      const fullText = extractText(doc);

      for (const target of EXPECTED_TARGETS) {
        // Assertion 3: uniqueness guard. `indexOf` returns the FIRST match;
        // if a future copy edit introduces a second occurrence the anchor
        // can silently land on the wrong instance.
        expect(
          fullText.indexOf(target),
          `targetText "${target}" should appear at least once in fixture`,
        ).toBeGreaterThanOrEqual(0);
        expect(
          fullText.indexOf(target),
          `targetText "${target}" must be unique in fixture (drift hazard)`,
        ).toBe(fullText.lastIndexOf(target));

        // Assertion 2: range correctness — find the matching injected
        // annotation and verify its range slices back to the targetText.
        const ann = injected.find((a) => a.textSnapshot === target);
        expect(ann, `no injected annotation for "${target}"`).toBeDefined();
        if (!ann) continue;
        const slice = fullText.slice(ann.range.from, ann.range.to);
        expect(slice).toBe(target);
      }
    } finally {
      doc.destroy();
    }
  });

  it("live sample/welcome.md stays anchor-equivalent to the snapshot fixture", () => {
    // The snapshot fixture is what the assertions above pin to (for worktree
    // isolation). This guard closes the gap that lets the LIVE welcome.md drift
    // away from the snapshot — and thus break real injection — without any test
    // failure. We compare the FLAT-TEXT projection (extractText: heading prefixes
    // + `\n` joins), the coordinate system `injectTutorialAnnotations` actually
    // resolves against — NOT raw markdown bytes (the parser collapses trailing
    // newline / CRLF / list-marker cosmetics, so a byte diff would be both too
    // strict and, for offset-shifting changes, beside the point).
    const LIVE_PATH = path.join(__dirname, "..", "..", "sample", "welcome.md");
    const liveDoc = makeMarkdownDoc(readFileSync(LIVE_PATH, "utf8"));
    const snapDoc = makeMarkdownDoc(readFileSync(FIXTURE_PATH, "utf8"));
    try {
      const liveFlat = extractText(liveDoc);
      // Freshness nudge: the snapshot the assertions above pin to should still
      // match the live file in flat-text space.
      expect(
        liveFlat,
        "welcome-snapshot.md is stale — regenerate it from sample/welcome.md " +
          "(tutorial anchors validate against the snapshot; live drift breaks injection silently).",
      ).toBe(extractText(snapDoc));

      // Load-bearing guard: run the REAL injection against the LIVE doc and
      // assert every annotation actually anchors. Comparing the flat-text
      // projection alone can miss block-structure divergence (heading-prefix
      // clamps, block splits) that still breaks anchoredRange — injecting and
      // slicing the produced ranges catches it, because the offsets come from
      // production's indexOf, not from the test.
      injectTutorialAnnotations(liveDoc, freshWelcomePath());
      const injected = Array.from(getAnnotationsMap(liveDoc).values()) as Annotation[];
      expect(injected.length).toBe(TUTORIAL_ANNOTATIONS.length);
      for (const target of EXPECTED_TARGETS) {
        expect(
          liveFlat.indexOf(target),
          `target "${target}" must be unique in live welcome.md (drift hazard)`,
        ).toBe(liveFlat.lastIndexOf(target));
        const ann = injected.find((a) => a.textSnapshot === target);
        expect(ann, `no injected annotation for "${target}" in live welcome.md`).toBeDefined();
        if (ann) expect(liveFlat.slice(ann.range.from, ann.range.to)).toBe(target);
      }
    } finally {
      liveDoc.destroy();
      snapDoc.destroy();
    }
  });
});
