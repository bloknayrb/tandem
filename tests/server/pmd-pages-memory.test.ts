/**
 * What the pages worker's callers answer when it runs out of memory (#2870): a
 * whole-file job is `too-large`, which nothing asks again for, and the
 * long-lived worker's heap is watched only while it has a job.
 */
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";

class FakeWorker extends EventEmitter {
  stdout = { pipe: () => {}, unpipe: () => {} };
  stderr = this.stdout;
  watching = false;
  posted: { id: number; kind: string }[] = [];
  unref() {}
  async terminate() {
    return 1;
  }
  postMessage(m: { id: number; kind: string }) {
    this.posted.push(m);
    if (m.kind === "init" || m.kind === "drop") this.answer({});
  }
  answer(reply: object) {
    this.emit("message", { id: this.posted.at(-1)?.id, ok: true, ...reply });
  }
  outOfMemory() {
    this.emit("error", Object.assign(new Error("x"), { code: "ERR_WORKER_OUT_OF_MEMORY" }));
  }
}
let last: FakeWorker | undefined;
vi.mock(import("../../src/server/file-io/bounded-worker.js"), async (orig) => {
  const real = await orig();
  const startBoundedWorker = () => {
    const worker = new FakeWorker();
    last = worker;
    const watch = {
      start: () => void (worker.watching = true),
      stop: () => void (worker.watching = false),
    };
    watch.start();
    return { worker, watch };
  };
  return { ...real, startBoundedWorker } as never;
});

import { clearPmdFontsCache, rebuiltFonts } from "../../src/server/file-io/pmd-fonts.js";
import { drawPage, layOut, shutdownPmdPages } from "../../src/server/file-io/pmd-pages.js";
import { exportPmdPdf } from "../../src/server/file-io/pmd-pdf.js";
import { recordPmdLayout } from "../../src/server/file-io/pmd-record.js";

afterEach(async () => {
  await shutdownPmdPages();
  last = undefined;
});

/** The worker, once it holds a job of this kind. */
const posted = (kind: string): Promise<FakeWorker> =>
  vi.waitFor(
    () => {
      if (last?.posted.at(-1)?.kind !== kind) throw new Error(`no ${kind} job yet`);
      return last;
    },
    { timeout: 10_000 },
  );

it("a layout that ran out of memory in a new worker is the file's own failure", async () => {
  const job = expect(layOut("k", "x")).rejects.toMatchObject({ failure: "too-large" });
  (await posted("layout")).outOfMemory();
  await job;
});

it("a layout that ran out after another file's is asked again, in a new worker", async () => {
  const other = layOut("other", "x");
  const first = await posted("layout");
  first.answer({ laidOut: {} });
  await other;
  const job = expect(layOut("k", "x")).rejects.toMatchObject({ failure: "crashed" });
  await vi.waitFor(() => expect(first.posted).toHaveLength(3));
  first.outOfMemory();
  await job;
  const again = expect(layOut("k", "x")).rejects.toMatchObject({ failure: "too-large" });
  await vi.waitFor(() => expect(last).not.toBe(first));
  (await posted("layout")).outOfMemory();
  await again;
});

it("a page draw that ran out in a worker holding only that file is the file's own failure", async () => {
  const laid = layOut("k", "x");
  const w = await posted("layout");
  w.answer({ laidOut: {} });
  await laid;
  const job = expect(drawPage("k", 0)).rejects.toMatchObject({ failure: "too-large" });
  (await posted("page")).outOfMemory();
  await job;
});

it("a page draw that ran out may have been another file's heap, so it can be asked again", async () => {
  for (const [i, key] of ["other", "k"].entries()) {
    const laid = layOut(key, "x");
    await vi.waitFor(() => expect(last?.posted).toHaveLength(i + 2)); // `init` is the first.
    last?.answer({ laidOut: {} });
    await laid;
  }
  const job = expect(drawPage("k", 0)).rejects.toMatchObject({ failure: "crashed" });
  (await posted("page")).outOfMemory();
  await job;
});

it("the heap is watched during a job and not between jobs", async () => {
  const job = drawPage("k", 0);
  const w = await posted("page");
  expect(w.watching).toBe(true);
  w.answer({ svg: "<svg/>" });
  await job;
  expect(w.watching).toBe(false);
});

it("a PDF export or a recorded layout that ran out is too large", async () => {
  const pdf = exportPmdPdf("x", "{}");
  (await posted("pdf")).outOfMemory();
  expect(await pdf).toEqual({ ok: false, reason: "too-large" });
  const record = recordPmdLayout("x");
  (await posted("record")).outOfMemory();
  expect(await record).toEqual({ ok: false, reason: "too-large" });
});

it("fonts that ran out of memory are refused at once, not tried again", async () => {
  clearPmdFontsCache();
  const job = rebuiltFonts("set", []);
  await posted("fonts");
  last?.outOfMemory();
  expect(await job).toEqual({ ok: false, reason: "rebuild-error" });
  const spawned = last;
  expect(await rebuiltFonts("set", [])).toEqual({ ok: false, reason: "rebuild-error" });
  expect(last).toBe(spawned);
});
