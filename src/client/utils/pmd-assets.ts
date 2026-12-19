import { API_PMD_ASSET } from "../../shared/api-paths.js";
import { PMD_IMAGE_TYPES, type PmdAsset } from "../../shared/pmd/view-data.js";
import { API_BASE } from "./fileUpload.js";

/**
 * The images of one open `.pmd`, as blob URLs the editor's `<img>` widgets
 * draw (pmd-render PR C). One store per document view.
 *
 * - Fetched when the editor first asks for it (`get`, which a decoration
 *   build does for every image use in the document, folded or off-screen
 *   too), once per asset version, and never again on a rebuild: an entry is
 *   pending, a URL, or failed. The server caps a document at 200 images.
 * - The view's manifest (`setManifest`) is the list of what may be fetched; an
 *   entry whose id or version left it is aborted or revoked.
 * - A result that lands after its entry went (manifest change, `destroy`) is
 *   revoked at once, never drawn.
 * - The Blob's type is the store's own, from `PMD_IMAGE_TYPES`, never the
 *   response's.
 *
 * - At most `MAX_FETCHES` run at once (the rest wait their turn), and a fetch
 *   that has not answered `FETCH_TIMEOUT_MS` after it starts is given up on.
 * - A busy server (503), a network error or a timeout is tried again twice, after 1 s
 *   and 3 s. A failed entry is dropped at the next `setManifest` (each view
 *   refetch, on focus) while the manifest still names it, so its next draw
 *   tries again: a 404 can pass too (a file saved by delete-and-rewrite).
 *   Only one whose bytes the browser could not decode (`broken`) stays failed
 *   until its version changes.
 *
 * `onChange` is called (after `NOTIFY_MS`, never during a draw) when entries
 * settle, so the editor draws again once for a burst of images, not per image.
 */
export type ImageState =
  | { state: "pending" }
  | { state: "url"; url: string; w: number; h: number }
  | { state: "failed" };

/** A read-only view of the store at one moment; a new one is made on every change. */
export interface ImageLookup {
  /** The image's state, starting its fetch if needed; undefined when it is not drawable. */
  get(id: string): ImageState | undefined;
  /** The browser could not decode the image at `url`: it stays failed until its version changes. */
  broken(id: string, url: string): void;
}

interface Entry {
  key: string;
  asset: PmdAsset;
  state: ImageState;
  abort: AbortController;
  /** The browser could not decode its bytes: not fetched again until its version changes. */
  undrawable?: boolean;
}

const keyOf = (a: PmdAsset) => `${a.id}\u0000${a.v}`;

/** Settles within this window are drawn together. */
export const NOTIFY_MS = 50;
/**
 * Fetches in flight at once: under the browser's six connections per host,
 * which the notification stream and the editor's own requests share.
 */
export const MAX_FETCHES = 4;
/** A fetch with no answer after this long counts as unreachable. */
export const FETCH_TIMEOUT_MS = 20_000;
/** Waits before the retries of a busy or unreachable fetch. */
export const RETRY_MS = [1000, 3000] as const;

/** Resolves after `ms`, or at once when `signal` aborts (its timer cleared). */
function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/** A fetch failure worth retrying: a busy server, or no answer at all. */
class Retryable extends Error {}

export class PmdAssetStore {
  private manifest = new Map<string, PmdAsset>();
  private entries = new Map<string, Entry>();
  private destroyed = false;
  private notifyQueued = false;
  private snapshot: ImageLookup;
  private running = 0;
  private waiting: (() => void)[] = [];

  constructor(
    private readonly documentId: string,
    private readonly onChange: (lookup: ImageLookup) => void,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {
    this.snapshot = this.makeSnapshot();
  }

  /** The current lookup; the same object until something changes. */
  lookup(): ImageLookup {
    return this.snapshot;
  }

  setManifest(assets: readonly PmdAsset[] | undefined): void {
    if (this.destroyed) return;
    this.manifest = new Map((assets ?? []).map((a) => [a.id, a]));
    let changed = false;
    for (const [id, e] of this.entries) {
      const now = this.manifest.get(id);
      if (now && keyOf(now) === e.key && !(e.state.state === "failed" && !e.undrawable)) continue;
      this.drop(id, e);
      changed = true;
    }
    if (changed) this.changed();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const [id, e] of this.entries) this.drop(id, e);
    this.manifest.clear();
  }

  private drop(id: string, e: Entry): void {
    e.abort.abort();
    if (e.state.state === "url") URL.revokeObjectURL(e.state.url);
    this.entries.delete(id);
  }

  private makeSnapshot(): ImageLookup {
    const states = new Map([...this.entries].map(([id, e]) => [id, e.state]));
    return {
      get: (id) => {
        if (this.destroyed) return undefined;
        const asset = this.manifest.get(id);
        if (!asset) return undefined;
        const known = states.get(id);
        // A URL revoked since this snapshot (broken, dropped) is never handed
        // out again: the live state, or pending until the next snapshot.
        if (known?.state === "url") {
          const live = this.entries.get(id);
          return live?.state === known ? known : (live?.state ?? { state: "pending" });
        }
        if (known) return known;
        const live = this.entries.get(id);
        if (live) return live.state;
        this.start(asset);
        return { state: "pending" };
      },
      broken: (id, url) => {
        const e = this.entries.get(id);
        if (this.destroyed || !e || e.state.state !== "url" || e.state.url !== url) return;
        URL.revokeObjectURL(url);
        e.state = { state: "failed" };
        e.undrawable = true;
        this.changed();
      },
    };
  }

  private start(asset: PmdAsset): void {
    const abort = new AbortController();
    const entry: Entry = { key: keyOf(asset), asset, state: { state: "pending" }, abort };
    this.entries.set(asset.id, entry);
    const url =
      `${API_BASE}${API_PMD_ASSET}?documentId=${encodeURIComponent(this.documentId)}` +
      `&id=${encodeURIComponent(asset.id)}&v=${encodeURIComponent(asset.v)}`;
    const type = PMD_IMAGE_TYPES.find((t) => t === asset.type);
    const settle = (state: ImageState) => {
      // Gone meanwhile (manifest change, destroy): nothing of it may stay.
      if (this.entries.get(asset.id) !== entry) {
        if (state.state === "url") URL.revokeObjectURL(state.url);
        return;
      }
      entry.state = state;
      this.changed();
    };
    const attempt = async (): Promise<Blob> => {
      await this.slot();
      try {
        return await this.fetchOnce(url, type as string, abort);
      } finally {
        this.release();
      }
    };
    void (async () => {
      for (let tries = 0; ; tries++) {
        try {
          if (!type) throw new Error("not an image type");
          const blob = await attempt();
          if (abort.signal.aborted) return;
          settle({ state: "url", url: URL.createObjectURL(blob), w: asset.w, h: asset.h });
          return;
        } catch (err) {
          if (abort.signal.aborted) return;
          if (!(err instanceof Retryable) || tries >= RETRY_MS.length) {
            settle({ state: "failed" });
            return;
          }
          await abortableWait(RETRY_MS[tries], abort.signal);
          if (abort.signal.aborted) return;
        }
      }
    })();
  }

  /** One try: its own deadline, from when it gets a slot. */
  private async fetchOnce(url: string, type: string, abort: AbortController): Promise<Blob> {
    // Dropped while it waited for a slot: nothing to fetch.
    if (abort.signal.aborted) throw new DOMException("aborted", "AbortError");
    // This try's own deadline, joined to the entry's abort by hand
    // (AbortSignal.any is missing from older WebKit).
    const ctl = new AbortController();
    const stop = () => ctl.abort();
    abort.signal.addEventListener("abort", stop);
    const timer = setTimeout(stop, FETCH_TIMEOUT_MS);
    try {
      let res: Response;
      try {
        res = await this.fetchImpl(url, { signal: ctl.signal });
      } catch (err) {
        throw abort.signal.aborted ? err : new Retryable("network");
      }
      if (res.status === 503) throw new Retryable("busy");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      try {
        return new Blob([await res.arrayBuffer()], { type });
      } catch (err) {
        throw abort.signal.aborted ? err : new Retryable("body");
      }
    } finally {
      clearTimeout(timer);
      abort.signal.removeEventListener("abort", stop);
    }
  }

  /** Wait for one of the `MAX_FETCHES` slots. */
  private async slot(): Promise<void> {
    if (this.running < MAX_FETCHES) {
      this.running++;
      return;
    }
    await new Promise<void>((r) => this.waiting.push(r));
  }

  /** Hand the slot to the next waiting fetch, or free it. */
  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.running--;
  }

  private changed(): void {
    this.snapshot = this.makeSnapshot();
    if (this.notifyQueued || this.destroyed) return;
    this.notifyQueued = true;
    setTimeout(() => {
      this.notifyQueued = false;
      if (!this.destroyed) this.onChange(this.snapshot);
    }, NOTIFY_MS);
  }
}
