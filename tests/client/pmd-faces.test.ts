/**
 * A `.pmd`'s faces in Tandem's window (ADR-063 rule 5): loaded only with
 * `new FontFace(family, bytes)`, counted once across documents against the
 * 64 MB cap, and removed when no open document holds them.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquirePmdFaces,
  facesOffered,
  familyFor,
  holdsFaceSet,
  MAX_HELD_BYTES,
  releaseAllPmdFaces,
  releasePmdFaces,
  syncPmdFaces,
  windowEngine,
} from "../../src/client/utils/pmd-faces.js";

const added = new Set<StubFace>();
let gate: Promise<void> | null = null;

class StubFace {
  constructor(
    readonly family: string,
    readonly source: unknown,
  ) {
    if (typeof source === "string") throw new Error("a string source");
  }
  async load() {
    if (gate) await gate;
    return this;
  }
}

beforeEach(() => {
  vi.stubGlobal("FontFace", StubFace);
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: {
      add: (f: StubFace) => added.add(f),
      delete: (f: StubFace) => added.delete(f),
    },
  });
});
afterEach(() => {
  releaseAllPmdFaces();
  added.clear();
  gate = null;
  vi.unstubAllGlobals();
});

const fam = (n: number) => `pmd-${n.toString(16).padStart(59, "0")}`;
const bytes = (n: number, size = 16) => new Uint8Array(size).fill(n);
const families = () => [...added].map((f) => f.family).sort();

describe("acquirePmdFaces", () => {
  it("loads a face two documents share once, and removes it with the last", async () => {
    const faces = [{ family: fam(1), bytes: bytes(1) }];
    expect(await acquirePmdFaces("a", "s1", { body: fam(1) }, faces)).toBe(true);
    expect(await acquirePmdFaces("b", "s1", { text: fam(1) }, faces)).toBe(true);
    expect(added.size).toBe(1);
    expect(familyFor("b", "text")).toBe(fam(1));
    expect(holdsFaceSet("a", "s1")).toBe(true);
    releasePmdFaces("a");
    expect(families()).toEqual([fam(1)]);
    releasePmdFaces("b");
    expect(added.size).toBe(0);
  });

  it("replaces a document's set, dropping the faces only it held", async () => {
    await acquirePmdFaces("a", "s1", { x: fam(1) }, [{ family: fam(1), bytes: bytes(1) }]);
    await acquirePmdFaces("a", "s2", { x: fam(2) }, [{ family: fam(2), bytes: bytes(2) }]);
    expect(families()).toEqual([fam(2)]);
    expect(holdsFaceSet("a", "s1")).toBe(false);
  });

  it("refuses a bad family name, an unnamed family, and a known family with other bytes", async () => {
    expect(
      await acquirePmdFaces("a", "s", { x: "Arial" }, [{ family: "Arial", bytes: bytes(1) }]),
    ).toBe(false);
    expect(
      await acquirePmdFaces("a", "s", { x: fam(9) }, [{ family: fam(1), bytes: bytes(1) }]),
    ).toBe(false);
    await acquirePmdFaces("a", "s", { x: fam(1) }, [{ family: fam(1), bytes: bytes(1) }]);
    expect(
      await acquirePmdFaces("b", "s", { x: fam(1) }, [{ family: fam(1), bytes: bytes(2) }]),
    ).toBe(false);
    expect(familyFor("b", "x")).toBeNull();
    expect(families()).toEqual([fam(1)]);
  });

  it("holds the cap across documents, counting a shared face once", async () => {
    const half = MAX_HELD_BYTES / 2;
    const big = (n: number) => [{ family: fam(n), bytes: bytes(n, half) }];
    expect(await acquirePmdFaces("a", "s", { x: fam(1) }, big(1))).toBe(true);
    expect(await acquirePmdFaces("b", "s", { x: fam(1) }, big(1))).toBe(true);
    expect(await acquirePmdFaces("c", "s", { x: fam(2) }, big(2))).toBe(true);
    expect(await acquirePmdFaces("d", "s", { x: fam(3) }, big(3))).toBe(false);
    releasePmdFaces("c");
    expect(await acquirePmdFaces("d", "s", { x: fam(3) }, big(3))).toBe(true);
  });

  it("reserves bytes before waiting, so two loads cannot both pass the cap", async () => {
    const big = (n: number) => [{ family: fam(n), bytes: bytes(n, MAX_HELD_BYTES * 0.6) }];
    const [a, b] = await Promise.all([
      acquirePmdFaces("a", "s", { x: fam(1) }, big(1)),
      acquirePmdFaces("b", "s", { x: fam(2) }, big(2)),
    ]);
    expect([a, b].sort()).toEqual([false, true]);
    expect(added.size).toBe(1);
  });

  it("adds nothing for a document closed while its face loads", async () => {
    let open = () => {};
    gate = new Promise((r) => {
      open = r;
    });
    const loading = acquirePmdFaces("a", "s", { x: fam(1) }, [{ family: fam(1), bytes: bytes(1) }]);
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    releasePmdFaces("a");
    open();
    expect(await loading).toBe(false);
    expect(added.size).toBe(0);
  });

  it("hands the bytes to FontFace, never a string", async () => {
    await acquirePmdFaces("a", "s", { x: fam(1) }, [{ family: fam(1), bytes: bytes(1) }]);
    const [face] = [...added];
    expect(face.source).toBeInstanceOf(Uint8Array);
  });

  it("reads no inherited key as an asset's family", async () => {
    await acquirePmdFaces("a", "s", { x: fam(1) }, [{ family: fam(1), bytes: bytes(1) }]);
    expect(familyFor("a", "constructor")).toBeNull();
    expect(familyFor("a", "x")).toBe(fam(1));
  });

  it("holds no set while it is still loading", async () => {
    let open = () => {};
    gate = new Promise((r) => {
      open = r;
    });
    const loading = acquirePmdFaces("a", "s", { x: fam(1) }, [{ family: fam(1), bytes: bytes(1) }]);
    expect(holdsFaceSet("a", "s")).toBe(false);
    open();
    expect(await loading).toBe(true);
    expect(holdsFaceSet("a", "s")).toBe(true);
  });

  it("refuses a held family arriving at another size", async () => {
    await acquirePmdFaces("a", "s", { x: fam(1) }, [{ family: fam(1), bytes: bytes(1, 16) }]);
    expect(
      await acquirePmdFaces("b", "s", { x: fam(1) }, [{ family: fam(1), bytes: bytes(1, 32) }]),
    ).toBe(false);
  });
});

describe("syncPmdFaces", () => {
  it("loads nothing for a document closed while its answer was on the way", async () => {
    let answer = (_: Response) => {};
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((r) => {
          answer = r;
        }),
    );
    const body = {
      faceSet: "f".repeat(64),
      families: { x: fam(1) },
      faces: [{ family: fam(1), data: btoa("abcd") }],
    };
    const syncing = syncPmdFaces("a", "k");
    await Promise.resolve();
    releasePmdFaces("a");
    answer(new Response(JSON.stringify(body), { status: 200 }));
    expect(await syncing).toBe("stale");
    expect(added.size).toBe(0);
    // Open again: this time it loads.
    const again = syncPmdFaces("a", "k");
    await Promise.resolve();
    answer(new Response(JSON.stringify(body), { status: 200 }));
    expect(await again).toBe("loaded");
    expect(familyFor("a", "x")).toBe(fam(1));
  });

  it("drops an older layout's answer that arrives after a newer one", async () => {
    const answers: ((r: Response) => void)[] = [];
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((r) => {
          answers.push(r);
        }),
    );
    const set = (n: number) => ({
      faceSet: String(n).repeat(64),
      families: { x: fam(n) },
      faces: [{ family: fam(n), data: btoa(`face${n}`) }],
    });
    const older = syncPmdFaces("a", "k1");
    const newer = syncPmdFaces("a", "k2");
    await Promise.resolve();
    answers[1](new Response(JSON.stringify(set(2))));
    expect(await newer).toBe("loaded");
    answers[0](new Response(JSON.stringify(set(1))));
    expect(await older).toBe("stale");
    expect(familyFor("a", "x")).toBe(fam(2));
  });

  it("answers a face that is not base64 as unavailable, without throwing", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            faceSet: "f".repeat(64),
            families: { x: fam(1) },
            faces: [{ family: fam(1), data: "!!" }],
          }),
        ),
    );
    expect(await syncPmdFaces("a", "k")).toBe("unavailable");
  });

  it("waits for the set still loading when the server names it again", async () => {
    let open = () => {};
    gate = new Promise((r) => {
      open = r;
    });
    const body = {
      faceSet: "f".repeat(64),
      families: { x: fam(1) },
      faces: [{ family: fam(1), data: btoa("abcd") }],
    };
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(url);
      return new Response(
        JSON.stringify(url.includes("have=") ? { faceSet: body.faceSet, same: true } : body),
      );
    });
    const first = syncPmdFaces("a", "k1");
    await new Promise((r) => setTimeout(r, 0));
    const second = syncPmdFaces("a", "k2");
    await new Promise((r) => setTimeout(r, 0));
    open();
    expect(await second).toBe("loaded");
    // The first sync's own load is the one both waited for.
    expect(await first).toBe("loaded");
    expect(asked).toHaveLength(2);
    expect(holdsFaceSet("a", body.faceSet)).toBe(true);
  });

  it("drops a document's older set when the server refuses its new one", async () => {
    await acquirePmdFaces("a", "s", { x: fam(1) }, [{ family: fam(1), bytes: bytes(1) }]);
    vi.stubGlobal(
      "fetch",
      async () => new Response(JSON.stringify({ refused: { reason: "cff" } })),
    );
    expect(await syncPmdFaces("a", "k")).toBe("refused");
    expect(familyFor("a", "x")).toBeNull();
    expect(added.size).toBe(0);
  });

  it("sends a set the server refused as have, so the next layout is told same", async () => {
    const set = "c".repeat(64);
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(url);
      return new Response(
        JSON.stringify(
          url.includes(`have=${set}`)
            ? { faceSet: set, same: true }
            : { faceSet: set, refused: { reason: "cff" } },
        ),
      );
    });
    expect(await syncPmdFaces("a", "k1")).toBe("refused");
    expect(await syncPmdFaces("a", "k2")).toBe("refused");
    expect(asked[1]).toContain(`have=${set}`);
    expect(asked).toHaveLength(2);
  });

  it("does not fetch again a set the window turned down, until a close frees room", async () => {
    const big = {
      faceSet: "b".repeat(64),
      families: { x: fam(7) },
      faces: [{ family: fam(7), data: btoa("x".repeat(64)) }],
    };
    // Fill the cap with another document, so this set is turned down.
    await acquirePmdFaces("other", "s", { x: fam(1) }, [
      { family: fam(1), bytes: bytes(1, MAX_HELD_BYTES) },
    ]);
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(url);
      return new Response(
        JSON.stringify(url.includes("have=") ? { faceSet: big.faceSet, same: true } : big),
      );
    });
    expect(await syncPmdFaces("a", "k1")).toBe("refused");
    expect(await syncPmdFaces("a", "k2")).toBe("refused");
    expect(asked).toHaveLength(2); // the second asked with have= and was told same
    releasePmdFaces("other");
    expect(await syncPmdFaces("a", "k3")).toBe("loaded");
  });

  it("stops at once for a session that no longer shows the document", async () => {
    let answer = (_: Response) => {};
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((r) => {
          answer = r;
        }),
    );
    let shown = true;
    const syncing = syncPmdFaces("a", "k", () => shown);
    await Promise.resolve();
    shown = false;
    answer(
      new Response(
        JSON.stringify({
          faceSet: "f".repeat(64),
          families: { x: fam(1) },
          faces: [{ family: fam(1), data: btoa("abcd") }],
        }),
      ),
    );
    expect(await syncing).toBe("stale");
    expect(added.size).toBe(0);
  });

  it("keeps a face the new set shares with the old one loaded, untouched", async () => {
    const a = { family: fam(1), bytes: bytes(1) };
    await acquirePmdFaces("a", "s1", { x: fam(1), y: fam(2) }, [
      a,
      { family: fam(2), bytes: bytes(2) },
    ]);
    const before = [...added].find((f) => f.family === fam(1));
    await acquirePmdFaces("a", "s2", { x: fam(1), z: fam(3) }, [
      a,
      { family: fam(3), bytes: bytes(3) },
    ]);
    expect(families()).toEqual([fam(1), fam(3)]);
    expect([...added].find((f) => f.family === fam(1))).toBe(before);
  });

  it("tells a sync overtaken mid-load apart from a refusal", async () => {
    let open = () => {};
    gate = new Promise((r) => {
      open = r;
    });
    const set = (n: number) => ({
      faceSet: String(n).repeat(64),
      families: { x: fam(n) },
      faces: [{ family: fam(n), data: btoa(`f${n}`) }],
    });
    let n = 0;
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(set(++n))));
    const first = syncPmdFaces("a", "k1");
    await new Promise((r) => setTimeout(r, 0));
    const second = syncPmdFaces("a", "k2");
    await new Promise((r) => setTimeout(r, 0));
    open();
    expect(await first).toBe("stale");
    expect(await second).toBe("loaded");
  });
});

describe("windowEngine", () => {
  const ua = {
    edge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
    chrome:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    safari:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
    wkwebview:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    gtk: "Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
    firefox: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:133.0) Gecko/20100101 Firefox/133.0",
  };
  it("names Edge before Chromium, from brands or the user agent", () => {
    const brands = (...b: string[]) => ({ brands: b.map((brand) => ({ brand })) });
    expect(
      windowEngine({
        userAgent: ua.edge,
        userAgentData: brands("Chromium", "Microsoft Edge", "Not?A_Brand"),
      }),
    ).toBe("msedge");
    expect(
      windowEngine({
        userAgent: ua.edge,
        userAgentData: brands("Chromium", "Microsoft Edge WebView2"),
      }),
    ).toBe("msedge");
    expect(
      windowEngine({ userAgent: ua.chrome, userAgentData: brands("Chromium", "Google Chrome") }),
    ).toBe("chromium");
    expect(windowEngine({ userAgent: ua.edge })).toBe("msedge");
    expect(windowEngine({ userAgent: ua.chrome })).toBe("chromium");
  });
  it("names Apple's WebKit only, never WebKitGTK or Firefox", () => {
    expect(windowEngine({ userAgent: ua.safari })).toBe("webkit");
    expect(windowEngine({ userAgent: ua.wkwebview })).toBe("webkit");
    expect(windowEngine({ userAgent: ua.gtk })).toBeNull();
    expect(windowEngine({ userAgent: ua.firefox })).toBeNull();
  });
  it("offers faces only for an engine whose flag is on", () => {
    const off = { chromium: false, msedge: false, webkit: false };
    expect(facesOffered(off, "msedge")).toBe(false);
    expect(facesOffered({ ...off, msedge: true }, "msedge")).toBe(true);
    expect(facesOffered({ ...off, msedge: true }, null)).toBe(false);
    expect(facesOffered()).toBe(false);
  });
});

describe("the client loads a file's faces one way only", () => {
  const root = path.resolve(import.meta.dirname, "../../src/client");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|js|svelte|css)$/.test(name)) files.push(p);
    }
  };
  walk(root);
  const rel = (p: string) => path.relative(root, p).replace(/\\/g, "/");
  // Code only: a comment may name what the code must not do.
  const code = (p: string) =>
    readFileSync(p, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("constructs FontFace in pmd-faces.ts alone, from bytes", () => {
    const makers = files.filter((f) => /new\s+FontFace\s*\(/.test(code(f)));
    expect(makers.map(rel)).toEqual(["utils/pmd-faces.ts"]);
    const calls = code(path.join(root, "utils/pmd-faces.ts")).match(/new\s+FontFace\s*\([^)]*\)/g);
    expect(calls).toEqual(["new FontFace(f.family, f.bytes as BufferSource)"]);
  });

  it("declares no @font-face and no data: or blob: font", () => {
    for (const f of files) {
      const text = code(f);
      expect(/@font-face/.test(text), rel(f)).toBe(false);
      expect(/url\(\s*["']?(data|blob):[^)]*font/i.test(text), rel(f)).toBe(false);
      expect(/data:font\/|data:application\/(x-)?font/i.test(text), rel(f)).toBe(false);
    }
  });
});
