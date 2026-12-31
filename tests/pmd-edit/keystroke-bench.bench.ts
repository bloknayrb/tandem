/**
 * The keystroke bench for page editing (PR 4.6, ADR-063 rule 7's 8 ms at 75
 * pages, the layout a keystroke causes counted). Not part of the 6b proof: it
 * prints the timings and asserts none, since machines differ; it asserts only
 * the count of layouts per key (below). Run it with
 *
 *   PMD_EDIT_BENCH=1 PMD_EDIT_LEG=msedge npx playwright test \
 *     -c tests/pmd-edit/playwright.config.ts --trace off
 *
 * Each key is typed in a block that has already stopped pairing (steady
 * typing), with two animation frames between keys, as a person types. A key's
 * window runs from its dispatch to the next key's dispatch.
 *
 * - ours: the plugin's own `pmd-pe-work` measures in the window, untraced;
 * - outside: Layout time in the window that no measure of ours covers, from a
 *   trace (both on the trace clock, as user-timing events);
 * - gate: ours + outside, the figure the 8 ms is judged on;
 * - text: the same keys typed in the Text view (the editor's own cost), and
 *   page-mode dispatch minus it, so work moved into ProseMirror's own update
 *   of our decorations cannot hide; both wall times run to the microtask
 *   after the dispatch, where the page pass runs.
 *
 * It fails when more than one key in five causes more than one Layout (ours,
 * PR 4.6): a second means a DOM write after our pass that someone else made
 * the browser lay out. One in five is allowed for a page drawing landing
 * mid-run, which also lays the document out.
 */
import { type CDPSession, expect, type Page, test } from "@playwright/test";
import { copyLongSample } from "./far-pages-helpers";
import { closeAll, enterMode, LEG, newMcp, openSample } from "./pmd-edit-helpers";

const KEYS = 20;
const RUNS = 3;

/** Types KEYS keys after two frames each; returns each key's dispatch time and wall time. */
async function typeKeys(page: Page, mode: boolean): Promise<{ at: number[]; wall: number[] }> {
  return page.evaluate(
    async ([keys, inMode]) => {
      // biome-ignore lint/suspicious/noExplicitAny: the Tiptap editor on its element
      const ed = (document.querySelector(".ProseMirror") as any).editor;
      const sel = inMode
        ? ".pmd-pe-on > p:is(.pmd-pe-flow, :has(.pmd-pe-brk))"
        : ".ProseMirror > p";
      const block = [...document.querySelectorAll(sel)][1];
      let at = ed.view.posAtDOM(block, 0) + 6;
      const frames = () =>
        new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      // Two warm-up keys: the first unpairs the block (the full path, once).
      for (let k = 0; k < 2; k++) {
        ed.view.dispatch(ed.state.tr.insertText("w", at++).scrollIntoView());
        await frames();
      }
      const times: number[] = [];
      const wall: number[] = [];
      for (let k = 0; k < keys; k++) {
        performance.mark("pmd-bench-key");
        const t0 = performance.now();
        times.push(t0);
        // As handleTextInput types: scrolled into view.
        ed.view.dispatch(ed.state.tr.insertText("x", at++).scrollIntoView());
        // The page pass runs in a microtask after the dispatch.
        await new Promise<void>((r) => queueMicrotask(r));
        wall.push(performance.now() - t0);
        await frames();
      }
      performance.mark("pmd-bench-key");
      times.push(performance.now());
      return { at: times, wall };
    },
    [KEYS, mode] as const,
  );
}

/** Our measures summed per key window, by time. */
async function oursPerKey(page: Page, at: number[]): Promise<number[]> {
  return page.evaluate((times) => {
    const out = times.slice(0, -1).map(() => 0);
    for (const m of performance.getEntriesByName("pmd-pe-work")) {
      const i = times.findIndex(
        (t, k) => k < times.length - 1 && m.startTime >= t && m.startTime < times[k + 1],
      );
      if (i >= 0) out[i] += m.duration;
    }
    return out;
  }, at);
}

interface TraceEvent {
  name: string;
  ph: string;
  ts: number;
  dur?: number;
  cat?: string;
  args?: { data?: unknown };
}

async function traced(cdp: CDPSession, run: () => Promise<unknown>): Promise<TraceEvent[]> {
  const events: TraceEvent[] = [];
  cdp.on("Tracing.dataCollected", (d) => events.push(...(d.value as unknown as TraceEvent[])));
  const done = new Promise<void>((r) => cdp.once("Tracing.tracingComplete", () => r()));
  await cdp.send("Tracing.start", {
    categories: "devtools.timeline,blink.user_timing",
    transferMode: "ReportEvents",
  });
  await run();
  await cdp.send("Tracing.end");
  await done;
  return events;
}

/** Per key window: [Layout outside our measures, Layout count, ours traced], all ms. */
function outsideOurs(events: TraceEvent[]): [number, number, number][] {
  const keys = events.filter((e) => e.name === "pmd-bench-key").map((e) => e.ts);
  // A measure is a begin/end pair of async user-timing events.
  const open = new Map<string, number>();
  const spans: [number, number][] = [];
  for (const e of events) {
    if (e.name !== "pmd-pe-work") continue;
    const id = JSON.stringify(
      (e as unknown as { id2?: unknown; id?: unknown }).id2 ?? (e as { id?: unknown }).id,
    );
    if (e.ph === "b") open.set(id, e.ts);
    else if (e.ph === "e" && open.has(id)) {
      spans.push([open.get(id) as number, e.ts]);
      open.delete(id);
    }
  }
  const layouts = events.filter((e) => e.name === "Layout" && e.ph === "X");
  const out: [number, number, number][] = [];
  for (let k = 0; k + 1 < keys.length; k++) {
    const [a, b] = [keys[k], keys[k + 1]];
    const mine = spans.filter(([s]) => s >= a && s < b);
    let outside = 0;
    let count = 0;
    for (const l of layouts) {
      if (l.ts < a || l.ts >= b) continue;
      count++;
      const end = l.ts + (l.dur ?? 0);
      let covered = 0;
      for (const [s, e] of mine) covered += Math.max(0, Math.min(e, end) - Math.max(s, l.ts));
      outside += (l.dur ?? 0) - covered;
    }
    const oursHere = mine.reduce((n, [s, e]) => n + (e - s), 0);
    out.push([outside / 1000, count, oursHere / 1000]);
  }
  return out;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, z) => a - z);
  return s[Math.floor(s.length / 2)] ?? 0;
};
const p90 = (xs: number[]) => {
  const s = [...xs].sort((a, z) => a - z);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.9))] ?? 0;
};
const f = (n: number) => n.toFixed(2);

test("keystroke bench at 75 pages", async ({ page, context }) => {
  test.setTimeout(600_000);
  test.skip(LEG !== "msedge", "the bench runs on the Edge leg");
  // A run by hand on a local Chromium: give its client hints Edge's brand,
  // as the leg's specs do.
  if (process.env.PMD_EDIT_BROWSER)
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "userAgentData", {
        value: { brands: [{ brand: "Microsoft Edge", version: "159" }] },
      });
    });
  const mcp = newMcp();
  await mcp.connect();
  const { file } = copyLongSample();
  try {
    await openSample(mcp, file);
    await page.goto("/");
    await enterMode(page);
    // Every page in the load window drawn, so no late sheet write lands in a key.
    await page.waitForTimeout(3000);
    const ours: number[] = [];
    const wall: number[] = [];
    for (let r = 0; r < RUNS; r++) {
      await page.evaluate(() => performance.clearMeasures("pmd-pe-work"));
      const keys = await typeKeys(page, true);
      ours.push(...(await oursPerKey(page, keys.at)));
      wall.push(...keys.wall);
      // Past the view's slow re-layout (2 s), so the next run starts settled.
      await page.waitForTimeout(6000);
    }
    const cdp = await context.newCDPSession(page);
    const events = await traced(cdp, () => typeKeys(page, true));
    const split = outsideOurs(events);
    const outside = split.map(([o]) => o);
    await page.waitForTimeout(6000);
    await page.getByTestId("pmd-view-switch-text").click();
    await page.waitForTimeout(3000);
    const text: number[] = [];
    for (let r = 0; r < RUNS; r++) text.push(...(await typeKeys(page, false)).wall);
    const gate = median(ours) + median(outside);
    const layoutsPerKey = split.map(([, c]) => c);
    console.log(
      [
        `BENCH ours median ${f(median(ours))} p90 ${f(p90(ours))} ms (untraced, ${ours.length} keys)`,
        `BENCH layout outside ours median ${f(median(outside))} ms; layouts per key ${split.map(([, c]) => c).join(" ")}`,
        `BENCH ours traced median ${f(median(split.map(([, , o]) => o)))} ms (tracing overhead gauge)`,
        `BENCH gate (ours + outside) ${f(gate)} ms, target < 8`,
        `BENCH dispatch median: page mode ${f(median(wall))}, Text view ${f(median(text))}, difference ${f(median(wall) - median(text))} ms`,
      ].join("\n"),
    );
    // Allow one key in five a second layout (a page drawing landing mid-run).
    expect(layoutsPerKey.filter((c) => c > 1).length).toBeLessThanOrEqual(KEYS / 5);
  } finally {
    await closeAll(mcp).catch(() => {});
    await mcp.close();
  }
});

/**
 * The longest task after typing pauses, while the view lays the document out
 * again and the pass measures it (PR 4.7, plan pr47: under 250 ms at 75
 * pages). Typed into `target`'s block: a heading of its own (asserted), and
 * a paragraph repeated in every one of the sample's 119 parts, whose copies
 * all stop pairing on the first key and pair again at the re-layout (the
 * worst case; reported only).
 */
async function relayoutTasks(page: Page, target: string): Promise<number[]> {
  await page.evaluate(() => {
    const w = window as unknown as {
      __benchTasks: [number, number][];
      __benchSeen?: PerformanceObserver;
    };
    w.__benchSeen?.disconnect();
    w.__benchTasks = [];
    w.__benchSeen = new PerformanceObserver((l) => {
      for (const e of l.getEntries()) w.__benchTasks.push([e.startTime, e.duration]);
    });
    w.__benchSeen.observe({ type: "longtask" });
  });
  await page.locator(target).click();
  await page.keyboard.press("End");
  await page.keyboard.type("abc def", { delay: 120 });
  const typed = await page.evaluate(() => performance.now());
  // The view asks for a layout 2 s after the last key; its answer and pass follow.
  await page.waitForTimeout(8000);
  return page.evaluate(
    (after) =>
      (window as unknown as { __benchTasks: [number, number][] }).__benchTasks
        .filter(([at]) => at > after)
        .map(([, d]) => Math.round(d)),
    typed,
  );
}

test("re-layout bench at 75 pages", async ({ page, context }) => {
  test.setTimeout(600_000);
  test.skip(LEG !== "msedge", "the bench runs on the Edge leg");
  if (process.env.PMD_EDIT_BROWSER)
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "userAgentData", {
        value: { brands: [{ brand: "Microsoft Edge", version: "159" }] },
      });
    });
  const mcp = newMcp();
  await mcp.connect();
  const { file } = copyLongSample();
  try {
    await openSample(mcp, file);
    await page.goto("/");
    await enterMode(page);
    await page.waitForTimeout(3000);
    const unique = await relayoutTasks(page, ".pmd-pe-on > h1:has(.pmd-pe-brk) >> nth=3");
    const repeated = await relayoutTasks(
      page,
      ".pmd-pe-on > p:is(.pmd-pe-flow, :has(.pmd-pe-brk)) >> nth=1",
    );
    const longest = (xs: number[]) => Math.max(0, ...xs);
    console.log(
      [
        `BENCH re-layout, own heading: longest task ${longest(unique)} ms (tasks ${unique.join(" ")}), target < 250`,
        `BENCH re-layout, paragraph in all 119 parts: longest task ${longest(repeated)} ms (tasks ${repeated.join(" ")})`,
      ].join("\n"),
    );
    expect(longest(unique)).toBeLessThan(250);
  } finally {
    await closeAll(mcp).catch(() => {});
    await mcp.close();
  }
});
