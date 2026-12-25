/**
 * The browser half of the fidelity check: draws a sample's runs the way the
 * editable page will (one text node per word, each gap an empty inline-block
 * set by `src/shared/pmd/page-gaps.ts`), then measures every word's start, end
 * and baseline against the page origin with `Range`.
 *
 * `drawAndMeasure` is serialized into the page by Playwright, so it may use
 * nothing from this module's scope: the gap functions arrive as `window.__gaps`
 * (`gapsScript`), and its input is plain data.
 */
import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";

export interface DrawInput {
  faces: string[];
  runs: {
    baseline: number;
    face: number;
    size: number;
    colour: string;
    features: [string, number][];
    words: { text: string; x: number }[];
  }[];
  /** The grid a LayoutUnit is snapped to: the CSS zoom, or 1 under a device pixel ratio. */
  snapZoom: number;
  /** CSS zoom on the root (1 when the scale is a device pixel ratio). */
  cssZoom: number;
  /** `CORRECTIONS`, passed in: the function cannot read this module's scope. */
  corrections: number;
}

export interface DrawOutput {
  /** Per run, per word: start and end x, pt from the page's left edge. */
  words: { start: number; end: number }[][];
  /** Per run: its baseline, pt from the page's top edge. */
  baselines: number[];
  /** Faces that failed to load, by index. */
  failedFaces: number[];
  /** Characters whose glyph the face does not hold, as `face:char`. */
  missing: string[];
  ms: number;
}

/**
 * `page-gaps.ts` as a script that sets `window.__gaps`, after a `__name`
 * helper: tsx compiles `drawAndMeasure` with esbuild's keep-names, which calls
 * `__name` inside the function Playwright sends to the page.
 */
export function gapsScript(): string {
  const src = readFileSync("src/shared/pmd/page-gaps.ts", "utf8");
  const gaps = transformSync(src, { loader: "ts", format: "iife", globalName: "__gaps" }).code;
  return `var __name = (f) => f;\n${gaps}`;
}

/** Read-and-correct passes after the first write (see the loop). */
export const CORRECTIONS = 2;

type Gaps = typeof import("../../src/shared/pmd/page-gaps.js");

export async function drawAndMeasure(input: DrawInput): Promise<DrawOutput> {
  const { gapStyle, correctGap } = (window as unknown as { __gaps: Gaps }).__gaps;
  const PX = 96 / 72;
  const failedFaces: number[] = [];
  const families: string[] = [];
  for (let i = 0; i < input.faces.length; i++) {
    const name = `fid-${i}`;
    families.push(name);
    try {
      const bytes = Uint8Array.from(atob(input.faces[i]), (c) => c.charCodeAt(0));
      const face = new FontFace(name, bytes);
      await face.load();
      // `FontFaceSet.add` is missing from some TypeScript DOM libs.
      (document.fonts as unknown as { add(f: FontFace): void }).add(face);
    } catch {
      failedFaces.push(i);
    }
  }
  document.documentElement.style.zoom = String(input.cssZoom);
  document.body.style.margin = "0";
  const page = document.createElement("div");
  page.style.cssText =
    "position:absolute;left:0;top:0;width:10px;height:10px;font-kerning:normal;font-synthesis:none;white-space:pre;font-variant-ligatures:normal";
  document.body.append(page);

  // A glyph the face lacks falls back to another font: compare each character
  // drawn in the face with the same character drawn in a font that is sure not to hold it.
  const missing: string[] = [];
  const probe = document.createElement("canvas").getContext("2d") as CanvasRenderingContext2D;
  const seen = new Set<string>();
  input.runs.forEach((r) => {
    for (const w of r.words)
      for (const ch of w.text) {
        const key = `${r.face}:${ch}`;
        if (seen.has(key) || ch === " " || ch === "\u00a0") continue;
        seen.add(key);
        if (!document.fonts.check(`16px ${families[r.face]}`, ch)) missing.push(key);
        probe.font = `64px ${families[r.face]}, fid-none-a`;
        const a = probe.measureText(ch).width;
        probe.font = `64px fid-none-b, ${families[r.face]}`;
        if (Math.abs(a - probe.measureText(ch).width) > 1e-6) missing.push(key);
      }
  });

  const t0 = performance.now();
  interface Line {
    div: HTMLDivElement;
    mark: HTMLSpanElement;
    texts: Text[];
    gaps: HTMLSpanElement[];
    run: DrawInput["runs"][number];
  }
  const lines: Line[] = input.runs.map((run) => {
    const div = document.createElement("div");
    const feats = run.features.map(([t, v]) => `"${t}" ${v}`).join(",") || "normal";
    div.style.cssText = `position:absolute;left:${run.words[0].x * PX}px;top:0;font-family:${families[run.face]};font-size:${run.size}pt;font-feature-settings:${feats};color:#${run.colour};line-height:normal`;
    const mark = document.createElement("span");
    mark.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
    div.append(mark);
    const texts: Text[] = [];
    const gaps: HTMLSpanElement[] = [];
    run.words.forEach((w, k) => {
      if (k > 0) {
        const gap = document.createElement("span");
        gap.style.cssText = "display:inline-block;width:0;height:0";
        div.append(gap);
        gaps.push(gap);
      }
      const t = document.createTextNode(w.text);
      div.append(t);
      texts.push(t);
    });
    page.append(div);
    return { div, mark, texts, gaps, run };
  });

  // Rects are in the zoomed viewport; the page's own box gives the scale back to CSS px.
  const origin = () => page.getBoundingClientRect();
  const scale = origin().width / page.offsetWidth;
  const rect = (t: Text) => {
    const r = document.createRange();
    r.selectNodeContents(t);
    const b = r.getBoundingClientRect();
    const o = origin();
    return { left: (b.left - o.left) / scale, right: (b.right - o.left) / scale };
  };
  const set = (el: HTMLElement, g: { width: number; marginStart: number }) => {
    el.style.width = `${g.width}px`;
    el.style.marginInlineStart = `${g.marginStart}px`;
  };

  // Pass 1: read every word and baseline, then write every gap and top.
  const reads = lines.map((l) => ({
    ends: l.texts.map((t) => rect(t).right),
    base: (l.mark.getBoundingClientRect().bottom - origin().top) / scale,
  }));
  const styles = lines.map((l, i) => {
    l.div.style.top = `${l.run.baseline * PX - reads[i].base}px`;
    return l.gaps.map((gap, k) => {
      const g = gapStyle(l.run.words[k + 1].x * PX, reads[i].ends[k], input.snapZoom);
      set(gap, g);
      return g;
    });
  });
  // Then twice: read every start again, and correct every gap by its own
  // share of the miss. Word k+1's miss includes the gaps before it, and those
  // are corrected in the same pass, so gap k takes only what word k+1 misses
  // beyond word k (gap 0 takes all of word 1's: word 0 sits where its run's box
  // does). One correction leaves up to 0.23 pt at CSS zoom 0.9, because a
  // corrected width lands on a different LayoutUnit; a second converges
  // (measured on the five samples at every desktop zoom step).
  const { snap64 } = (window as unknown as { __gaps: Gaps }).__gaps;
  for (let pass = 0; pass < input.corrections; pass++) {
    const starts = lines.map((l) => l.texts.map((t) => rect(t).left));
    lines.forEach((l, i) =>
      l.gaps.forEach((gap, k) => {
        const target = l.run.words[k + 1].x * PX;
        const before = k === 0 ? 0 : snap64(l.run.words[k].x * PX, input.snapZoom) - starts[i][k];
        styles[i][k] = correctGap(styles[i][k], target, starts[i][k + 1] + before, input.snapZoom);
        set(gap, styles[i][k]);
      }),
    );
  }
  const ms = performance.now() - t0;

  const words = lines.map((l) =>
    l.texts.map((t) => {
      const r = rect(t);
      return { start: r.left / PX, end: r.right / PX };
    }),
  );
  const baselines = lines.map(
    (l) => (l.mark.getBoundingClientRect().bottom - origin().top) / scale / PX,
  );
  return { words, baselines, failedFaces, missing, ms };
}
