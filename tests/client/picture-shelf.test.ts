import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bytesOf, type DataPicture } from "../../src/client/editor/pictures/data-pictures";
import { PictureShelf } from "../../src/client/editor/pictures/picture-shelf";
import type { FoundPicture, PictureRefusal } from "../../src/shared/note-pictures";

/** Which pictures' bytes are held, and when they are let go. */

const MB = 1024 * 1024;
const pic = (at: string, w = 10, h = 10): FoundPicture => ({ at, v: "1", type: "image/png", w, h });

/** Where each picture is, in pixels below the top of a screen 1,000 high. */
let places: Map<Element, number>;
let watchers: { near: boolean; observed: Set<Element>; tell: (e: unknown[]) => void }[];
let asked: string[];
let sizes: Record<string, number | PictureRefusal>;
let revoked: string[];
let refused: [string, PictureRefusal][];
let shelf: PictureShelf;

beforeEach(() => {
  vi.useFakeTimers();
  places = new Map();
  watchers = [];
  asked = [];
  sizes = {};
  revoked = [];
  refused = [];
  vi.stubGlobal("innerHeight", 1_000);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observed = new Set<Element>();
      constructor(tell: (e: unknown[]) => void, options: { rootMargin?: string }) {
        watchers.push({ near: !!options.rootMargin, observed: this.observed, tell });
      }
      observe = (el: Element) => void this.observed.add(el);
      unobserve = (el: Element) => void this.observed.delete(el);
      disconnect = () => this.observed.clear();
    },
  );
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const top = places.get(this) ?? 0;
    return { top, bottom: top + 100 } as DOMRect;
  });
  let n = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:${++n}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((u) => void revoked.push(u));
  const load = async ({ at }: FoundPicture) => {
    asked.push(at);
    const size = sizes[at] ?? 5;
    // Only its length is looked at here.
    return typeof size === "string" ? size : ({ byteLength: size } as ArrayBuffer);
  };
  shelf = new PictureShelf(load, (f, why) => refused.push([f.at, why]));
});
afterEach(() => {
  shelf.close();
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = () => vi.advanceTimersByTimeAsync(0);
const isLoaded = (...all: Element[]) => all.map((i) => i.hasAttribute("src"));

function put(found: FoundPicture, top = 0): HTMLImageElement {
  const img = shelf.image(found);
  places.set(img, top);
  document.body.append(img);
  return img;
}

/** Moves everything, as a scroll does, and lets the browser say what it sees. */
async function scroll(by = 0): Promise<void> {
  for (const [img, top] of places) places.set(img, top - by);
  for (const { near, observed, tell } of watchers) {
    const margin = near ? 1_200 : 0;
    tell(
      [...observed].map((target) => {
        const top = places.get(target) ?? 0;
        const isIntersecting = target.isConnected && top > -100 - margin && top < 1_000 + margin;
        return { target, isIntersecting };
      }),
    );
  }
  await settle();
}

it("loads what is near, once for each file, also from before it was open", async () => {
  const early = put(pic("/a"));
  shelf.open(null);
  const again = put(pic("/a"), 2_000);
  const far = put(pic("/b"), 5_000);
  await scroll();
  expect(asked).toEqual(["/a"]);
  expect([early.src, again.src, far.getAttribute("src")]).toEqual(["blob:1", "blob:1", null]);
  expect(put(pic("/a")).src).toBe("blob:1");
});

it("gives what is on screen the room of what is not, the farthest first", async () => {
  shelf.open(null);
  // 140 million pixels each, and two are all that fit.
  const imgs = [0, 1_500, 3_000, 4_500].map((top, i) => put(pic(`/${i}`, 14_000, 10_000), top));
  await scroll();
  expect(isLoaded(...imgs)).toEqual([true, true, false, false]);
  await scroll(3_000);
  // 2 is on screen and 3 near it; 0 and 1 are above, and far.
  expect(isLoaded(...imgs)).toEqual([false, false, true, true]);
  expect(revoked).toEqual(["blob:1", "blob:2"]);
  await scroll(-1_000);
  // Now 2 and 1 are as near as can be, and 3 has to go.
  expect(isLoaded(...imgs)).toEqual([false, true, true, false]);
});

it("counts their bytes, too", async () => {
  shelf.open(null);
  // Two are fetched at once, so the third is asked for before the second has come.
  const imgs = ["/a", "/b", "/c", "/d"].map((at) => {
    sizes[at] = 160 * MB;
    return put(pic(at));
  });
  await scroll();
  expect(isLoaded(...imgs)).toEqual([true, true, true, false]);
});

it("says so when those on screen are too many", async () => {
  shelf.open(null);
  // 90 million pixels each.
  const imgs = ["/a", "/b", "/c", "/d", "/e"].map((at) => put(pic(at, 10_000, 9_000)));
  await scroll();
  expect(isLoaded(...imgs)).toEqual([true, true, true, true, false]);
  expect(imgs.map((i) => i.hasAttribute("data-full"))).toEqual([false, false, false, false, true]);
  imgs[0].remove();
  await scroll(50);
  places.set(imgs[1], 4_000);
  await scroll();
  expect(isLoaded(imgs[4])).toEqual([true]);
  expect(imgs[4].hasAttribute("data-full")).toBe(false);
});

it("asks again for one the server had no time for, and anew when it is found anew", async () => {
  shelf.open(null);
  sizes = { "/late": "later", "/gone": "changed", "/never": "later" };
  const late = put(pic("/late"));
  put(pic("/gone"));
  put(pic("/never"));
  await scroll();
  expect(refused).toEqual([["/gone", "changed"]]);
  delete sizes["/late"];
  await vi.advanceTimersByTimeAsync(1_000);
  expect(isLoaded(late)).toEqual([true]);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(refused[1]).toEqual(["/never", "later"]);
  expect(asked.filter((a) => a === "/never")).toHaveLength(4);
  delete sizes["/never"];
  const anew = put(pic("/never"));
  await scroll();
  expect(isLoaded(anew)).toEqual([true]);
});

it("says so when the browser can't draw one, and not when it was only let go", async () => {
  shelf.open(null);
  const img = put(pic("/a"));
  await scroll();
  img.dispatchEvent(new Event("error"));
  expect(refused).toEqual([["/a", "unreadable"]]);
  shelf.close();
  img.dispatchEvent(new Event("error"));
  expect(refused).toHaveLength(1);
  expect(revoked).toEqual(["blob:1"]);
});

it("forgets an image that was taken away while it was far", async () => {
  shelf.open(null);
  const far = put(pic("/far"), 9_000);
  const near = put(pic("/near"));
  await scroll();
  far.remove();
  await scroll();
  for (const { observed } of watchers) expect([...observed]).toEqual([near]);
});

it("looks through the bytes of a picture in its own address to the end", () => {
  const frame = (w: number) => [0x2c, 0, 0, 0, 0, w & 255, w >> 8, 1, 0, 0, 2, 1, 0, 0];
  const gif = (...frames: number[][]) =>
    bytesOf({
      ...pic("#0"),
      src: `data:image/gif;base64,${Buffer.from([...Buffer.from("GIF89a"), 0, 0, 0, 0, 0, 0, 0, ...frames.flat(), 0x3b]).toString("base64")}`,
    } satisfies DataPicture);
  expect(gif(frame(4), frame(4))).toBeInstanceOf(ArrayBuffer);
  expect(gif(frame(4), frame(60_000))).toBe("unreadable");
});
