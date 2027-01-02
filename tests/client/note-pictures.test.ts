// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  knownPicture,
  NotePictures,
  RETRY_MS,
  recheckPictures,
} from "../../src/client/editor/pictures/note-pictures";
import type { FoundPicture, PictureAnswer, PictureTarget } from "../../src/shared/note-pictures";

/** What is asked of the server about a document's pictures, and when. */

const path = (text: string): PictureTarget => ({ form: "path", text });
const found = (at: string, v = "1"): PictureAnswer => ({ at, v, type: "image/png", w: 2, h: 1 });

let disk: Record<string, PictureAnswer>;
let asked: string[][];
let fresh: boolean[];
let isDown = false;
let doc = 0;
const all: NotePictures[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  disk = {};
  asked = [];
  fresh = [];
  isDown = false;
  doc++;
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as { targets: PictureTarget[]; fresh: boolean };
    const { targets } = body;
    asked.push(targets.map((t) => t.text));
    fresh.push(body.fresh);
    if (isDown) throw new TypeError("no server");
    const data = targets.map((t) => disk[t.text] ?? { reason: "missing" });
    return { json: async () => ({ data }) };
  });
});
afterEach(() => {
  for (const p of all.splice(0)) p.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const id = () => `doc-${doc}`;
function open() {
  const onChange = vi.fn();
  const pictures = new NotePictures(id(), onChange);
  all.push(pictures);
  return { pictures, onChange, known: (text: string) => knownPicture(id(), path(text)) };
}

it("asks for all at once when a document opens, and later for new ones after a pause", async () => {
  disk = { a: found("/a"), b: found("/b") };
  const { pictures, onChange, known } = open();
  pictures.want([path("a"), path("x"), path("a")]);
  await vi.advanceTimersByTimeAsync(0);
  expect(asked).toEqual([["a", "x"]]);
  expect([known("a"), known("x"), known("b")]).toEqual([
    found("/a"),
    { reason: "missing" },
    undefined,
  ]);
  expect(onChange).toHaveBeenCalledTimes(1);
  // Typed letter by letter.
  for (const text of ["b1", "b2", "b"]) {
    pictures.want([path("a"), path(text)]);
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(asked).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(400);
  expect(asked.slice(1)).toEqual([["b"]]);
});

it("asks again on focus, and tells only of what changed", async () => {
  disk = { a: found("/a") };
  const { pictures, onChange, known } = open();
  pictures.want([path("a"), path("b")]);
  await vi.advanceTimersByTimeAsync(0);
  pictures.onFocus();
  await vi.advanceTimersByTimeAsync(0);
  const was = known("a");
  recheckPictures(id());
  await vi.advanceTimersByTimeAsync(0);
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(known("a")).toBe(was);
  disk = { a: found("/a", "2") };
  const before = asked.length;
  for (let i = 0; i < 4; i++) {
    pictures.onFocus();
    await vi.advanceTimersByTimeAsync(1_000);
  }
  // Going to and fro asks once, in the end.
  expect(asked).toHaveLength(before);
  await vi.advanceTimersByTimeAsync(1_100);
  expect(asked).toHaveLength(before + 1);
  expect(known("a")).toEqual(found("/a", "2"));
  expect(onChange).toHaveBeenCalledTimes(2);
});

it("keeps what it knew while the server has no time, says so, and then asks now and then", async () => {
  disk = { a: found("/a") };
  const { pictures, known } = open();
  pictures.want([path("a")]);
  await vi.advanceTimersByTimeAsync(0);
  isDown = true;
  pictures.want([path("a"), path("b")]);
  await vi.advanceTimersByTimeAsync(400);
  expect(known("b")).toBeUndefined();
  pictures.refresh();
  await vi.advanceTimersByTimeAsync(60_000);
  expect([known("a"), known("b")]).toEqual([found("/a"), { reason: "later" }]);
  expect(asked.length).toBeLessThan(7);
  const so = asked.length;
  await vi.advanceTimersByTimeAsync(1_000_000);
  expect(asked.length - so).toBeLessThan(6);
  isDown = false;
  disk.b = found("/b");
  await vi.advanceTimersByTimeAsync(300_000);
  expect(known("b")).toEqual(found("/b"));
});

it("counts the tries of one busy time and not of those before it", async () => {
  disk = { a: { reason: "later" } };
  const { pictures, known } = open();
  pictures.want([path("a")]);
  await vi.advanceTimersByTimeAsync(5_000);
  disk.a = found("/a");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(asked).toHaveLength(4);
  const answer = known("a") as FoundPicture;
  disk.a = { reason: "later" };
  pictures.refuse(answer, "changed");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(asked).toHaveLength(6);
});

it("remembers the answers of a document that was open before", async () => {
  disk = { a: found("/a") };
  const first = open();
  first.pictures.want([path("a")]);
  await vi.advanceTimersByTimeAsync(0);
  first.pictures.close();
  recheckPictures(id());
  await vi.advanceTimersByTimeAsync(1_000);
  expect(asked).toHaveLength(1);
  expect(open().known("a")).toEqual(found("/a"));
});

it("splits a long document's question into ones that fit", async () => {
  const { pictures, known, onChange } = open();
  const long = Array.from({ length: 150 }, (_, i) => path(`${i}`.padEnd(1_000, "é")));
  const short = Array.from({ length: 1_500 }, (_, i) => path(`s${i}`));
  pictures.want([path("x".repeat(1_025)), ...long, ...short]);
  // Those that are left out say so at once.
  expect(onChange).toHaveBeenCalledTimes(1);
  expect([known("x".repeat(1_025)), known("s849"), known("s850")]).toEqual([
    { reason: "missing" },
    undefined,
    { reason: "too-many" },
  ]);
  await vi.advanceTimersByTimeAsync(0);
  expect(asked.flat()).toHaveLength(1_000);
  for (const q of asked) {
    expect(q.length).toBeLessThanOrEqual(200);
    expect(Buffer.byteLength(JSON.stringify(q.map(path)))).toBeLessThan(95_000);
  }
});

it("waits with each that was put off for as long as its own tries say", async () => {
  disk = { a: { reason: "later" }, b: { reason: "later" } };
  const { pictures, known } = open();
  pictures.want([path("a")]);
  // Asked at 0 and after 1 second and 4 more, and next after 15 more.
  await vi.advanceTimersByTimeAsync(5_000);
  expect(asked).toEqual([["a"], ["a"], ["a"]]);
  pictures.want([path("a"), path("b")]);
  await vi.advanceTimersByTimeAsync(14_000);
  expect(asked.slice(3)).toEqual([["b"], ["b"], ["b"]]);
  disk.a = found("/a");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(known("a")).toEqual(found("/a"));
});

describe("one that turns out not to be shown", () => {
  it("says why until the file is another one", async () => {
    disk = { a: found("/a") };
    const { pictures, known, onChange } = open();
    pictures.want([path("a")]);
    await vi.advanceTimersByTimeAsync(0);
    const answer = known("a");
    if (!answer || "reason" in answer) throw new Error("not found");
    pictures.refuse(answer, "unreadable");
    expect(known("a")).toEqual({ reason: "unreadable" });
    expect(onChange).toHaveBeenCalledTimes(2);
    pictures.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(known("a")).toEqual({ reason: "unreadable" });
    disk = { a: found("/a", "2") };
    pictures.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(known("a")).toEqual(found("/a", "2"));
  });

  it("is asked about again when it only changed", async () => {
    disk = { a: found("/a") };
    const { pictures, known } = open();
    pictures.want([path("a")]);
    await vi.advanceTimersByTimeAsync(0);
    const answer = known("a");
    if (!answer || "reason" in answer) throw new Error("not found");
    disk = { a: found("/a", "2") };
    pictures.refuse(answer, "changed");
    expect(known("a")).toEqual({ reason: "changed" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(known("a")).toEqual(found("/a", "2"));
  });

  it("is asked about again by itself when its bytes did not come, after a longer wait", async () => {
    disk = { a: found("/a") };
    const { pictures, known } = open();
    pictures.want([path("a")]);
    await vi.advanceTimersByTimeAsync(0);
    pictures.refuse(known("a") as FoundPicture, "later");
    await vi.advanceTimersByTimeAsync(59_000);
    expect([asked.length, known("a")]).toEqual([1, { reason: "later" }]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(known("a")).toEqual(found("/a"));
  });

  it("is asked about again on focus, by each of its names, when it could not be had", async () => {
    disk = { a: found("/a"), b: found("/a") };
    const { pictures, known } = open();
    pictures.want([path("a"), path("b")]);
    await vi.advanceTimersByTimeAsync(0);
    for (const reason of ["later", "missing"] as const) {
      pictures.refuse(found("/a") as FoundPicture, reason);
      expect([known("a"), known("b")]).toEqual([{ reason }, { reason }]);
      pictures.refresh();
      await vi.advanceTimersByTimeAsync(0);
      expect([known("a"), known("b")]).toEqual([found("/a"), found("/a")]);
    }
  });
});

it("says when the user is back, as a file may have come, until that is answered", async () => {
  const { pictures } = open();
  pictures.want([path("a")]);
  await vi.advanceTimersByTimeAsync(0);
  isDown = true;
  pictures.refresh();
  await vi.advanceTimersByTimeAsync(0);
  isDown = false;
  disk = { a: { reason: "later" } };
  await vi.advanceTimersByTimeAsync(RETRY_MS[0]);
  await vi.advanceTimersByTimeAsync(RETRY_MS[1]);
  expect(fresh).toEqual([false, true, true, false]);
});
