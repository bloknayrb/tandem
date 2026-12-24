import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FETCH_TIMEOUT_MS,
  type ImageLookup,
  MAX_FETCHES,
  NOTIFY_MS,
  PmdAssetStore,
  RETRY_MS,
} from "../../src/client/utils/pmd-assets";
import type { PmdAsset } from "../../src/shared/pmd/view-data";

/**
 * pmd-render PR C: the editor's per-document image store. Each image is
 * fetched once per version, only when drawn, and every blob URL it made is
 * revoked once its image leaves the manifest or the store goes.
 */

const logo: PmdAsset = { id: "logo", type: "image/png", w: 4, h: 2, v: "a".repeat(16) };
/** Past the store's redraw batching window. */
const flush = () => new Promise((r) => setTimeout(r, NOTIFY_MS + 10));

let made = 0;
const revoked: string[] = [];
beforeEach(() => {
  made = 0;
  revoked.length = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:test/${++made}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((u) => void revoked.push(u));
});
afterEach(() => vi.restoreAllMocks());

function okFetch() {
  return vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(new Uint8Array([1, 2, 3])),
  );
}

describe("PmdAssetStore", () => {
  it("fetches an image once when it is first drawn, then hands out its URL and size", async () => {
    const f = okFetch();
    const changes: ImageLookup[] = [];
    const store = new PmdAssetStore("doc 1", (l) => changes.push(l), f as never);
    expect(store.lookup().get("logo")).toBeUndefined();
    store.setManifest([logo]);
    expect(f).not.toHaveBeenCalled();
    expect(store.lookup().get("logo")).toEqual({ state: "pending" });
    expect(store.lookup().get("logo")).toEqual({ state: "pending" });
    // Not a fixed wait: under load the fetch can outlast `flush`'s margin.
    await vi.waitFor(() => expect(changes).not.toHaveLength(0));
    await flush();
    expect(changes, "one redraw per batch").toHaveLength(1);
    expect(f).toHaveBeenCalledTimes(1);
    expect(String(f.mock.calls[0][0])).toMatch(
      /\/api\/pmd\/asset\?documentId=doc%201&id=logo&v=a{16}$/,
    );
    expect(changes[0].get("logo")).toEqual({ state: "url", url: "blob:test/1", w: 4, h: 2 });
    expect(store.lookup()).toBe(changes[0]);
    store.setManifest([logo]);
    expect(store.lookup().get("logo")).toEqual({ state: "url", url: "blob:test/1", w: 4, h: 2 });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("builds the Blob with its own type, not the response's", async () => {
    let seen = "";
    vi.mocked(URL.createObjectURL).mockImplementation((b) => {
      seen = (b as Blob).type;
      return "blob:x";
    });
    const f = vi.fn(async () => new Response("x", { headers: { "content-type": "text/html" } }));
    const store = new PmdAssetStore("d", () => undefined, f as never);
    store.setManifest([logo]);
    store.lookup().get("logo");
    await flush();
    expect(seen).toBe("image/png");
  });

  it("marks a failed fetch failed and does not try again", async () => {
    const f = vi.fn(async () => new Response("", { status: 404 }));
    const store = new PmdAssetStore("d", () => undefined, f as never);
    store.setManifest([logo]);
    store.lookup().get("logo");
    await flush();
    expect(store.lookup().get("logo")).toEqual({ state: "failed" });
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("tries a busy or unreachable fetch again, twice, then fails", async () => {
    vi.useFakeTimers();
    try {
      const f = vi
        .fn()
        .mockRejectedValueOnce(new TypeError("network"))
        .mockResolvedValueOnce(new Response("", { status: 503 }))
        .mockResolvedValueOnce(new Response(new Uint8Array([1])));
      const store = new PmdAssetStore("d", () => undefined, f as never);
      store.setManifest([logo]);
      store.lookup().get("logo");
      await vi.advanceTimersByTimeAsync(RETRY_MS[0] + RETRY_MS[1] + NOTIFY_MS);
      expect(f).toHaveBeenCalledTimes(3);
      expect(store.lookup().get("logo")).toMatchObject({ state: "url" });
      const g = vi.fn(async () => new Response("", { status: 503 }));
      const other = new PmdAssetStore("d", () => undefined, g as never);
      other.setManifest([logo]);
      other.lookup().get("logo");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(g).toHaveBeenCalledTimes(3);
      expect(other.lookup().get("logo")).toEqual({ state: "failed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on a fetch that never answers, and tries again", async () => {
    vi.useFakeTimers();
    try {
      const f = vi
        .fn()
        .mockImplementationOnce(
          (_u: unknown, init?: RequestInit) =>
            new Promise((_r, reject) =>
              init?.signal?.addEventListener("abort", () =>
                reject(new DOMException("aborted", "AbortError")),
              ),
            ),
        )
        .mockResolvedValueOnce(new Response(new Uint8Array([1])));
      const store = new PmdAssetStore("d", () => undefined, f as never);
      store.setManifest([logo]);
      store.lookup().get("logo");
      await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS + RETRY_MS[0] + NOTIFY_MS);
      expect(f).toHaveBeenCalledTimes(2);
      expect(store.lookup().get("logo")).toMatchObject({ state: "url" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("tries a failed image again at the next manifest, a 404 included, but never retries a 404 on its own", async () => {
    vi.useFakeTimers();
    try {
      const f = vi.fn();
      const store = new PmdAssetStore("d", () => undefined, f as never);
      store.setManifest([logo, { ...logo, id: "gone" }]);
      f.mockImplementation(async (url: string) =>
        url.includes("id=gone")
          ? new Response("", { status: 404 })
          : Promise.reject(new TypeError("network")),
      );
      store.lookup().get("logo");
      store.lookup().get("gone");
      await vi.advanceTimersByTimeAsync(RETRY_MS[0] + RETRY_MS[1] + NOTIFY_MS);
      expect(store.lookup().get("logo")).toEqual({ state: "failed" });
      expect(store.lookup().get("gone")).toEqual({ state: "failed" });
      const goneCalls = () => f.mock.calls.filter(([u]) => String(u).includes("id=gone")).length;
      expect(goneCalls()).toBe(1);
      // The file came back (a delete-and-rewrite save): the same version draws now.
      const before = f.mock.calls.length;
      f.mockImplementation(async () => new Response(new Uint8Array([1])));
      store.setManifest([logo, { ...logo, id: "gone" }]);
      expect(store.lookup().get("logo")).toEqual({ state: "pending" });
      expect(store.lookup().get("gone")).toEqual({ state: "pending" });
      await vi.advanceTimersByTimeAsync(NOTIFY_MS);
      expect(f.mock.calls.length).toBe(before + 2);
      expect(store.lookup().get("logo")).toMatchObject({ state: "url" });
      expect(store.lookup().get("gone")).toMatchObject({ state: "url" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an image the browser could not decode failed until its version changes", async () => {
    const f = okFetch();
    const store = new PmdAssetStore("d", () => {}, f as never);
    store.setManifest([logo]);
    store.lookup().get("logo");
    await flush();
    store.lookup().broken("logo", "blob:test/other"); // a stale URL: ignored
    expect(store.lookup().get("logo")).toEqual({ state: "url", url: "blob:test/1", w: 4, h: 2 });
    const old = store.lookup();
    store.lookup().broken("logo", "blob:test/1");
    expect(revoked).toEqual(["blob:test/1"]);
    // The snapshot taken before never hands out the revoked URL.
    expect(old.get("logo")).toEqual({ state: "failed" });
    expect(store.lookup().get("logo")).toEqual({ state: "failed" });
    store.setManifest([logo]);
    store.lookup().get("logo");
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    store.setManifest([{ ...logo, v: "b".repeat(16) }]);
    store.lookup().get("logo");
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    store.destroy();
  });

  it("runs at most MAX_FETCHES fetches at once", async () => {
    const pending: (() => void)[] = [];
    let live = 0;
    let peak = 0;
    const f = vi.fn(
      () =>
        new Promise<Response>((r) => {
          live++;
          peak = Math.max(peak, live);
          pending.push(() => {
            live--;
            r(new Response(new Uint8Array([1])));
          });
        }),
    );
    const store = new PmdAssetStore("d", () => undefined, f as never);
    const ids = Array.from({ length: MAX_FETCHES + 4 }, (_, i) => `i${i}`);
    store.setManifest(ids.map((id) => ({ ...logo, id })));
    for (const id of ids) store.lookup().get(id);
    await flush();
    expect(f).toHaveBeenCalledTimes(MAX_FETCHES);
    while (pending.length) {
      pending.shift()?.();
      await flush();
    }
    expect(f).toHaveBeenCalledTimes(ids.length);
    expect(peak).toBe(MAX_FETCHES);
  });

  it("draws a burst of images once", async () => {
    const f = okFetch();
    const onChange = vi.fn();
    const store = new PmdAssetStore("d", onChange, f as never);
    store.setManifest([logo, { ...logo, id: "b" }, { ...logo, id: "c" }]);
    for (const id of ["logo", "b", "c"]) store.lookup().get(id);
    await flush();
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("revokes an image's URL when its version leaves the manifest, and fetches the new one", async () => {
    const f = okFetch();
    const store = new PmdAssetStore("d", () => undefined, f as never);
    store.setManifest([logo]);
    store.lookup().get("logo");
    await flush();
    store.setManifest([{ ...logo, v: "b".repeat(16) }]);
    expect(revoked).toEqual(["blob:test/1"]);
    expect(store.lookup().get("logo")).toEqual({ state: "pending" });
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    store.setManifest([]);
    expect(store.lookup().get("logo")).toBeUndefined();
    expect(revoked).toEqual(["blob:test/1", "blob:test/2"]);
  });

  it("clears a waiting retry's timer on destroy", async () => {
    vi.useFakeTimers();
    try {
      const f = vi.fn(async () => new Response("", { status: 503 }));
      const store = new PmdAssetStore("d", () => undefined, f as never);
      store.setManifest([logo]);
      store.lookup().get("logo");
      await vi.advanceTimersByTimeAsync(10);
      expect(f).toHaveBeenCalledTimes(1);
      store.destroy();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(RETRY_MS[0] + RETRY_MS[1]);
      expect(f).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a fetch in flight on destroy, and never keeps a URL made after it", async () => {
    let resolve: (r: Response) => void = () => undefined;
    const f = vi.fn(
      (_u: unknown, init?: RequestInit) =>
        new Promise<Response>((r) => {
          resolve = r;
          init?.signal?.addEventListener("abort", () => undefined);
        }),
    );
    const onChange = vi.fn();
    const store = new PmdAssetStore("d", onChange, f as never);
    store.setManifest([logo]);
    store.lookup().get("logo");
    await flush();
    const signal = (f.mock.calls[0][1] as RequestInit).signal as AbortSignal;
    store.destroy();
    expect(signal.aborted).toBe(true);
    resolve(new Response(new Uint8Array([1])));
    await flush();
    expect(made).toBe(0);
    expect(onChange).not.toHaveBeenCalled();
    expect(store.lookup().get("logo")).toBeUndefined();
  });

  it("revokes a URL made for an entry replaced while its bytes were read", async () => {
    let finish: () => void = () => undefined;
    const f = vi.fn(async () => {
      const res = new Response(new Uint8Array([1]));
      // The manifest changes between the response and its body.
      vi.spyOn(res, "arrayBuffer").mockImplementation(
        () => new Promise((r) => (finish = () => r(new ArrayBuffer(1)))),
      );
      return res;
    });
    const store = new PmdAssetStore("d", () => undefined, f as never);
    store.setManifest([logo]);
    store.lookup().get("logo");
    await flush();
    store.setManifest([]);
    finish();
    await flush();
    // Aborted: no URL is made at all.
    expect(made).toBe(0);
  });
});
