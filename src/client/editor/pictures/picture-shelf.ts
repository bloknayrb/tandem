import { API_DOCUMENT_PICTURE } from "../../../shared/api-paths";
import type { FoundPicture, PictureRefusal } from "../../../shared/note-pictures";
import { API_BASE } from "../../utils/fileUpload";
import { RETRY_MS, versionKey } from "./note-pictures";

/**
 * The bytes of one open document's pictures. Each picture is a box of its final
 * size, filled while it is near what is on screen: a note can hold a hundred
 * photos. What is on screen comes first, and once the ones held add up, those
 * farthest from it are let go.
 */

const MAX_FETCHES = 2;
/** The two being fetched can still go past it: how large they are is known once they come. */
const MAX_BYTES = 300 * 1024 * 1024;
/** What drawing them takes, too: four bytes for each. */
const MAX_PIXELS = 400_000_000;
/** How far above and below the screen a picture is near. */
const NEAR = "1200px 0px";

interface Kept {
  found: FoundPicture;
  images: Set<HTMLImageElement>;
  near: Set<HTMLImageElement>;
  url?: string;
  bytes: number;
  /** `off`: it was refused, and is tried again when it is asked for anew. */
  state: "idle" | "loading" | "waiting" | "off";
  tries: number;
}

const pixelsOf = ({ found: { w, h } }: Kept) => w * h;

export class PictureShelf {
  /** Longest unused first. */
  #kept = new Map<string, Kept>();
  #of = new WeakMap<Element, Kept>();
  #scroller: Element | null = null;
  #observers: IntersectionObserver[] = [];
  #early: HTMLImageElement[] = [];
  #loading = 0;
  readonly #gone = new AbortController();

  /** `onRefused` hears of a picture that can't be shown after all. */
  constructor(
    private readonly load: (
      found: FoundPicture,
      signal: AbortSignal,
    ) => Promise<ArrayBuffer | PictureRefusal>,
    private readonly onRefused: (found: FoundPicture, reason: PictureRefusal) => void,
  ) {}

  /** From here on pictures are filled. `scroller` is what the document scrolls in. */
  open(scroller: Element | null): void {
    this.#scroller = scroller;
    this.#observers = [
      new IntersectionObserver((all) => this.#seen(all), { root: scroller, rootMargin: NEAR }),
      // One that comes on screen may take the room of one that is only near.
      new IntersectionObserver(() => this.#fill(), { root: scroller }),
    ];
    for (const img of this.#early) this.#observe(img);
    this.#early = [];
  }

  close(): void {
    this.#gone.abort();
    for (const observer of this.#observers) observer.disconnect();
    for (const kept of this.#kept.values()) this.#empty(kept);
    this.#kept.clear();
  }

  /** An image to put in a box of its size. */
  image(found: FoundPicture): HTMLImageElement {
    const key = versionKey(found);
    let kept = this.#kept.get(key);
    if (!kept) {
      kept = { found, images: new Set(), near: new Set(), bytes: 0, state: "idle", tries: 0 };
      this.#kept.set(key, kept);
    }
    if (kept.state === "off") Object.assign(kept, { state: "idle", tries: 0 });
    const { url } = kept;
    const img = document.createElement("img");
    img.onerror = () => {
      if (img.src === this.#of.get(img)?.url) this.onRefused(found, "unreadable");
    };
    if (url) img.src = url;
    kept.images.add(img);
    this.#of.set(img, kept);
    if (this.#observers.length > 0) this.#observe(img);
    else this.#early.push(img);
    return img;
  }

  #observe(img: HTMLImageElement): void {
    for (const observer of this.#observers) observer.observe(img);
  }

  #seen(entries: readonly IntersectionObserverEntry[]): void {
    for (const { target, isIntersecting } of entries) {
      const near = this.#of.get(target)?.near;
      if (isIntersecting) near?.add(target as HTMLImageElement);
      else near?.delete(target as HTMLImageElement);
    }
    this.#fill();
  }

  /** Forgets the images that were taken out of the page. */
  #sweep(): void {
    for (const [key, kept] of this.#kept) {
      for (const img of kept.images) {
        if (img.isConnected) continue;
        for (const observer of this.#observers) observer.unobserve(img);
        kept.images.delete(img);
        kept.near.delete(img);
      }
      const isIdle = kept.state === "idle" || kept.state === "off";
      if (kept.images.size === 0 && isIdle && !kept.url) this.#kept.delete(key);
    }
  }

  #fill(): void {
    this.#sweep();
    const gaps = this.#gaps();
    for (const [kept] of [...gaps].sort(([, a], [, b]) => a - b)) {
      // To the end: it is in use.
      this.#kept.delete(versionKey(kept.found));
      this.#kept.set(versionKey(kept.found), kept);
      if (kept.url || kept.state !== "idle") continue;
      const hasRoom = this.#loading >= MAX_FETCHES || this.#makeRoom(kept, gaps);
      for (const img of kept.images) img.toggleAttribute("data-full", !hasRoom);
      if (hasRoom && this.#loading < MAX_FETCHES) void this.#start(kept);
    }
  }

  /** How far each picture that is near is from the screen; 0 for one on it. */
  #gaps(): Map<Kept, number> {
    const near = [...this.#kept.values()].filter((k) => k.near.size > 0);
    const screen = this.#scroller?.getBoundingClientRect();
    const [top, bottom] = screen ? [screen.top, screen.bottom] : [0, window.innerHeight];
    const gapOf = (img: HTMLImageElement) => {
      const box = img.getBoundingClientRect();
      return Math.max(0, box.top - bottom, top - box.bottom);
    };
    return new Map(near.map((k) => [k, Math.min(...[...k.near].map(gapOf))]));
  }

  /** Lets go of those farther away than `next` until it fits; false when they are not enough. */
  #makeRoom(next: Kept, gaps: ReadonlyMap<Kept, number>): boolean {
    const held = [...this.#kept.values()].filter((k) => k.url || k.state === "loading");
    let bytes = held.reduce((sum, k) => sum + k.bytes, 0);
    let pixels = held.reduce((sum, k) => sum + pixelsOf(k), pixelsOf(next));
    const gapOf = (k: Kept) => gaps.get(k) ?? Number.POSITIVE_INFINITY;
    const spare = held.filter((k) => k.url && gapOf(k) > gapOf(next));
    // The sort keeps the longest unused first among those that are nowhere near.
    spare.sort((a, b) => (gapOf(a) === gapOf(b) ? 0 : gapOf(b) - gapOf(a)));
    const goes: Kept[] = [];
    while (bytes >= MAX_BYTES || pixels > MAX_PIXELS) {
      const k = spare[goes.length];
      if (!k) return false;
      goes.push(k);
      bytes -= k.bytes;
      pixels -= pixelsOf(k);
    }
    for (const k of goes) this.#empty(k);
    return true;
  }

  #empty(kept: Kept): void {
    if (kept.url) URL.revokeObjectURL(kept.url);
    kept.url = undefined;
    kept.bytes = 0;
    for (const img of kept.images) img.removeAttribute("src");
  }

  async #start(kept: Kept): Promise<void> {
    kept.state = "loading";
    this.#loading++;
    const got = await this.load(kept.found, this.#gone.signal);
    kept.state = "idle";
    this.#loading--;
    if (this.#gone.signal.aborted) return;
    if (typeof got === "string") {
      this.#putOff(kept, got);
    } else {
      kept.tries = 0;
      kept.bytes = got.byteLength;
      // The type is one of our own four, never what an answer says.
      kept.url = URL.createObjectURL(new Blob([got], { type: kept.found.type }));
      for (const img of kept.images) img.src = kept.url;
    }
    this.#fill();
  }

  #putOff(kept: Kept, reason: PictureRefusal): void {
    const isLate = reason === "later" && kept.tries < RETRY_MS.length;
    kept.state = isLate ? "waiting" : "off";
    if (!isLate) return this.onRefused(kept.found, reason);
    setTimeout(
      () => {
        kept.state = "idle";
        if (!this.#gone.signal.aborted) this.#fill();
      },
      RETRY_MS[kept.tries++],
    );
  }
}

/** The bytes of a picture that the server found. */
export async function fetchPicture(
  documentId: string,
  { at, v }: FoundPicture,
  signal: AbortSignal,
): Promise<ArrayBuffer | PictureRefusal> {
  try {
    const res = await fetch(`${API_BASE}${API_DOCUMENT_PICTURE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentId, at, v }),
      signal,
    });
    if (res.ok) return await res.arrayBuffer();
    const body: { reason?: PictureRefusal } | null = await res.json();
    return body?.reason ?? "later";
  } catch {
    return "later";
  }
}
