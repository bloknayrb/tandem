/**
 * A comment whose `at=` went stale: lines were added or taken out above its
 * block outside Tandem, so `at` names another block (or none) that lacks its
 * quote. The read (`listComments`) and the save (`remapComments`) take the same
 * one rule (`stale-at.ts`), so what the margin shows is what the file comes to say.
 */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { listComments } from "../../src/server/file-io/pmd/comment-list.js";
import { remapComments } from "../../src/server/file-io/pmd/comments.js";
import { parseContainer } from "../../src/server/file-io/pmd/container.js";
import { loadPmd } from "../../src/server/file-io/pmd/file.js";

const pmd = (body: string, comments: string[]) =>
  `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n%PMD:comments\n${comments.join("\n")}\n%PMD:end\n`;

function listed(file: string) {
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(file).tree);
  const parsed = parseContainer(file);
  if (!parsed.ok) throw new Error("not a .pmd");
  return listComments(parsed.container, yDocToMdast(doc)).comments;
}

/** Every line of `body` kept where it is. */
const same = (body: string) =>
  new Map(body.split("\n").map((_, k) => [k + 1, k + 1] as [number, number]));

// "Newer." starts on line 3; the comment was written when "Two three." did.
const STALE = "New.\n\nNewer.\n\nOne.\n\nTwo three.";
const OPEN = '::: comment {#a at=3 quote="three" by=Sam}';

describe("the save follows a stale at to its quote's one holder", () => {
  it("rewrites at to the holder and keeps the quote, so the file heals", () => {
    const r = remapComments([OPEN], same(STALE), STALE, STALE);
    expect(r.lines).toEqual(['::: comment {#a at=7 quote="three" by=Sam}']);
    expect(r.counts.invariantRepairs).toBe(0);
  });

  it("still does when the block at named is edited in the same save (was: anchor dropped)", () => {
    const now = "New.\n\nNewest.\n\nOne.\n\nTwo three.";
    const lineMap = new Map([
      [1, 1],
      [2, 2],
      [4, 4],
      [5, 5],
      [6, 6],
      [7, 7],
    ]);
    const r = remapComments([OPEN], lineMap, now, STALE);
    expect(r.lines).toEqual(['::: comment {#a at=7 quote="three" by=Sam}']);
  });

  it("and from a line past the end, or one no block starts on", () => {
    const body = "One\nmore.\n\nTwo three.";
    for (const at of [99, 2]) {
      const line = `::: comment {#a at=${at} quote="three" by=Sam}`;
      expect(remapComments([line], same(body), body, body).lines).toEqual([
        '::: comment {#a at=4 quote="three" by=Sam}',
      ]);
    }
  });

  it("a highlight follows the holder too", () => {
    const r = remapComments([':: comment {at=3 quote="three" by=Sam}'], same(STALE), STALE, STALE);
    expect(r.lines).toEqual([':: comment {at=7 quote="three" by=Sam}']);
  });

  it("leaves a quote too short, or held twice, as it was", () => {
    const body = "Ab cd.\n\nXy zz.\n\nThree x.\n\nThree y.";
    for (const line of [
      '::: comment {#a at=1 quote="zz" by=Sam}',
      '::: comment {#a at=1 quote="Three" by=Sam}',
    ]) {
      expect(remapComments([line], same(body), body, body).lines).toEqual([line]);
    }
  });

  it("never snaps a row line of a raw table onto the directive around it", () => {
    const body = "One.\n\n::: table\n:: column {name=a}\n| a |\n|---|\n| cell words |\n:::";
    const line = '::: comment {#a at=7 quote="cell words" by=Sam}';
    const r = remapComments([line], same(body), body, body);
    expect(r.lines[0]).not.toContain("at=3");
    expect(listed(pmd(body, [line, "Why?", ":::"]))[0].place).toBeUndefined();
  });

  it("takes only the at the read takes: one to nine digits", () => {
    const body = "One.\n\nTwo three.";
    for (const at of ['"1.0"', "0x1", "1234567890"]) {
      const line = `:: comment {at=${at} quote="three" by=Sam}`;
      const r = remapComments([line], same(body), body, body);
      expect(r.lines).toEqual([line]);
      expect(r.counts.invariantRepairs).toBe(0);
    }
  });

  it("never snaps a row line of a raw table onto the directive around it", () => {
    const body = "One.\n\n::: table\n:: column {name=a}\n| a |\n|---|\n| cell words |\n:::";
    const line = '::: comment {#a at=7 quote="cell words" by=Sam}';
    const r = remapComments([line], same(body), body, body);
    expect(r.lines[0]).not.toContain("at=3");
    expect(listed(pmd(body, [line, "Why?", ":::"]))[0].place).toBeUndefined();
  });

  it("takes only the at the read takes: one to nine digits", () => {
    const body = "One.\n\nTwo three.";
    for (const at of ['"1.0"', "0x1", "1234567890"]) {
      const line = `:: comment {at=${at} quote="three" by=Sam}`;
      const r = remapComments([line], same(body), body, body);
      expect(r.lines).toEqual([line]);
      expect(r.counts.invariantRepairs).toBe(0);
    }
  });

  it("never second-guesses a raw table directive at the line", () => {
    const body = "::: table\n:: column {name=a}\n| a |\n|---|\n| x |\n:::\n\nOther words.";
    const line = '::: comment {#a at=1 quote="Other words" by=Sam}';
    expect(remapComments([line], same(body), body, body).lines).toEqual([line]);
  });
});

describe("the read and the save agree", () => {
  it("the read guesses the holder; after the save it reads it as the file's own place", () => {
    const before = listed(pmd(STALE, [OPEN, "Why?", ":::"]));
    expect(before[0]).toMatchObject({ guessed: "holder", place: { path: [3] } });
    const healed = remapComments([OPEN], same(STALE), STALE, STALE).lines;
    const after = listed(pmd(STALE, [...healed, "Why?", ":::"]));
    expect(after[0].guessed).toBeUndefined();
    expect(after[0].place).toEqual(before[0].place);
  });

  it("marks a block that lacks a quote held nowhere a guess, however short", () => {
    const [c] = listed(pmd("Ab cd.", ['::: comment {#a at=1 quote="zz" by=Sam}', "Why?", ":::"]));
    expect(c).toMatchObject({ guessed: "lacking", place: { path: [0] } });
  });
});
