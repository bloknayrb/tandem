/**
 * The browser half of the fidelity check: draws a sample's runs the way the
 * editable page does (one text node per word; each gap its own separator
 * text, the first character carrying the letter-spacing that brings the next
 * word to its record start and the rest drawn with no width, as
 * `src/shared/pmd/page-model.ts` lays it out; a word split in two runs an
 * empty inline-block), with lengths from `src/shared/pmd/page-gaps.ts`, then
 * measures every word's start, end and baseline against the page origin with
 * `Range`.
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
  /** Each laid-out line's runs, by index into `runs`, in x order. */
  lines: number[][];
  /** Per line, per gap: what stands between the two words (`Sample.separators`). */
  separators: string[][];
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
type GapStyleOf = import("../../src/shared/pmd/page-gaps.js").GapStyle;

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

  // A glyph the face lacks falls back to another font. Draw each character in
  // the face over two different generic fallbacks: if the widths differ, the
  // fallback drew it. (`document.fonts.check` answers true for a loaded face
  // whatever it holds, and two missing families fall back to the same font.)
  const missing: string[] = [];
  const probe = document.createElement("canvas").getContext("2d") as CanvasRenderingContext2D;
  const seen = new Set<string>();
  input.runs.forEach((r) => {
    for (const w of r.words)
      for (const ch of w.text) {
        const key = `${r.face}:${ch}`;
        if (seen.has(key)) continue;
        seen.add(key);
        probe.font = `64px ${families[r.face]}, monospace`;
        const a = probe.measureText(ch).width;
        probe.font = `64px ${families[r.face]}, serif`;
        if (Math.abs(a - probe.measureText(ch).width) > 1e-6) missing.push(key);
      }
  });

  const t0 = performance.now();
  // One line box per laid-out line, as the editable page draws it: each run a
  // span in its own style, every gap (inside a run or across two) an empty
  // inline-block, and the line placed at its first word's x.
  interface Line {
    div: HTMLDivElement;
    mark: HTMLSpanElement;
    texts: Text[];
    /** Each text's record x, pt. */
    xs: number[];
    /** Each text's run and word. */
    refs: [number, number][];
    gaps: HTMLSpanElement[];
    /** Per gap: whether it is separator text (letter-spacing) rather than an empty box. */
    textual: boolean[];
    /** Per textual gap: its first character's own advance, read with no letter-spacing. */
    advance: number[];
    baseline: number;
  }
  const style = (run: DrawInput["runs"][number]) => {
    const feats = run.features.map(([t, v]) => `"${t}" ${v}`).join(",") || "normal";
    return `font-family:${families[run.face]};font-size:${run.size}pt;font-feature-settings:${feats};color:#${run.colour}`;
  };
  const lines: Line[] = input.lines.map((ids, li) => {
    const seps = input.separators[li] ?? [];
    const first = input.runs[ids[0]];
    const div = document.createElement("div");
    div.style.cssText = `position:absolute;left:${first.words[0].x * PX}px;top:0;line-height:normal;${style(first)}`;
    const mark = document.createElement("span");
    mark.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
    div.append(mark);
    const line: Line = {
      div,
      mark,
      texts: [],
      xs: [],
      refs: [],
      gaps: [],
      textual: [],
      advance: [],
      baseline: first.baseline,
    };
    for (const id of ids) {
      const run = input.runs[id];
      const span = document.createElement("span");
      span.style.cssText = style(run);
      run.words.forEach((w, k) => {
        if (line.texts.length > 0) {
          const sep = seps[line.gaps.length] ?? " ";
          const gap = document.createElement("span");
          const holder = k > 0 ? span : div;
          if (sep === "") {
            gap.style.cssText = "display:inline-block;width:0;height:0";
            holder.append(gap);
          } else {
            // The first character keeps its glyph; the rest have no width.
            gap.textContent = sep[0];
            holder.append(gap);
            for (const ch of sep.slice(1)) {
              const zero = document.createElement("span");
              zero.style.cssText =
                "display:inline-block;width:0;overflow:clip;white-space:pre;vertical-align:baseline";
              zero.textContent = ch;
              holder.append(zero);
            }
          }
          // A gap inside a run sits in the run's span; one across two runs sits between them.
          line.gaps.push(gap);
          line.textual.push(sep !== "");
          line.advance.push(0);
        }
        if (k === 0) div.append(span);
        const t = document.createTextNode(w.text);
        span.append(t);
        line.texts.push(t);
        line.xs.push(w.x);
        line.refs.push([id, k]);
      });
    }
    page.append(div);
    return line;
  });

  // Rects are in the zoomed viewport; a probe box gives the scale back to CSS
  // px. The box's width must land on the 1/64 px grid at every zoom checked, or the
  // snapped width skews the scale: 10 px at zoom 2/3 is 6.667 px, read as
  // 6.656, which put every baseline 0.16% off (1.25 pt low at the page foot).
  // 960 px is a whole number of px at every step (0.1 grid, 2/3, 3/4, 5/4, 7/4).
  // (A literal: this function runs in the page and closes over nothing.)
  const scaleBox = document.createElement("div");
  scaleBox.style.cssText = "position:absolute;left:0;top:0;width:960px;height:1px";
  page.append(scaleBox);
  const scale = scaleBox.getBoundingClientRect().width / 960;
  scaleBox.remove();
  const origin = () => page.getBoundingClientRect();
  const rect = (t: Text) => {
    const r = document.createRange();
    r.selectNodeContents(t);
    const b = r.getBoundingClientRect();
    const o = origin();
    return { left: (b.left - o.left) / scale, right: (b.right - o.left) / scale };
  };
  const set = (l: Line, k: number, g: { width: number; marginStart: number }) => {
    const el = l.gaps[k];
    if (l.textual[k]) {
      el.style.letterSpacing = `${g.width + g.marginStart - l.advance[k]}px`;
      return;
    }
    el.style.width = `${g.width}px`;
    el.style.marginInlineStart = `${g.marginStart}px`;
  };

  // Pass 1: read every word and baseline, then write every gap and top. The
  // reads are taken with every gap empty, so a word's end is read as its own
  // width from wherever it will start: word 0 where its run's box put it, any
  // later word at its record start, which the gaps before it aim for.
  const { snap64 } = (window as unknown as { __gaps: Gaps }).__gaps;
  const reads = lines.map((l) => ({
    boxes: l.texts.map((t) => rect(t)),
    base: (l.mark.getBoundingClientRect().bottom - origin().top) / scale,
  }));
  const styles = lines.map((l, i) => {
    l.div.style.top = `${l.baseline * PX - reads[i].base}px`;
    const boxes = reads[i].boxes;
    return l.gaps.map((_, k) => {
      // A textual gap was read at its glyph's own advance: the next word
      // starts that far after this one ends.
      if (l.textual[k]) l.advance[k] = boxes[k + 1].left - boxes[k].right;
      const from = k === 0 ? boxes[0].left : snap64(l.xs[k] * PX, input.snapZoom);
      const end = from + boxes[k].right - boxes[k].left;
      const g = gapStyle(l.xs[k + 1] * PX, end, input.snapZoom);
      set(l, k, g);
      return g;
    });
  });
  // Then twice: read every start again, and correct every gap by its own
  // share of the miss. Word k+1's miss includes the gaps before it, and those
  // are corrected in the same pass, so gap k takes only what word k+1 misses
  // beyond word k (gap 0 takes all of word 1's: word 0 sits where its run's box
  // does). Each read also scores every line by its worst start, and after a
  // last read each line is put back in the best state it was read in, so a
  // line that swings between two states ends in the better one. On Chromium
  // the first write alone already lands every start (ADR rule 1).
  const worstOf = (l: Line, starts: number[]) =>
    starts.reduce(
      (w, x, k) => (k === 0 ? w : Math.max(w, Math.abs(x - snap64(l.xs[k] * PX, input.snapZoom)))),
      0,
    );
  // Starts from the first write, so a line whose every read is NaN keeps it
  // (and is then judged a miss) rather than being given no styles at all.
  const best = lines.map((_, i) => ({
    worst: Infinity,
    styles: styles[i].map((g) => ({ ...g })) as GapStyleOf[],
  }));
  const score = (starts: number[][]) =>
    lines.forEach((l, i) => {
      const w = worstOf(l, starts[i]);
      if (w < best[i].worst) best[i] = { worst: w, styles: styles[i].map((g) => ({ ...g })) };
    });
  for (let pass = 0; pass < input.corrections; pass++) {
    const starts = lines.map((l) => l.texts.map((t) => rect(t).left));
    score(starts);
    lines.forEach((l, i) =>
      l.gaps.forEach((_, k) => {
        const target = l.xs[k + 1] * PX;
        const before = k === 0 ? 0 : snap64(l.xs[k] * PX, input.snapZoom) - starts[i][k];
        styles[i][k] = correctGap(styles[i][k], target, starts[i][k + 1] + before, input.snapZoom);
        set(l, k, styles[i][k]);
      }),
    );
  }
  score(lines.map((l) => l.texts.map((t) => rect(t).left)));
  lines.forEach((l, i) => {
    styles[i] = best[i].styles;
    l.gaps.forEach((_, k) => set(l, k, styles[i][k]));
  });
  const ms = performance.now() - t0;

  const words = input.runs.map((r) => r.words.map(() => ({ start: 0, end: 0 })));
  const baselines = input.runs.map(() => 0);
  for (const l of lines) {
    const base = (l.mark.getBoundingClientRect().bottom - origin().top) / scale / PX;
    l.texts.forEach((t, j) => {
      const [run, word] = l.refs[j];
      const r = rect(t);
      words[run][word] = { start: r.left / PX, end: r.right / PX };
      baselines[run] = base;
    });
  }
  return { words, baselines, failedFaces, missing, ms };
}
