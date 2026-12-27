/**
 * The browser half of the fidelity check: draws a sample's runs the way the
 * editable page does (one text node per word; each gap its own separator
 * text, the first character carrying the letter-spacing that brings the next
 * word to its record start and the rest drawn with no width, as
 * `src/shared/pmd/page-model.ts` lays it out; a word split in two runs a
 * margin-inline-start on the second part's first character), with lengths from `src/shared/pmd/page-gaps.ts`, then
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
  /**
   * `advancesWholePixel` at this page's pixel ratio, probed before the zoom is
   * set, in the first face that loaded and holds a probe glyph; null if none.
   */
  wholePixel: boolean | null;
  ms: number;
}

/**
 * `page-gaps.ts` and `page-readback.ts` as a script that sets `window.__gaps`
 * and `window.__readback`, after a `__name`
 * helper: tsx compiles `drawAndMeasure` with esbuild's keep-names, which calls
 * `__name` inside the function Playwright sends to the page.
 */
export function gapsScript(): string {
  const load = (file: string, globalName: string) =>
    transformSync(readFileSync(file, "utf8"), { loader: "ts", format: "iife", globalName }).code;
  const gaps = load("src/shared/pmd/page-gaps.ts", "__gaps");
  const readback = load("src/shared/pmd/page-readback.ts", "__readback");
  return `var __name = (f) => f;\n${gaps}\n${readback}`;
}

/** Read-and-correct passes after the first write (see the loop). */
export const CORRECTIONS = 2;

type Gaps = typeof import("../../src/shared/pmd/page-gaps.js");
type Readback = typeof import("../../src/shared/pmd/page-readback.js");
type GapStyleOf = import("../../src/shared/pmd/page-gaps.js").GapStyle;

export async function drawAndMeasure(input: DrawInput): Promise<DrawOutput> {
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
  // Probed before the zoom is set: the probe's sizes are CSS px at zoom 1.
  // In the first face that loaded and holds the probe glyph (drawn the same
  // over two different fallbacks), so the probe judges a file's face, never a
  // system font; null when no face qualifies.
  const rb = (window as unknown as { __readback: Readback }).__readback;
  const glyphCanvas = document.createElement("canvas").getContext("2d") as CanvasRenderingContext2D;
  const holds = (family: string, ch: string) => {
    glyphCanvas.font = `64px ${family}, monospace`;
    const a = glyphCanvas.measureText(ch).width;
    glyphCanvas.font = `64px ${family}, serif`;
    return Math.abs(a - glyphCanvas.measureText(ch).width) <= 1e-6;
  };
  // "n" where a face has it, else each run's first character in its own face.
  const candidates: [number, string][] = [
    ...families.map((_, i): [number, string] => [i, "n"]),
    ...input.runs.map((r): [number, string] => [
      r.face,
      Array.from(r.words[0]?.text ?? "")[0] ?? " ",
    ]),
  ];
  const probeGlyph = candidates.find(
    ([f, ch]) => ch.trim() !== "" && !failedFaces.includes(f) && holds(families[f], ch),
  );
  const probeFamily = probeGlyph ? families[probeGlyph[0]] : undefined;
  const probeWidths = rb.WHOLE_PIXEL_PROBE_SIZES.map((size) => {
    const span = document.createElement("span");
    span.style.cssText = `position:absolute;white-space:pre;font:${size}px ${probeFamily ?? "serif"}`;
    span.textContent = (probeGlyph?.[1] ?? "n").repeat(rb.WHOLE_PIXEL_PROBE_REPEAT);
    document.body.append(span);
    const w = span.getBoundingClientRect().width;
    span.remove();
    return w;
  });
  const wholePixel =
    probeFamily === undefined ? null : rb.advancesWholePixel(probeWidths, window.devicePixelRatio);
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
  // span in its own style, every gap (inside a run or across two) its
  // separator text with the first character's letter-spacing and the rest
  // with no width (a margin on the second part's first character for a word split in two runs), and the line
  // placed at its first word's x.
  interface Line {
    div: HTMLDivElement;
    mark: HTMLSpanElement;
    /** Each word's text: its first and last text node (two when its first character carries a split word's margin). */
    texts: { from: Text; to: Text }[];
    /** Each text's record x, pt. */
    xs: number[];
    /** Each text's run and word. */
    refs: [number, number][];
    gaps: HTMLSpanElement[];
    /**
     * Per gap: whether it is separator text (letter-spacing) rather than a
     * split word's margin on the next word's first character.
     */
    textual: boolean[];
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
      baseline: first.baseline,
    };
    let prevSpan: HTMLElement | null = null;
    for (const id of ids) {
      const run = input.runs[id];
      const span = document.createElement("span");
      span.style.cssText = style(run);
      run.words.forEach((w, k) => {
        let splitGap: HTMLSpanElement | null = null;
        if (line.texts.length > 0) {
          const sep = seps[line.gaps.length] ?? " ";
          const gap = document.createElement("span");
          // A gap across two runs is drawn in the earlier run's style, as the
          // product draws it (page-model.ts `pieces`: a run covers the gap after it).
          const holder = k > 0 ? span : (prevSpan ?? div);
          if (sep === "") {
            // A word split in two runs: the gap is the second part's first
            // character's margin-inline-start, as page-model.ts draws it (a
            // `margin` piece); appended below, with the word.
            splitGap = gap;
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
          line.gaps.push(gap);
          line.textual.push(sep !== "");
        }
        if (k === 0) div.append(span);
        if (splitGap) {
          const gap = splitGap;
          // The first character as page-model's `charEnd` takes it: a whole
          // code point and the combining marks after it.
          const head = /^.\p{M}*/su.exec(w.text)?.[0] ?? w.text;
          const rest = w.text.slice(head.length);
          const from = document.createTextNode(head);
          gap.append(from);
          span.append(gap);
          const to = rest.length ? document.createTextNode(rest) : from;
          if (to !== from) span.append(to);
          line.texts.push({ from, to });
        } else {
          const t = document.createTextNode(w.text);
          span.append(t);
          line.texts.push({ from: t, to: t });
        }
        line.xs.push(w.x);
        line.refs.push([id, k]);
      });
      prevSpan = span;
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
  const rect = (t: { from: Text; to: Text }) => {
    const r = document.createRange();
    r.setStart(t.from, 0);
    r.setEnd(t.to, t.to.length);
    const b = r.getBoundingClientRect();
    const o = origin();
    return { left: (b.left - o.left) / scale, right: (b.right - o.left) / scale };
  };
  const set = (l: Line, k: number, g: GapStyleOf, letterSpacing: number | null) => {
    const el = l.gaps[k];
    if (letterSpacing !== null) {
      el.style.letterSpacing = `${letterSpacing}px`;
      return;
    }
    el.style.marginInlineStart = `${g.width + g.marginStart}px`;
  };

  // Each line's top from its baseline mark, then the gaps by the shared
  // read-back loop (`src/shared/pmd/page-readback.ts`).
  // Every mark is read before any top is written, so the page lays out once.
  const marks = lines.map((l) => (l.mark.getBoundingClientRect().bottom - origin().top) / scale);
  lines.forEach((l, i) => {
    l.div.style.top = `${l.baseline * PX - marks[i]}px`;
  });
  const { readBack } = (window as unknown as { __readback: Readback }).__readback;
  readBack(
    lines.map((l) => ({ xs: l.xs.map((x) => x * PX), textual: l.textual })),
    {
      read: () => {
        const boxes = lines.map((l) => l.texts.map((t) => rect(t)));
        return {
          starts: boxes.map((b) => b.map((r) => r.left)),
          ends: boxes.map((b) => b.map((r) => r.right)),
        };
      },
      reset: () =>
        lines.forEach((l) =>
          l.gaps.forEach((el, k) => {
            if (l.textual[k]) el.style.letterSpacing = "";
            else el.style.marginInlineStart = "0px";
          }),
        ),
      write: (i, k, g, letterSpacing) => set(lines[i], k, g, letterSpacing),
    },
    (window as unknown as { __gaps: Gaps }).__gaps,
    input.snapZoom,
    input.corrections,
  );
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
  return { words, baselines, failedFaces, missing, wholePixel, ms };
}
