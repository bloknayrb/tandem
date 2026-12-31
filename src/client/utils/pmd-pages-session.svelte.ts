import { untrack } from "svelte";
import * as Y from "yjs";
import { syncFacesFor } from "./pmd-faces.js";
import {
  fetchPmdPage,
  fetchPmdPages,
  type PmdPageHits,
  type PmdPages,
  type PmdPagesRefusal,
} from "./pmd-pages.js";

/**
 * One open `.pmd`'s laid-out pages, shared by everything that shows them: the
 * Pages view (`PmdPages.svelte`) and the left rail's Pages tab
 * (`PmdThumbs.svelte`), so the two ask for one layout and hold one copy of each
 * page (pmd-render pages-tab plan, item 3).
 *
 * A viewer `attach`es on mount and `detach`es on destroy; the last detach
 * disposes the session and revokes every page's blob URL. Separately, a viewer
 * says whether it `need`s the pages now: layout, the edit observer and the
 * focus listeners run only while one does, so a `.pmd` whose pages nobody is
 * looking at costs nothing. Every method a viewer's effect calls runs untracked,
 * so the effect never comes to depend on `pages` (each answer writes it).
 *
 * Pages follow edits: a change lays the document out again after a pause
 * (`DEBOUNCE_MS`, or `SLOW_DEBOUNCE_MS` once a layout takes longer than
 * `SLOW_MS`, and always the slow pause when only the rail is looking), and
 * until it arrives the pages drawn so far stay up, marked stale.
 */
const DEBOUNCE_MS = 400;
const SLOW_DEBOUNCE_MS = 2000;
const SLOW_MS = 1000;
/** Tries while the server has not yet received the editor's latest changes. */
const MAX_BEHIND = 20;
/** Retry interval once the quick retries for a server behind the editor run out. */
const BEHIND_RETRY_MS = 5_000;
/** Longest wait between tries while the server answers that pages are unavailable. */
const UNAVAILABLE_RETRY_MAX_MS = 30_000;
/** Pages kept drawn beyond those some viewer shows; the least recently shown go first. */
const MAX_KEPT = 60;

export type PagesNeed = "fast" | "slow";

export interface DrawnPage {
  url: string;
  key: string;
  hits: PmdPageHits | null;
}

export class PmdPagesSession {
  pages = $state<PmdPages | null>(null);
  /**
   * The last answer that had pages, while the newest has none because of a
   * problem in the text. For showing the pictures already drawn, and nothing
   * else: it is not the text's layout, so no click, page map or editing on
   * the page may read it.
   */
  lastGood = $state<PmdPages | null>(null);
  /** An answer has come since the pages were last asked for; before it, places may have moved. */
  confirmed = $state(false);
  refusal = $state<PmdPagesRefusal | null>(null);
  loading = $state(false);
  slow = $state(false);
  /** Edits made since the pages shown were laid out. */
  stale = $state(false);
  /** Each page drawn so far, and the layout it was drawn from (an older one stays up until replaced). */
  drawn = $state<Record<number, DrawnPage>>({});
  /** The page the Pages view shows at its top, for the rail's highlight. */
  viewTop = $state(0);
  /** A request for the Pages view to bring a page to its top; `nonce` makes a repeat count. */
  scrollRequest = $state<{ n: number; nonce: number } | null>(null);

  readonly documentId: string;
  readonly ydoc: Y.Doc;
  private viewers = new Set<symbol>();
  private needs = new Map<symbol, PagesNeed>();
  private visible = new Map<symbol, Set<number>>();
  private lastSeen = new Map<number, number>();
  private seen = 0;
  private asked = new Set<number>();
  private changes = 0;
  private behindTries = 0;
  private unavailableTries = 0;
  /**
   * The edit count a layout ran out of time at. Asked again only after another
   * edit, not on focus: each ask is a long layout whose timeout ends the
   * worker and every kept layout with it. An outside save reloads, an edit too.
   */
  private tooComplexAt: number | null = null;
  /** The layout key a stale page last reloaded for. */
  private staleReload: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<void> | null = null;
  private again = false;
  private running = false;
  /** Counts starts: an answer asked for before the latest one may predate edits no one counted. */
  private run = 0;
  private disposed = false;
  private stopRunning: (() => void) | null = null;

  constructor(documentId: string, ydoc: Y.Doc) {
    this.documentId = documentId;
    this.ydoc = ydoc;
  }

  attach(): symbol {
    const viewer = Symbol("pmd-pages-viewer");
    this.viewers.add(viewer);
    this.visible.set(viewer, new Set());
    return viewer;
  }

  detach(viewer: symbol): void {
    untrack(() => {
      this.viewers.delete(viewer);
      this.visible.delete(viewer);
      this.need(viewer, null);
      if (this.viewers.size === 0) this.dispose();
    });
  }

  /** Whether `viewer` wants the pages laid out now, and how quickly after an edit. */
  need(viewer: symbol, need: PagesNeed | null): void {
    untrack(() => {
      if (this.disposed) return;
      if (need) this.needs.set(viewer, need);
      else this.needs.delete(viewer);
      if (this.needs.size > 0 && !this.running) this.start();
      else if (this.needs.size === 0 && this.running) this.stop();
    });
  }

  /** `viewer` shows page `n` (or no longer does): shown pages are drawn, and kept. */
  setVisible(viewer: symbol, n: number, on: boolean): void {
    untrack(() => {
      const set = this.visible.get(viewer);
      if (!set) return;
      if (on) {
        set.add(n);
        this.lastSeen.set(n, ++this.seen);
        void this.draw(n);
      } else set.delete(n);
    });
  }

  /** `viewer` shows no pages now (its observer went away). */
  clearVisible(viewer: symbol): void {
    this.visible.get(viewer)?.clear();
  }

  requestScroll(n: number): void {
    untrack(() => {
      this.scrollRequest = { n, nonce: (this.scrollRequest?.nonce ?? 0) + 1 };
    });
  }

  /** Lay the pages out now: one request at a time, and one more after it if asked meanwhile. */
  load(): Promise<void> {
    if (this.disposed || !this.running) return Promise.resolve();
    if (this.inflight) {
      this.again = true;
      return this.inflight;
    }
    const run = this.fetchLayout().finally(() => {
      this.inflight = null;
      if (this.again && !this.disposed && this.running) {
        this.again = false;
        void this.load();
      }
    });
    this.inflight = run;
    return run;
  }

  private start(): void {
    this.running = true;
    this.run++;
    this.confirmed = false;
    const fragment = this.ydoc.getXmlFragment("default");
    const onChange = () => {
      this.changes++;
      this.stale = true;
      this.schedule();
    };
    // Laid out again when the window comes back to the front (the file may
    // have been saved meanwhile); an unchanged document answers the same key,
    // so drawn pages are kept.
    const again = () => {
      if (document.visibilityState !== "visible" || this.tooComplexAt === this.changes) return;
      void this.load();
    };
    fragment.observeDeep(onChange);
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    this.stopRunning = () => {
      fragment.unobserveDeep(onChange);
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
    };
    void this.load();
  }

  private stop(): void {
    this.running = false;
    this.stopRunning?.();
    this.stopRunning = null;
    this.clearTimer();
  }

  private dispose(): void {
    this.disposed = true;
    this.stop();
    this.forgetDrawn();
    this.pages = null;
    this.lastGood = null;
    const held = sessions.get(this.documentId);
    if (held === this) sessions.delete(this.documentId);
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    const fast = [...this.needs.values()].includes("fast");
    this.loadIn(fast && !this.slow ? DEBOUNCE_MS : SLOW_DEBOUNCE_MS);
  }

  /** The one way a load is timed: a timer set while a request was in flight is replaced, never lost. */
  private loadIn(ms: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => void this.load(), ms);
  }

  private forgetDrawn(from = 0): void {
    const keep: Record<number, DrawnPage> = {};
    for (const [n, d] of Object.entries(this.drawn)) {
      if (Number(n) < from) keep[Number(n)] = d;
      else URL.revokeObjectURL(d.url);
    }
    this.drawn = keep;
  }

  private isShown(n: number): boolean {
    for (const set of this.visible.values()) if (set.has(n)) return true;
    return false;
  }

  private async fetchLayout(): Promise<void> {
    this.clearTimer();
    const since = this.changes;
    const run = this.run;
    const started = performance.now();
    this.loading = this.pages === null;
    const answer = await fetchPmdPages(this.documentId, Y.encodeStateVector(this.ydoc));
    // Dropped when stopped meanwhile, even if started again: `start` asked for another.
    if (this.disposed || !this.running || run !== this.run) return;
    if (answer.ok && "behind" in answer) return this.retryBehind();
    this.behindTries = 0;
    this.loading = false;
    this.slow = performance.now() - started > SLOW_MS;
    this.tooComplexAt = !answer.ok && answer.refusal === "too-complex" ? since : null;
    if (!answer.ok) return this.refused(answer.refusal);
    this.unavailableTries = 0;
    this.refusal = null;
    this.confirmed = true;
    this.stale = this.changes !== since;
    this.adopt(answer.pages);
    // Every page on screen that this layout has not drawn yet, including one
    // refused as stale just before a reload that answered the same key.
    const shown = new Set<number>();
    for (const set of this.visible.values()) for (const n of set) shown.add(n);
    for (const n of shown) if (this.drawn[n]?.key !== answer.pages.key) void this.draw(n);
    if (this.stale) this.schedule();
  }

  /** Take `next` as the pages, dropping the pictures it leaves no page for. */
  private adopt(next: PmdPages): void {
    const changed = this.pages?.key !== next.key;
    this.lastGood = this.goodToKeep(next);
    this.pages = next;
    if (!changed) return;
    syncFacesFor(this.documentId, next.key, () => !this.disposed);
    if (!this.lastGood) this.forgetDrawn(next.pages);
    this.asked.clear();
  }

  /**
   * What `lastGood` is after `next`: the pages shown before a problem in the
   * text left none, if any of them was drawn (an old layout's pages can no
   * longer be fetched). Every other answer ends it.
   */
  private goodToKeep(next: PmdPages): PmdPages | null {
    const broken = next.pages === 0 && !next.unmerged && next.problems.some((p) => !p.warning);
    if (!broken || Object.keys(this.drawn).length === 0) return null;
    return this.lastGood ?? (this.pages && this.pages.pages > 0 ? this.pages : null);
  }

  /**
   * A refused layout. "unavailable" may pass (a worker restart, a server
   * restart): the pages drawn so far stay up and it is asked again, waiting
   * longer each time. The file's own refusal clears them until the next change.
   */
  private refused(refusal: PmdPagesRefusal): void {
    this.refusal = refusal;
    if (refusal === "unavailable") {
      const wait = Math.min(UNAVAILABLE_RETRY_MAX_MS, 1_000 * 2 ** this.unavailableTries++);
      this.loadIn(wait);
      return;
    }
    this.forgetDrawn();
    this.asked.clear();
    this.pages = null;
    this.lastGood = null;
  }

  /**
   * The server has not caught up with the editor: retry quickly, then (the
   * connection may be down) every few seconds, so the view never waits on
   * "Laying out" for good.
   */
  private retryBehind(): void {
    const quick = ++this.behindTries <= MAX_BEHIND;
    if (!quick) {
      this.behindTries = 0;
      this.loading = false;
    }
    this.loadIn(quick ? 250 : BEHIND_RETRY_MS);
  }

  private async draw(n: number): Promise<void> {
    const pages = this.pages;
    if (this.disposed || !pages || n >= pages.pages || this.asked.has(n)) return;
    this.asked.add(n);
    const key = pages.key;
    const page = await fetchPmdPage(this.documentId, key, n);
    if (page === "stale") {
      this.asked.delete(n);
      // One reload per layout: a key refused again after it is left blank
      // until the next change, rather than asked for in a loop.
      if (!this.disposed && this.pages?.key === key && this.staleReload !== key) {
        this.staleReload = key;
        void this.load();
      }
      return;
    }
    if (page === null) {
      this.asked.delete(n);
      return;
    }
    if (this.disposed || this.pages?.key !== key) {
      URL.revokeObjectURL(page.url);
      return;
    }
    const was = this.drawn[n];
    if (was) URL.revokeObjectURL(was.url);
    this.drawn = { ...this.drawn, [n]: { url: page.url, key, hits: page.hits } };
    this.evict();
  }

  /** Past `MAX_KEPT` drawn pages, drop the least recently shown that no viewer shows now. */
  private evict(): void {
    const all = Object.keys(this.drawn).map(Number);
    if (all.length <= MAX_KEPT) return;
    const spare = all
      .filter((n) => !this.isShown(n))
      .sort((a, b) => (this.lastSeen.get(a) ?? 0) - (this.lastSeen.get(b) ?? 0));
    const drop = new Set(spare.slice(0, all.length - MAX_KEPT));
    if (drop.size === 0) return;
    const keep: Record<number, DrawnPage> = {};
    for (const [k, d] of Object.entries(this.drawn)) {
      const n = Number(k);
      if (drop.has(n)) {
        URL.revokeObjectURL(d.url);
        this.asked.delete(n);
      } else keep[n] = d;
    }
    this.drawn = keep;
  }
}

const sessions = new Map<string, PmdPagesSession>();

/**
 * The session for `documentId`'s pages, attached for one viewer. A new Y.Doc
 * for the same document (a reload or a reconnect) starts a new session; the
 * old one lives on until its own viewers detach.
 */
export function attachPmdPages(
  documentId: string,
  ydoc: Y.Doc,
): { session: PmdPagesSession; viewer: symbol } {
  return untrack(() => {
    let session = sessions.get(documentId);
    if (!session || session.ydoc !== ydoc) {
      session = new PmdPagesSession(documentId, ydoc);
      sessions.set(documentId, session);
    }
    return { session, viewer: session.attach() };
  });
}
