/**
 * The .pmd fidelity check, 6a (ADR "Editing a .pmd on its laid-out pages",
 * rule 6): does a browser draw the engine's words where the engine put them?
 *
 *   npm run check:pmd-fidelity -- --leg chromium [--measure]
 *
 * For each sample (`SAMPLES`, in `tests/fixtures/pmd/` and `pmd-fidelity/`), at every desktop zoom step, once
 * as CSS zoom and once as a device pixel ratio, it draws every run the way the
 * editable page will and measures each word against the engine:
 * - start and baseline: within `startPt` of the record, or the step does
 *   not pass (ADR rule 7: editing is offered only at a step that passed);
 * - width (end minus start): within `a + 0.75 / (64 · z) + k · advance` pt of
 *   HarfBuzz's advance, where `a` and `k` are measured per leg and recorded in
 *   `scripts/pmd-fidelity/bounds.json` (empirical, not derived; the ADR keeps
 *   the figures). 0.75 / (64 · z) pt is one LayoutUnit at zoom z.
 * HarfBuzz is trusted for a face only if it agrees with the engine's own gaps
 * on every unjustified gap (`agreementPt`).
 *
 * It also fails when a sample's run or word count differs from its golden
 * count (by a raw line scan), when `readRuns` disagrees with that scan, when a
 * face fails to load or lacks a glyph it is asked for, when a leg measures no
 * words, when zoom 1 (the default) does not pass, and when a zoom step the
 * bounds file lists as passing fails.
 *
 * `--measure` is for a leg whose bounds are not recorded yet, or are being
 * re-measured. It skips everything that reads the bounds file: the width
 * bounds, the browser-version match, the check that the listed passing steps
 * still pass, and the failure for a leg with no bounds. A start or baseline
 * miss still takes its step out, and
 * zoom 1, counts, faces, glyphs and HarfBuzz agreement still fail, except that
 * zoom 1 need not pass where the whole-pixel probe (`advancesWholePixel`) finds
 * glyph advances rounded to whole pixels: the window refuses editing there
 * (ADR-063 rule 6), and a leg with bounds fails on it. `--dump <file>` writes
 * every word's width error for fitting them. Bounds are recorded by hand. HarfBuzz (`harfbuzzjs`) is installed by the CI job only;
 * `PMD_FIDELITY_HARFBUZZ` names its directory when it is not resolvable.
 *
 * This measures layout, not raster: `Range` and `getBoundingClientRect` give
 * layout positions.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type Browser, chromium, webkit } from "@playwright/test";
import {
  GOLDEN_PATH,
  LEGS,
  type Leg,
  SAMPLES,
  samplePath,
  stepName,
  ZOOM_STEPS,
} from "./pmd-fidelity/constants.js";
import { CORRECTIONS, type DrawOutput, drawAndMeasure, gapsScript } from "./pmd-fidelity/draw.js";
import { type Golden, prepare, rawCounts, type Sample, worstGaps } from "./pmd-fidelity/prepare.js";

interface LegBounds {
  /** Absolute width allowance, pt. */
  a: number;
  /** Proportional width allowance, per pt of advance. */
  k: number;
  /** Zoom steps measured as passing under both scale modes, by `stepName`. */
  steps: number[];
  /** `browserType().name()` and `version()` of the browser the bounds were measured on. */
  browser: string;
  measured: string;
}
interface Bounds {
  startPt: number;
  agreementPt: number;
  legs: Partial<Record<Leg, LegBounds>>;
}

interface Hb {
  Blob: new (b: ArrayBuffer) => unknown;
  Face: new (b: unknown) => { upem: number };
  Font: new (f: unknown) => unknown;
  Buffer: new () => {
    addText(t: string): void;
    guessSegmentProperties(): void;
    getGlyphPositions(): { xAdvance: number }[];
    getGlyphInfos(): { codepoint: number }[];
  };
  Feature: { fromString(s: string): unknown };
  shape(font: unknown, buf: unknown, features?: unknown[]): void;
}

/**
 * harfbuzzjs 1.6.4's files, by SHA-256. The job installs it outside the
 * lockfile (it has no dependencies of its own), so the reference the check is
 * judged against is pinned here: a changed file fails the run before it loads.
 */
const HARFBUZZ_SHA256: Record<string, string> = {
  "index.mjs": "16016989059a6600a1b82b42f61b494c776db02dec49bf645af65b8a5e599bf9",
  "harfbuzz.js": "28392846ce6accb53e34bdce197b8aa00721e84846ff4b2c0ccfad5137a0e699",
  "harfbuzz.wasm": "6eeed8e1bc9ad7773038e48ff8f9e07e0ad228572c594b45e5357e9c2f7a0b2e",
};

async function loadHarfBuzz(): Promise<Hb> {
  const dir = process.env.PMD_FIDELITY_HARFBUZZ;
  const spec = dir ? pathToFileURL(path.join(dir, "dist", "index.mjs")).href : "harfbuzzjs";
  try {
    const dist = path.dirname(fileURLToPath(dir ? spec : import.meta.resolve(spec)));
    for (const [file, want] of Object.entries(HARFBUZZ_SHA256)) {
      const got = createHash("sha256")
        .update(readFileSync(path.join(dist, file)))
        .digest("hex");
      if (got !== want) throw new Error(`${file} is not harfbuzzjs 1.6.4's (sha256 ${got})`);
    }
    return (await import(spec)) as Hb;
  } catch (cause) {
    throw new Error(
      `harfbuzzjs did not load from ${spec} (the fidelity job installs it, see ci.yml): ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

/**
 * HarfBuzz widths for one sample. A missing glyph or a non-finite advance is
 * a problem, not a crash: it is listed with the rest and the width is NaN,
 * which every bound reads as a failure. (harfbuzzjs 1.6 frees its objects on
 * garbage collection; it has no destroy call.)
 */
function shaperFor(hb: Hb, problems: string[], name: string) {
  return (faces: Buffer[]) => {
    const fonts = faces.map((b) => {
      const face = new hb.Face(
        new hb.Blob(b.buffer.slice(b.byteOffset, b.byteOffset + b.length) as ArrayBuffer),
      );
      return { font: new hb.Font(face), upem: face.upem };
    });
    const cache = new Map<string, number>();
    return (face: number, text: string, size: number, features: [string, number][]) => {
      const key = `${face} ${size} ${features.join()} ${text}`;
      const hit = cache.get(key);
      if (hit !== undefined) return hit;
      const buf = new hb.Buffer();
      buf.addText(text);
      buf.guessSegmentProperties();
      const feats = features.map(([t, v]) => hb.Feature.fromString(`${t}=${v}`));
      hb.shape(fonts[face].font, buf, feats.length ? feats : undefined);
      // Glyph 0 is .notdef: the face does not hold a character it is asked
      // for, which the browser-side probe misses when its fallbacks lack it too.
      const units = buf.getGlyphPositions().reduce((s, p) => s + p.xAdvance, 0);
      let pt = (units * size) / fonts[face].upem;
      if (buf.getGlyphInfos().some((g) => g.codepoint === 0)) {
        problems.push(
          `${name}: face ${face} has no glyph for a character of ${JSON.stringify(text)}`,
        );
        pt = Number.NaN;
      } else if (!Number.isFinite(pt)) {
        problems.push(`${name}: HarfBuzz gave no advance for ${JSON.stringify(text)}`);
        pt = Number.NaN;
      }
      cache.set(key, pt);
      return pt;
    };
  };
}

/** The `a` that `--measure` fits `k` for: ADR-063 rule 6's. */
const FIT_A = 0.02;

function launch(leg: Leg): Promise<Browser> {
  const executablePath = process.env.PMD_FIDELITY_BROWSER || undefined;
  // Never measure a browser other than the one asked for.
  if (executablePath && leg !== "chromium")
    throw new Error(`PMD_FIDELITY_BROWSER applies to the chromium leg only, not ${leg}`);
  if (leg === "webkit") return webkit.launch();
  if (leg === "msedge") return chromium.launch({ channel: "msedge" });
  return chromium.launch(executablePath ? { executablePath } : {});
}

interface StepResult {
  zoom: number;
  mode: "css" | "dpr";
  words: number;
  worstStart: number;
  /** Worst width error after its bound (positive is a failure), pt. */
  worstOver: number;
  /** Fitted figures for `--measure`: worst |width error| and worst error per pt of advance. */
  worstWidth: number;
  /** The word that set `worstWidth`, for the log: which face, and signed. */
  worstWord: string;
  worstPerPt: number;
  failures: string[];
  /** Start and baseline misses: ADR-063's fixed bound, judged on every leg. */
  misses: string[];
}

/** With `--dump <file>`, every word's width error, for fitting a new leg's bounds. */
let dump: unknown[][] | undefined;

function judge(
  sample: Sample,
  out: DrawOutput,
  zoom: number,
  mode: "css" | "dpr",
  bounds: Bounds,
  leg: LegBounds | undefined,
  distrusted: Set<number>,
): StepResult {
  const z = mode === "css" ? zoom : 1;
  const failures: string[] = [];
  const misses: string[] = [];
  let worstStart = 0;
  let worstOver = -Infinity;
  let worstWidth = 0;
  let worstWord = "";
  let worstPerPt = 0;
  let words = 0;
  sample.runs.forEach((run, i) => {
    const base = Math.abs(out.baselines[i] - run.baseline);
    worstStart = Math.max(worstStart, base);
    // Every comparison is written as !(x <= bound), so a NaN (a broken read
    // or reference) fails rather than passing every test.
    if (!(base <= bounds.startPt))
      misses.push(`baseline ${base.toFixed(3)} pt, block ${run.block}`);
    run.words.forEach((w, k) => {
      words++;
      const m = out.words[i][k];
      const start = Math.abs(m.start - w.x);
      worstStart = Math.max(worstStart, start);
      if (!(start <= bounds.startPt))
        misses.push(`start ${start.toFixed(3)} pt "${w.text}", block ${run.block}`);
      const err = Math.abs(m.end - m.start - w.advance);
      dump?.push([
        zoom,
        mode,
        sample.name,
        w.text,
        run.size,
        w.advance,
        m.end - m.start - w.advance,
      ]);
      // The fitted figures cover only the words a bound would judge: a face
      // HarfBuzz is not trusted for would loosen a and k for every other face.
      if (distrusted.has(run.face)) return;
      if (err > worstWidth)
        worstWord = `"${w.text}" face ${run.face} ${run.size} pt: ${(m.end - m.start).toFixed(3)} drawn, ${w.advance.toFixed(3)} shaped`;
      worstWidth = Math.max(worstWidth, err);
      // The least k that holds with a = FIT_A, ADR-063's a.
      // Divided by the advance itself, as the bound multiplies it: a word
      // under 1 pt would otherwise fit a k that then fails it.
      if (w.advance > 0)
        worstPerPt = Math.max(worstPerPt, (err - FIT_A - 0.75 / (64 * z)) / w.advance);
      if (!leg) return;
      const over = err - (leg.a + 0.75 / (64 * z) + leg.k * w.advance);
      worstOver = Math.max(worstOver, over);
      if (!(over <= 0)) failures.push(`width ${err.toFixed(4)} pt "${w.text}", block ${run.block}`);
    });
  });
  return {
    zoom,
    mode,
    words,
    worstStart,
    worstOver,
    worstWidth,
    worstWord,
    worstPerPt,
    failures,
    misses,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  // A flag that takes a value fails without one, rather than running for
  // minutes and ending "ok" with nothing written.
  const valueOf = (flag: string): string | undefined => {
    const at = args.indexOf(flag);
    if (at === -1) return undefined;
    const v = args[at + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  const leg = (valueOf("--leg") ?? "chromium") as Leg;
  if (!LEGS.includes(leg)) throw new Error(`unknown leg ${leg}`);
  const measure = args.includes("--measure");
  const dumpTo = valueOf("--dump");
  if (dumpTo) dump = [];
  const bounds = JSON.parse(readFileSync("scripts/pmd-fidelity/bounds.json", "utf8")) as Bounds;
  const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, Golden>;
  const legBounds = bounds.legs[leg];
  const hb = await loadHarfBuzz();
  const problems: string[] = [];
  const samples: Sample[] = [];
  for (const name of SAMPLES) {
    const src = readFileSync(samplePath(name), "utf8");
    const g = golden[name];
    if (!g) throw new Error(`${name} has no golden counts`);
    const s = await prepare(name, src, g, shaperFor(hb, problems, name));
    const raw = rawCounts(s.record);
    const read = { runs: s.runs.length, words: s.runs.reduce((n, r) => n + r.words.length, 0) };
    if (raw.runs !== g.runs || raw.words !== g.words)
      problems.push(
        `${name}: ${raw.runs} runs and ${raw.words} words, golden ${g.runs} and ${g.words}`,
      );
    if (read.runs !== raw.runs || read.words !== raw.words)
      problems.push(
        `${name}: readRuns read ${read.runs}/${read.words}, the scan ${raw.runs}/${raw.words}`,
      );
    if (s.unmatchedLines !== g.unmatchedLines)
      problems.push(
        `${name}: ${s.unmatchedLines} lines left out of the agreement test, golden ${g.unmatchedLines}`,
      );
    samples.push(s);
  }

  // Agreement: HarfBuzz against the engine's own unjustified gaps, per face.
  const distrusted = new Map<string, Set<number>>();
  for (const s of samples) {
    const bad = new Set<number>();
    const counts: Record<string, number> = {};
    let worst = 0;
    for (const g of s.gaps) {
      counts[g.cls.kind] = (counts[g.cls.kind] ?? 0) + 1;
      worst = Math.max(worst, Math.abs(g.residual));
      if (!(Math.abs(g.residual) <= bounds.agreementPt)) bad.add(g.face);
    }
    // A face with words but no unjustified gap to test HarfBuzz on is unverified:
    // its widths are not judged, and the report counts it.
    const tested = new Set(s.gaps.map((g) => g.face));
    const unverified = [...new Set(s.runs.map((r) => r.face))]
      .filter((f) => !tested.has(f))
      .sort((a, b) => a - b);
    for (const f of unverified) {
      bad.add(f);
      console.log(`${s.name}: face ${f} has no gap to test HarfBuzz on; its widths are unverified`);
    }
    // Counted against the golden file, like every other exemption.
    const want = golden[s.name].unverifiedFaces;
    if (unverified.join() !== want.join())
      problems.push(`${s.name}: unverified faces [${unverified}], golden [${want}]`);
    distrusted.set(s.name, bad);
    console.log(
      `${s.name}: agreement worst ${worst.toFixed(4)} pt over ${s.gaps.length} gaps ${JSON.stringify(counts)}`,
    );
    if (bad.size) console.log(`    ${worstGaps(s, 5).join("\n    ")}`);
    for (const f of bad)
      if (tested.has(f))
        problems.push(
          `${s.name}: HarfBuzz disagrees with the engine on face ${f}; its widths are not checked`,
        );
  }

  const browser = await launch(leg);
  const browserVersion = `${browser.browserType().name()} ${browser.version()}`;
  console.log(`leg ${leg}, ${browserVersion}`);
  const script = gapsScript();
  const passing: number[] = [];
  // Printed, never hidden: each takes its step out of the passing steps.
  const startMisses: string[] = [];
  let measured = 0;
  // Pages whose whole-pixel probe found rounded advances (ADR-063 rule 6: the
  // window refuses editing there). Such a page takes its step out, and zoom 1
  // is excused when every zoom-1 page that is not one passed.
  const wholePages: string[] = [];
  let zoomOneBad = false;
  const unprobed = new Set<string>();
  const fit = { a: 0, perPt: 0 };
  // Closed however the run ends, so a failed page leaves no browser running.
  try {
    for (const zoom of ZOOM_STEPS) {
      let stepOk = true;
      // Merged into the fit only if the whole step passes (both modes, every
      // sample): a step that is not offered sets no bound.
      const stepFit = { a: 0, perPt: 0 };
      for (const mode of ["css", "dpr"] as const) {
        for (const s of samples) {
          const ctx = await browser.newContext({ deviceScaleFactor: mode === "dpr" ? zoom : 1 });
          let out: DrawOutput;
          try {
            const page = await ctx.newPage();
            await page.addScriptTag({ content: script });
            out = await page.evaluate(drawAndMeasure, {
              faces: s.faces,
              runs: s.runs,
              lines: s.lineRuns,
              separators: s.separators,
              // Under a device pixel ratio the grid is taken to stay 1/64 CSS px
              // (ADR rule 1 leaves it to these runs): every DPR step measured the
              // same figures on the first CI run, which a device-pixel grid would not.
              snapZoom: mode === "css" ? zoom : 1,
              cssZoom: mode === "css" ? zoom : 1,
              corrections: CORRECTIONS,
            });
          } finally {
            await ctx.close();
          }
          // Not probed (no loaded face holds a probe glyph): judged as
          // subpixel, so a whole-pixel browser still fails on its starts.
          if (out.wholePixel === null) unprobed.add(s.name);
          const whole = out.wholePixel === true;
          if (whole) wholePages.push(`z ${zoom.toFixed(2)} ${mode} ${s.name}`);
          if (out.failedFaces.length)
            problems.push(`${s.name}: faces ${out.failedFaces} failed to load`);
          if (out.missing.length)
            problems.push(`${s.name}: glyphs missing from their face: ${out.missing.slice(0, 5)}`);
          // --measure judges no width, even on a leg with bounds: re-measuring
          // after a browser update must not be held to the old a and k.
          const r = judge(
            s,
            out,
            zoom,
            mode,
            bounds,
            measure ? undefined : legBounds,
            distrusted.get(s.name) ?? new Set(),
          );
          measured += out.words.reduce((n, w) => n + w.filter((m) => m.end > m.start).length, 0);
          stepFit.a = Math.max(stepFit.a, r.worstWidth);
          stepFit.perPt = Math.max(stepFit.perPt, r.worstPerPt);
          if (whole || r.failures.length || r.misses.length) stepOk = false;
          if (zoom === 1 && !whole && (r.failures.length || r.misses.length)) zoomOneBad = true;
          if (!whole)
            for (const m of r.misses.slice(0, 3))
              startMisses.push(
                `z ${zoom.toFixed(2)} ${mode} ${s.name}: ${m} (bound ${bounds.startPt} pt)`,
              );
          console.log(
            `  z ${zoom.toFixed(2)} ${mode} ${s.name}: ${r.words} words, start/baseline worst ${r.worstStart.toFixed(4)} pt, width worst ${r.worstWidth.toFixed(4)} pt${r.worstWord ? ` (${r.worstWord})` : ""}` +
              (legBounds && !measure
                ? Number.isFinite(r.worstOver)
                  ? `, over bound ${r.worstOver.toFixed(4)}`
                  : ", no width judged (no trusted face)"
                : "") +
              `, ${out.ms.toFixed(0)} ms` +
              ([...r.misses, ...r.failures].length
                ? `\n    ${[...r.misses, ...r.failures].slice(0, 5).join("\n    ")}`
                : ""),
          );
        }
      }
      if (stepOk) {
        passing.push(stepName(zoom));
        fit.a = Math.max(fit.a, stepFit.a);
        fit.perPt = Math.max(fit.perPt, stepFit.perPt);
      }
    }
  } finally {
    await browser.close();
  }

  if (measured === 0) {
    // Even in --measure: a leg that measured nothing has proved nothing.
    if (dumpTo) writeFileSync(dumpTo, JSON.stringify(dump));
    console.error(`FAIL: no words were measured\n  ${[...new Set(problems)].join("\n  ")}`);
    process.exitCode = 1;
    return;
  }
  console.log(`passing steps: ${passing.join(" ")}`);
  if (startMisses.length)
    console.log(`steps taken out by a start or baseline miss:\n  ${startMisses.join("\n  ")}`);
  // ADR-063 rule 6: where glyph advances come out whole-pixel the window
  // refuses editing, so this leg's starts describe nothing that is offered.
  const wholePixel = wholePages.length > 0;
  if (wholePixel)
    console.log(
      `glyph advances are whole pixels on ${wholePages.length} pages (the probe): the window refuses editing there, so their steps are not offered and set no figure:\n  ${wholePages.slice(0, 10).join("\n  ")}`,
    );
  // Even in --measure: the default zoom must pass, so a broken read-back
  // cannot hide behind every step being taken out. A whole-pixel leg is the one
  // exception, and only while measuring: a judged leg must draw subpixel.
  if (wholePixel && !measure)
    problems.push("glyph advances are whole pixels: a leg with bounds must draw subpixel advances");
  else if (!passing.includes(1) && zoomOneBad) problems.push("zoom 1 did not pass");
  if (unprobed.size) console.log(`not probed (no face holds a probe glyph): ${[...unprobed]}`);
  console.log(
    `measured (judged faces, passing steps): worst width ${fit.a.toFixed(4)} pt, least k at a = ${FIT_A} pt ${fit.perPt.toExponential(2)}`,
  );
  if (dumpTo) writeFileSync(dumpTo, JSON.stringify(dump));
  // --measure skips only the bound judgement: a face that fails to load, a
  // missing glyph, a count that drifts or a distrusted face still fails.
  if (!measure) {
    if (!legBounds)
      problems.push(`no bounds are recorded for ${leg}: run with --measure and record them`);
    else {
      if (legBounds.browser !== browserVersion)
        problems.push(
          `${leg}'s bounds were measured on ${legBounds.browser}, this is ${browserVersion}: measure it and record its bounds`,
        );
      for (const z of legBounds.steps)
        if (!passing.includes(z)) problems.push(`zoom ${z} is listed as passing and failed`);
    }
  }
  if (problems.length) {
    console.error(`FAIL\n  ${[...new Set(problems)].join("\n  ")}`);
    process.exitCode = 1;
  } else console.log("ok");
}

await main();
