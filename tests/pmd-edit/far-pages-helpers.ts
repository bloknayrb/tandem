/**
 * Helpers for 6b's far-page tests (plan 4.4): the long sample, the layer's
 * page boxes, and holding page drawings back. Holding is done here, by
 * routing the window's own drawing requests, so the product carries no hook
 * for it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, type Page, type Route } from "@playwright/test";
import { readLongSample } from "../../scripts/pmd-fidelity/long-sample";
import { DRAWN_P } from "./pmd-edit-helpers";

/** A fresh copy of the long sample (built, not committed: about 500 KB). */
export function copyLongSample(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pmd-edit-long-"));
  const file = path.join(dir, "long.pmd");
  fs.writeFileSync(file, readLongSample());
  return { dir, file };
}

/** The applied layout's instance, as the plugin holds it, or null. */
export async function instanceOf(page: Page): Promise<number | null> {
  return page.evaluate(async () => {
    // biome-ignore lint/suspicious/noExplicitAny: a module Vite serves to the page
    const plugin: any = await import(
      /* @vite-ignore */ "/src/client/editor/pmd-page-edit/plugin.ts" as string
    );
    const dom = document.querySelector(".ProseMirror") as unknown as {
      // biome-ignore lint/suspicious/noExplicitAny: the Tiptap editor on its element
      editor?: any;
    } | null;
    const st = dom?.editor && plugin.pmdPageEditKey.getState(dom.editor.state);
    return st?.layout?.underlay?.images.instance ?? null;
  });
}

/** Scrolls page `n`'s box into view, its top at the top of the view. */
export async function scrollToPage(page: Page, n: number): Promise<void> {
  await page.evaluate((k) => {
    document
      .querySelector(`.pmd-pe-under > [data-pmd-page="${k}"]`)
      ?.scrollIntoView({ block: "start" });
  }, n);
}

/** Until every page in `pages` shows a drawing of the applied instance. */
export async function waitDrawn(page: Page, pages: number[], timeout = 30_000): Promise<void> {
  await expect
    .poll(
      async () => {
        const inst = await instanceOf(page);
        return page.evaluate(
          ([ks, i]) =>
            ks.filter((k) => {
              const img = document.querySelector<HTMLImageElement>(
                `.pmd-pe-under > [data-pmd-page="${k}"] > img`,
              );
              return !img || img.dataset.pmdInstance !== String(i);
            }),
          [pages, inst] as const,
        );
      },
      { timeout },
    )
    .toEqual([]);
}

/** Whether page `n`'s box shows a drawing. */
export async function drawn(page: Page, n: number): Promise<boolean> {
  return page.evaluate(
    (k) => !!document.querySelector(`.pmd-pe-under > [data-pmd-page="${k}"] > img`),
    n,
  );
}

/** Every shown drawing's instance. */
export async function shownInstances(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLImageElement>(".pmd-pe-under img")].map(
      (i) => i.dataset.pmdInstance ?? "",
    ),
  );
}

/**
 * The index, among paired-or-flowing, of the first paragraph whose top lies on
 * page `n`'s box and that holds `text`, or -1.
 */
export async function paragraphOnPage(page: Page, n: number, text: string): Promise<number> {
  return page.evaluate(
    ([k, t, sel]) => {
      const box = document.querySelector(`.pmd-pe-under > [data-pmd-page="${k}"]`);
      if (!box) return -1;
      const r = box.getBoundingClientRect();
      const all = [...document.querySelectorAll<HTMLElement>(sel)];
      return all.findIndex((p) => {
        const pr = p.getBoundingClientRect();
        return pr.top >= r.top && pr.bottom <= r.bottom && (p.textContent ?? "").includes(t);
      });
    },
    [n, text, DRAWN_P] as const,
  );
}

/** The page drawing requests' `n`, from a URL the window asked. */
function pageOf(url: string): number {
  return Number(new URL(url).searchParams.get("n"));
}

/**
 * Holds every drawing request for a page `held` accepts until `release`; the
 * rest pass. Both of the mode's drawing routes (a stripped page, a whole page).
 */
export async function holdDrawings(
  page: Page,
  held: (n: number) => boolean,
): Promise<{ release: () => Promise<void>; asked: number[] }> {
  const waiting: Route[] = [];
  const asked: number[] = [];
  let holding = true;
  const handler = async (route: Route) => {
    const n = pageOf(route.request().url());
    asked.push(n);
    if (holding && held(n)) waiting.push(route);
    else await route.continue();
  };
  await page.route(/\/api\/pmd\/(?:runs\/)?page\?/, handler);
  return {
    asked,
    release: async () => {
      holding = false;
      await page.unroute(/\/api\/pmd\/(?:runs\/)?page\?/, handler);
      // A request the window gave up on (released, or the layout replaced) is
      // already aborted; continuing it then throws, which is fine.
      for (const r of waiting.splice(0)) await r.continue().catch(() => {});
    },
  };
}

/** Counts the window's blob URLs, made and revoked (installed before load). */
export async function countBlobUrls(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __blobs: { made: Set<string>; revoked: Set<string> } };
    w.__blobs = { made: new Set(), revoked: new Set() };
    const make = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (o: Blob | MediaSource) => {
      const u = make(o);
      w.__blobs.made.add(u);
      return u;
    };
    URL.revokeObjectURL = (u: string) => {
      w.__blobs.revoked.add(u);
      revoke(u);
    };
  });
}

/** Blob URLs made and not revoked that no shown drawing uses. */
export async function leakedBlobUrls(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __blobs: { made: Set<string>; revoked: Set<string> } };
    const shown = new Set(
      [...document.querySelectorAll<HTMLImageElement>(".pmd-pe-under img")].map((i) => i.src),
    );
    return [...w.__blobs.made].filter((u) => !w.__blobs.revoked.has(u) && !shown.has(u));
  });
}

/**
 * Forgets the blob URLs made so far (the Pages view's own, and the mode's
 * first window), so `leakedBlobUrls` judges only what follows.
 */
export async function forgetBlobUrls(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __blobs: { made: Set<string>; revoked: Set<string> } };
    const shown = new Set(
      [...document.querySelectorAll<HTMLImageElement>(".pmd-pe-under img")].map((i) => i.src),
    );
    // The mode's shown drawings stay counted: their release must revoke them.
    for (const u of [...w.__blobs.made]) if (!shown.has(u)) w.__blobs.made.delete(u);
  });
}
