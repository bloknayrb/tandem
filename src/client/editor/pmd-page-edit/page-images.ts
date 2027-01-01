/**
 * The page drawings of one applied layout instance, loaded as pages come
 * near the view (page-editing plan 4.4 §3; ADR-063 rule 4). All text is read
 * and placed at once; only the drawings are lazy, because a decoded page
 * image costs megabytes and 150 of them would not fit.
 *
 * Everything here belongs to one instance (a counter bumped per layout), not
 * to a layout key: a save with no text change lays out again under the same
 * key, and a drawing of one instance is never shown under another.
 *
 * Each page asks the list of blocks paired on it at dispatch (an empty list
 * asks the whole page), so a block changed since then flows in the editor
 * and its glyphs are absent from the drawing: nothing is drawn twice.
 */
import { blockMap, type PmdPageHits, type PmdPages, readHits } from "../../utils/pmd-pages.js";
import {
  fetchModePage,
  loadStrippedPage,
  type PageAnswer,
  type StrippedPage,
} from "../../utils/pmd-runs.js";

/** Pages loaded on each side of the pages in view. */
export const LOAD_AROUND = 2;
/** More pages loaded ahead, in the direction of the scroll. */
export const LOAD_AHEAD = 3;
/** A page this many pages from the view is released. */
export const RELEASE_BEYOND = 6;
/** The most drawings one instance holds (decoded, or being fetched). */
export const MAX_HELD = 40;
/** The most fetches in flight at once. */
export const MAX_FETCHES = 6;
/** When a page answered `transient` is asked again; past the last, the mode hears of it. */
export const RETRY_MS: readonly number[] = [1500, 3000, 6000];

/** A page's drawing, with its click map (the Pages view's hits; null when it carried none). */
type Drawn = { url: string; hits: PmdPageHits | null };

/** Why a page's drawing could not be had (see `PageAnswer`). */
export type PageTrouble = "stale" | "transient" | "refused" | "conflict";

export interface PageImagesDeps {
  stripped: (
    documentId: string,
    key: string,
    n: number,
    without: readonly number[],
    signal: AbortSignal,
  ) => Promise<PageAnswer<StrippedPage>>;
  whole: (
    documentId: string,
    key: string,
    n: number,
    makeUrl: (svg: string) => string,
    signal: AbortSignal,
  ) => Promise<PageAnswer<Drawn>>;
  decode: (url: string) => Promise<HTMLImageElement>;
  makeUrl: (svg: string) => string;
  revoke: (url: string) => void;
}

export const PAGE_IMAGE_DEPS: PageImagesDeps = {
  stripped: (documentId, key, n, without, signal) =>
    loadStrippedPage(documentId, key, n, without, fetch, true, signal),
  whole: (documentId, key, n, makeUrl, signal) =>
    fetchModePage(documentId, key, n, makeUrl, fetch, signal),
  decode: async (url) => {
    const img = new Image();
    img.decoding = "sync";
    img.alt = "";
    img.src = url;
    await img.decode();
    return img;
  },
  makeUrl: (svg) => URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" })),
  revoke: (url) => URL.revokeObjectURL(url),
};

/** What one instance tells whoever shows it. */
export interface PageImagesListener {
  /** Page `n`'s drawing was shown or released: the drawn set changed. */
  changed: (n: number) => void;
  /** Page `n`'s drawing cannot be had: see `PageTrouble`. */
  trouble: (kind: PageTrouble, n: number) => void;
}

/** The pages to load, nearest the view first, and the span outside which pages are released. */
export interface PageWindow {
  want: readonly number[];
  keepFrom: number;
  keepTo: number;
}

/**
 * The load window for pages `first` to `last` in view (of `count`): two
 * pages around them, three more ahead in the scroll direction `dir`.
 */
export function pageWindow(
  first: number,
  last: number,
  count: number,
  dir: -1 | 0 | 1,
): PageWindow {
  const top = Math.max(0, Math.min(first, last, count - 1));
  const end = Math.min(count - 1, Math.max(first, last, 0));
  const from = Math.max(0, top - LOAD_AROUND - (dir < 0 ? LOAD_AHEAD : 0));
  const to = Math.min(count - 1, end + LOAD_AROUND + (dir > 0 ? LOAD_AHEAD : 0));
  const dist = (n: number) => (n < top ? top - n : n > end ? n - end : 0);
  const want: number[] = [];
  for (let n = from; n <= to; n++) want.push(n);
  want.sort((a, z) => dist(a) - dist(z) || a - z);
  return {
    want,
    keepFrom: Math.max(0, top - RELEASE_BEYOND),
    keepTo: Math.min(count - 1, end + RELEASE_BEYOND),
  };
}

/** Two windows as one (the caret's and the view's at a dispatch): `a`'s pages first. */
export function joinWindows(a: PageWindow, b: PageWindow): PageWindow {
  const seen = new Set(a.want);
  return {
    want: [...a.want, ...b.want.filter((n) => !seen.has(n))],
    keepFrom: Math.min(a.keepFrom, b.keepFrom),
    keepTo: Math.max(a.keepTo, b.keepTo),
  };
}

/**
 * For each top-level block of the editor, by its index, the pages it lies on
 * (from the pages answer's `ranges`), or null when any part of that cannot be
 * known: no map, no ranges, a page with no block named, an index the map does
 * not hold. A caller fails closed on null.
 */
export function blockPages(
  doc: Parameters<typeof blockMap>[0],
  pages: PmdPages,
): Map<number, number[]> | null {
  const map = pages.hits ? blockMap(doc, pages.kinds) : null;
  const ranges = pages.ranges;
  if (!map || !ranges || ranges.starts.length !== pages.pages) return null;
  const out = new Map<number, number[]>();
  for (let p = 0; p < pages.pages; p++) {
    const s = ranges.starts[p];
    const e = ranges.ends[p];
    const from = s ? map[s[0]] : undefined;
    const to = e ? map[e[0]] : undefined;
    if (from === undefined || to === undefined || to < from) return null;
    for (let i = from; i <= to; i++) {
      const list = out.get(i);
      if (list) list.push(p);
      else out.set(i, [p]);
    }
  }
  return out;
}

/** Whether the server removed exactly the blocks asked for, no more and no fewer. */
export function removedExactly(
  removed: readonly number[] | null,
  asked: readonly number[],
): boolean {
  return (
    removed !== null && removed.length === asked.length && removed.every((o, i) => o === asked[i])
  );
}

interface Slot {
  img: HTMLImageElement | null;
  url: string | null;
  ctrl: AbortController | null;
  /** Bumped on every release and load: an answer for an older token is thrown away. */
  token: number;
  /** `transient` answers in a row for this instance. */
  tries: number;
  retry: ReturnType<typeof setTimeout> | null;
  /** Its answer is being decoded. */
  decoding: boolean;
  /** What the last answer was, when it was not the page. */
  failed: PageTrouble | null;
}

let instances = 0;

export class PageImages {
  /** This layout instance's number: drawings are never shown under another. */
  readonly instance = ++instances;
  private readonly slots: Slot[];
  private want: number[] = [];
  private wantSet = new Set<number>();
  private keepFrom = 0;
  private keepTo = -1;
  private inFlight = 0;
  /** Destroyed, or stopped by a stale or refused answer: nothing more is fetched. */
  private stopped = false;
  /** Why it stopped: what a wait on a page it will now never fetch reports. */
  private stopReason: PageTrouble = "stale";
  private listener: PageImagesListener | null = null;
  private readonly early: [PageTrouble, number][] = [];
  private readonly waiters = new Set<() => void>();
  /** Each page's click map, once one of its answers carried it: kept when its drawing is released. */
  private readonly pageHits = new Map<number, PmdPageHits>();

  constructor(
    readonly documentId: string,
    readonly key: string,
    /** Per page, the ascending ordinals paired on it at dispatch. */
    readonly lists: readonly (readonly number[])[],
    private readonly deps: PageImagesDeps = PAGE_IMAGE_DEPS,
  ) {
    this.slots = lists.map(() => ({
      img: null,
      url: null,
      ctrl: null,
      token: 0,
      tries: 0,
      retry: null,
      decoding: false,
      failed: null,
    }));
  }

  get count(): number {
    return this.slots.length;
  }

  image(n: number): HTMLImageElement | null {
    return this.slots[n]?.img ?? null;
  }

  /** Page `n`'s click map, when an answer for it carried one. */
  hits(n: number): PmdPageHits | null {
    return this.pageHits.get(n) ?? null;
  }

  drawn(n: number): boolean {
    return this.image(n) !== null;
  }

  /** How many drawings are held (decoded, or being fetched). */
  held(): number {
    let k = 0;
    for (const s of this.slots) if (s.img || s.ctrl || s.decoding) k++;
    return k;
  }

  /** The pages in the load window whose drawing is not shown. */
  undrawnNear(): ReadonlySet<number> {
    const out = new Set<number>();
    for (const n of this.want) if (!this.slots[n].img) out.add(n);
    return out;
  }

  /** The pages being loaded and kept. */
  window(): PageWindow {
    return { want: this.want, keepFrom: this.keepFrom, keepTo: this.keepTo };
  }

  /**
   * Who shows this instance; trouble seen before (while prefetching) is told
   * after the current task, never inside it: `listen` is called from the
   * editor's view update, and the mode may end on trouble, which must not
   * unregister a plugin mid-dispatch.
   */
  listen(listener: PageImagesListener | null): void {
    this.listener = listener;
    if (!listener || this.early.length === 0) return;
    const early = this.early.splice(0);
    queueMicrotask(() => {
      if (this.listener !== listener) return;
      for (const [kind, n] of early) listener.trouble(kind, n);
    });
  }

  /** Loads `w.want`, nearest first, and releases every page outside `w`'s span. */
  setWindow(w: PageWindow): void {
    if (this.stopped) return;
    const before = this.wantSet;
    this.want = w.want.filter((n) => n >= 0 && n < this.count);
    this.wantSet = new Set(this.want);
    // A page whose retries ran out is asked afresh only when a window asks
    // for it anew; until then `pump` leaves it, so it is never re-fetched in
    // a loop.
    for (const n of this.want) {
      const s = this.slots[n];
      if (!before.has(n) && s.failed === "transient" && !s.retry) {
        s.failed = null;
        s.tries = 0;
      }
    }
    this.keepFrom = w.keepFrom;
    this.keepTo = w.keepTo;
    this.slots.forEach((s, n) => {
      const far = (n < this.keepFrom || n > this.keepTo) && !this.wantSet.has(n);
      if (far && (s.img || s.ctrl || s.retry || s.decoding)) this.release(n);
    });
    this.pump();
  }

  /**
   * Resolves once every page of `pages` is shown or has failed, or after
   * `ms`: the first trouble among them, else null. With no `ms`, it waits
   * until each settles. A first `transient` counts, unless `patient`: then a
   * page still to be retried is still waited for.
   */
  settled(
    pages: readonly number[],
    ms?: number,
    patient = false,
  ): Promise<PageTrouble | "timeout" | null> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const check = () => {
        let open = false;
        for (const n of pages) {
          const s = this.slots[n];
          if (!s || s.img) continue;
          if (s.failed && !(patient && s.failed === "transient" && s.retry !== null))
            return done(s.failed);
          if (this.stopped) return done(this.stopReason);
          open = true;
        }
        if (!open) done(null);
      };
      const done = (v: PageTrouble | "timeout" | null) => {
        this.waiters.delete(check);
        if (timer) clearTimeout(timer);
        resolve(v);
      };
      this.waiters.add(check);
      if (ms !== undefined) timer = setTimeout(() => done("timeout"), ms);
      check();
    });
  }

  /** Every fetch aborted, every drawing released and its URL revoked. */
  destroy(): void {
    this.stopped = true;
    this.listener = null;
    this.early.length = 0;
    this.slots.forEach((_, n) => this.release(n));
    this.wake();
  }

  private wake(): void {
    for (const w of [...this.waiters]) w();
  }

  private tell(kind: PageTrouble, n: number): void {
    if (this.listener) this.listener.trouble(kind, n);
    else this.early.push([kind, n]);
  }

  private release(n: number): void {
    const s = this.slots[n];
    s.token++;
    if (s.ctrl) {
      s.ctrl.abort();
      s.ctrl = null;
      this.inFlight--;
    }
    if (s.retry) clearTimeout(s.retry);
    s.retry = null;
    s.decoding = false;
    const had = s.img !== null;
    s.img?.remove();
    s.img = null;
    if (s.url !== null) this.deps.revoke(s.url);
    s.url = null;
    if (had) this.listener?.changed(n);
  }

  private pump(): void {
    if (this.stopped) return;
    for (const n of this.want) {
      if (this.inFlight >= MAX_FETCHES) break;
      const s = this.slots[n];
      // A failed page waits: for its retry timer, or for a window asking it anew.
      if (s.img || s.ctrl || s.retry || s.decoding || s.failed !== null) continue;
      if (this.held() >= MAX_HELD && !this.evictFor()) break;
      void this.load(n);
    }
  }

  /** Releases the held drawing farthest from the load window; false when every one is in it. */
  private evictFor(): boolean {
    const dist = (n: number) => {
      let best = Number.POSITIVE_INFINITY;
      for (const w of this.want) best = Math.min(best, Math.abs(w - n));
      return best;
    };
    let far = -1;
    this.slots.forEach((s, n) => {
      const holds = s.img || s.ctrl || s.decoding;
      if (holds && !this.wantSet.has(n) && (far < 0 || dist(n) > dist(far))) far = n;
    });
    if (far < 0) return false;
    this.release(far);
    return true;
  }

  private async load(n: number): Promise<void> {
    const s = this.slots[n];
    const token = ++s.token;
    const ctrl = new AbortController();
    s.ctrl = ctrl;
    s.failed = null;
    this.inFlight++;
    const asked = this.lists[n];
    const answer: PageAnswer<Drawn> =
      asked.length === 0
        ? await this.deps.whole(this.documentId, this.key, n, this.deps.makeUrl, ctrl.signal)
        : await this.stripped(n, asked, ctrl.signal);
    // The token first: a page released meanwhile is nobody's.
    if (token !== s.token || this.stopped) {
      if (typeof answer === "object") this.deps.revoke(answer.ok.url);
      // Stopped, not released: the slot is still this load's to free.
      if (token === s.token) {
        s.ctrl = null;
        this.inFlight--;
      }
      this.wake();
      return;
    }
    s.ctrl = null;
    this.inFlight--;
    if (typeof answer === "object" && answer.ok.hits) this.pageHits.set(n, answer.ok.hits);
    if (typeof answer === "object") await this.show(n, token, answer.ok.url);
    else if (answer !== "aborted") this.fail(n, answer);
    this.wake();
    this.pump();
  }

  /** A stripped page, only if it removed exactly the blocks asked for. */
  private async stripped(
    n: number,
    asked: readonly number[],
    signal: AbortSignal,
  ): Promise<PageAnswer<Drawn>> {
    const page = await this.deps.stripped(this.documentId, this.key, n, asked, signal);
    if (typeof page !== "object") return page;
    // A whole page, or one stripped of other blocks, is not this page.
    return removedExactly(page.ok.removed, asked)
      ? { ok: { url: this.deps.makeUrl(page.ok.svg), hits: readHits(page.ok.hits) } }
      : "refused";
  }

  private async show(n: number, token: number, url: string): Promise<void> {
    const s = this.slots[n];
    let img: HTMLImageElement | null = null;
    s.decoding = true;
    try {
      img = await this.deps.decode(url);
    } catch {
      img = null;
    }
    if (token === s.token) s.decoding = false;
    if (token !== s.token || this.stopped) {
      // Released, or another load took the page, while it decoded: aborted.
      this.deps.revoke(url);
      return;
    }
    if (!img) {
      this.deps.revoke(url);
      this.fail(n, "transient");
      return;
    }
    // Which instance and page it is, for the end-to-end check (6b).
    img.dataset.pmdInstance = String(this.instance);
    img.dataset.pmdPage = String(n);
    s.img = img;
    s.url = url;
    s.tries = 0;
    this.listener?.changed(n);
  }

  private fail(n: number, kind: PageTrouble): void {
    const s = this.slots[n];
    s.failed = kind;
    if (kind !== "transient") {
      // The layout is gone or this page cannot be drawn exactly: nothing
      // more is asked of this instance.
      this.stopped = true;
      this.stopReason = kind;
      this.tell(kind, n);
      return;
    }
    const wait = RETRY_MS[s.tries++];
    if (wait === undefined) {
      this.tell("transient", n);
      return;
    }
    s.retry = setTimeout(() => {
      s.retry = null;
      if (!this.stopped && this.wantSet.has(n)) {
        // Asked again only while still wanted (a later window asks it
        // afresh), and through pump, so the fetch and held caps still hold.
        s.failed = null;
        this.pump();
      }
      // Not wanted: settled now, so a patient wait on it ends.
      this.wake();
    }, wait);
  }
}
