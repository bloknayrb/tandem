/**
 * The Portable Markdown layout engine (LAYOUT.md), run from the reference
 * implementation's WebAssembly module (`vendor/pmd-web/`, pmd-render
 * page-layout plan). Pure: no file, network or worker access, so the pages
 * worker and the tests share it.
 *
 * The module is a stranger's code run on a stranger's file, so both ends are
 * checked here:
 *
 *  - **In:** the file's recorded `%PMD:layout` section is removed before the
 *    module sees it, so the pages are always laid out from the body (a recorded
 *    section can show text the body does not say: LAYOUT 10.3). Every image
 *    asset must pass Tandem's own checks (`assets.ts`: raster only, sizes and
 *    pixel budgets); one that fails, and every SVG image, is replaced by an
 *    empty box of the same size, so it never reaches a browser and the layout
 *    around it does not move.
 *  - **Out:** each page's SVG must match the grammar the module's writer emits
 *    today (`checkPageSvg`), and each answer is capped in bytes before it is
 *    copied out of the module's memory.
 *
 * The module imports nothing and its memory has a hard maximum (`pin.json`),
 * so a runaway file traps (`RuntimeError`) rather than growing without bound.
 */

import { createHash } from "node:crypto";
import { holdsUnseen } from "../../../shared/pmd/hidden.js";
import type { PmdImageType } from "../../../shared/pmd/view-data.js";
import { type AssetMarker, assetMarker } from "./asset-marker.js";
import { imageSize, readImageAssets, strictBase64 } from "./assets.js";
import {
  layoutSpan,
  type PmdContainer,
  type PmdSection,
  parseContainer,
  serializeContainer,
  withSection,
} from "./container.js";

/**
 * The WebAssembly global, typed for the little used here: the server's lib is
 * ES2022 without DOM, which is where TypeScript declares it.
 */
export interface WasmModule {
  readonly __wasmModule?: never;
}
interface WasmApi {
  compile(bytes: Uint8Array): Promise<WasmModule>;
  Module: { imports(module: WasmModule): unknown[] };
  Instance: new (module: WasmModule, imports: object) => { exports: unknown };
  RuntimeError: new (...args: never[]) => Error;
}
export const wasm = (globalThis as unknown as { WebAssembly: WasmApi }).WebAssembly;

/** The largest answer copied out of the module: a page past it is refused. */
export const MAX_ENGINE_ANSWER_BYTES = 32 * 1024 * 1024;

export interface PmdLayoutProblem {
  /** Line of the file, counted from 1 (0 when it names none). */
  line: number;
  code: string;
  message: string;
  warning: boolean;
  /** The body block it is in, as a path into the editor (added by the pages worker, never the engine). */
  path?: number[];
}

export interface PmdLayoutInfo {
  pages: number;
  /** Page size in points. */
  width: number;
  height: number;
  labels: string[];
  problems: PmdLayoutProblem[];
}

export type PreparedLayout =
  | {
      ok: true;
      text: string;
      /** The file without its recorded layout, its images as they are. */
      container: PmdContainer;
      hadLayout: boolean;
      replacedImages: number;
    }
  | { ok: false; reason: "not-pmd" };

const SVG_TYPE = "image/svg+xml";
const LENGTH = /^\d+(?:\.\d+)?(?:px|pt|in|mm|cm)?$/;
const VIEWBOX = /^-?\d+(?:\.\d+)?(?:[ ,]+-?\d+(?:\.\d+)?){3}$/;

/** The file as the module should lay it out: no recorded layout, images checked. */
export function prepareForLayout(text: string): PreparedLayout {
  const parsed = parseContainer(text);
  if (!parsed.ok) return { ok: false, reason: "not-pmd" };
  let c = parsed.container;
  const hadLayout = c.sections.some((s) => s.name === "layout");
  if (hadLayout) c = withSection(c, "layout", null);
  const { container, replaced } = replaceUncheckedImages(c);
  return {
    ok: true,
    text: serializeContainer(container),
    container: c,
    hadLayout,
    replacedImages: replaced,
  };
}

/**
 * The key a file's pages are kept under: what was laid out, and the module that
 * did it (`moduleTag`). The recorded layout is left out, as it is from what is
 * laid out, so a save that records one again does not lay the file out twice.
 */
export function pagesKey(text: string, moduleTag: string): string {
  const { from, to } = layoutSpan(text) ?? { from: 0, to: 0 };
  const hash = createHash("sha256").update(text.slice(0, from)).update(text.slice(to));
  return `${hash.digest("hex")}:${moduleTag}`;
}

/** Every image asset Tandem would not draw becomes an empty box of its size. */
function replaceUncheckedImages(c: PmdContainer): { container: PmdContainer; replaced: number } {
  const drawable = new Set(
    readImageAssets(c)
      .assets.filter((a) => a.type === "image/png" || a.type === "image/jpeg")
      .map((a) => a.id),
  );
  const seen = new Set<string>();
  let replaced = 0;
  const sections = c.sections.map((s) => {
    const marker = assetMarker(s);
    if (!marker) return s;
    const { id, type } = marker;
    const first = !seen.has(id);
    seen.add(id);
    if (!type.startsWith("image/") || (first && drawable.has(id))) return s;
    replaced++;
    return placeholder(s, marker);
  });
  return { container: { ...c, sections }, replaced };
}

/** An empty grey box with the size the module would read from the asset, when it can be read. */
function placeholder(s: PmdSection, { id, type, encoding }: AssetMarker): PmdSection {
  const b64 = encoding === "base64" ? strictBase64(s.lines) : null;
  const size =
    type === SVG_TYPE
      ? svgSize(encoding === "utf8" ? s.lines.join("\n") : textOf(b64))
      : rasterSize(b64, type);
  return { ...s, marker: `%PMD:asset ${id} ${SVG_TYPE} utf8`, lines: [placeholderSvg(size)] };
}

type BoxSize = { width?: string; height?: string; viewBox?: string } | null;

/** The box an empty placeholder draws: grey, and nothing else. */
export function placeholderSvg(size: BoxSize): string {
  const attrs = [
    size?.width ? ` width="${size.width}"` : "",
    size?.height ? ` height="${size.height}"` : "",
    size?.viewBox ? ` viewBox="${size.viewBox}"` : "",
  ].join("");
  return `<svg xmlns="http://www.w3.org/2000/svg"${attrs}><rect width="100%" height="100%" fill="#e6e6e6"/></svg>`;
}

const textOf = (b64: string | null): string =>
  b64 === null ? "" : Buffer.from(b64, "base64").toString("utf8");

/** A raster asset's size from its header, in px (one image pixel is 1px: LAYOUT 5). */
function rasterSize(b64: string | null, type: string): BoxSize {
  if (b64 === null) return null;
  const known = ["image/png", "image/jpeg", "image/gif", "image/webp"];
  if (!known.includes(type)) return null;
  try {
    const size = imageSize(type as PmdImageType, Buffer.from(b64, "base64"));
    if (!size) return null;
    const { w, h } = size;
    return w > 0 && h > 0 ? { width: `${w}px`, height: `${h}px` } : null;
  } catch {
    return null;
  }
}

/** The root element's width, height and viewBox, copied only when each is a plain number. */
function svgSize(source: string): BoxSize {
  const root = /<svg\b([^>]*)>/.exec(source.slice(0, 64 * 1024));
  if (!root) return null;
  const attr = (name: string, shape: RegExp) => {
    const m = new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`).exec(root[1]);
    const value = m?.[1].trim();
    return value && shape.test(value) ? value : undefined;
  };
  return {
    width: attr("width", LENGTH),
    height: attr("height", LENGTH),
    viewBox: attr("viewBox", VIEWBOX),
  };
}

const N = String.raw`-?\d+(?:\.\d+)?`;
const COLOR = String.raw`#[0-9a-f]{6}`;
const GLYPH = String.raw`#f\d+g\d+`;
const PAGE_LINES: RegExp[] = [
  new RegExp(
    String.raw`^<svg xmlns="http://www\.w3\.org/2000/svg" viewBox="0 0 ${N} ${N}" width="${N}pt" height="${N}pt">$`,
  ),
  new RegExp(`^<rect width="${N}" height="${N}" fill="#fff"/>$`),
  /^<defs>$/,
];
const DEF = /^<path id="f\d+g\d+" d="[MLQCZ0-9 ,.-]*"\/>$/;
const RECT = new RegExp(`^<rect x="${N}" y="${N}" width="${N}" height="${N}" fill="${COLOR}"/>$`);
const USE = String.raw`<use href="${GLYPH}" transform="translate\(${N} ${N}\) scale\(${N} -${N}\)"/>`;
const RUN = new RegExp(`^<g fill="${COLOR}">(?:${USE})*</g>$`);
const IMAGE = new RegExp(
  `^<image x="${N}" y="${N}" width="${N}" height="${N}" preserveAspectRatio="none" href="data:(image/png|image/jpeg|image/svg\\+xml);base64,([A-Za-z0-9+/]*={0,2})"/>$`,
);

/**
 * Whether `svg` is a page as the module's writer draws it: a white sheet,
 * glyph outlines, filled rectangles, runs of glyphs and checked images. An SVG
 * image is allowed only as one of this module's own placeholders.
 */
export function checkPageSvg(svg: string): boolean {
  const lines = svg.split("\n");
  if (lines.pop() !== "") return false;
  if (lines.length < 5 || lines.at(-1) !== "</svg>") return false;
  for (let i = 0; i < 3; i++) if (!PAGE_LINES[i].test(lines[i])) return false;
  let i = 3;
  while (i < lines.length && DEF.test(lines[i])) i++;
  if (lines[i++] !== "</defs>") return false;
  for (; i < lines.length - 1; i++) {
    const line = lines[i];
    if (RECT.test(line) || RUN.test(line)) continue;
    const image = IMAGE.exec(line);
    if (!image) return false;
    if (image[1] === SVG_TYPE && !isPlaceholder(Buffer.from(image[2], "base64").toString("utf8")))
      return false;
  }
  return true;
}

const PLACEHOLDER = new RegExp(
  String.raw`^<svg xmlns="http://www\.w3\.org/2000/svg"(?: width="[\d.]+(?:px|pt|in|mm|cm)?")?(?: height="[\d.]+(?:px|pt|in|mm|cm)?")?(?: viewBox="[-\d., ]+")?><rect width="100%" height="100%" fill="#e6e6e6"/></svg>$`,
);
function isPlaceholder(svg: string): boolean {
  return PLACEHOLDER.test(svg);
}

/** What the module exports (`crates/pmd-web/src/module.rs`). */
interface EngineExports {
  memory: { buffer: ArrayBuffer };
  pmd_input(len: number): number;
  pmd_result(): number;
  pmd_result_len(): number;
  pmd_open(): number;
  pmd_page(index: number): number;
  pmd_record(): number;
  pmd_pdf(): number;
}

export class PmdEngineError extends Error {
  constructor(
    readonly kind: "trap" | "too-large" | "bad-output" | "refused",
    message: string,
  ) {
    super(message);
    this.name = "PmdEngineError";
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** What the module says of the file's own `%PMD:layout` section, and of the file. */
export interface PmdVerdict {
  valid: boolean;
  recorded: boolean;
  stale: boolean;
}

/** One file opened in its own instance of the module. */
export class PmdLayout {
  readonly info: PmdLayoutInfo;
  readonly verdict: PmdVerdict;
  #x: EngineExports;

  constructor(module: WasmModule, text: string) {
    // `{}`: the module imports nothing, and is given nothing.
    this.#x = new wasm.Instance(module, {}).exports as unknown as EngineExports;
    const bytes = encoder.encode(text);
    this.#call(() => {
      const at = this.#x.pmd_input(bytes.length);
      new Uint8Array(this.#x.memory.buffer, at, bytes.length).set(bytes);
      return 1;
    });
    const answer = this.#answer(() => this.#x.pmd_open());
    this.info = readInfo(answer);
    const { valid, recorded, stale } = JSON.parse(answer) as Partial<PmdVerdict>;
    // Strict on both sides: a missing field must never read as a good layout.
    this.verdict = { valid: valid === true, recorded: recorded === true, stale: stale !== false };
  }

  /** Page `index` (from 0) as SVG, checked. */
  page(index: number): string {
    if (!Number.isInteger(index) || index < 0 || index >= this.info.pages)
      throw new PmdEngineError("refused", "No such page.");
    const svg = this.#answer(() => this.#x.pmd_page(index));
    if (!checkPageSvg(svg))
      throw new PmdEngineError("bad-output", "The page was not drawn as expected.");
    return svg;
  }

  /** The layout section these pages give (LAYOUT 10), unchecked: read only for its numbers. */
  record(): string {
    return this.#answer(() => this.#x.pmd_record());
  }

  /**
   * The document as a PDF, unchecked: the caller runs `checkPdf` on it before
   * it leaves the worker. Bytes, not text, because a PDF is binary.
   */
  pdf(): Uint8Array {
    return this.#answerBytes(() => this.#x.pmd_pdf());
  }

  /** Run a call into the module; a trap (a panic, or the memory cap) is the module's failure. */
  #call(fn: () => number): number {
    try {
      return fn();
    } catch (err) {
      if (err instanceof wasm.RuntimeError) throw new PmdEngineError("trap", err.message);
      throw err;
    }
  }

  #answer(fn: () => number): string {
    const { ok, bytes } = this.#result(fn);
    const text = decoder.decode(bytes);
    if (!ok) throw new PmdEngineError("refused", text.slice(0, 500));
    return text;
  }

  #answerBytes(fn: () => number): Uint8Array {
    const { ok, bytes } = this.#result(fn);
    // A refusal is the module's message, as text; a success is copied out of
    // the module's memory, which the next call may overwrite or grow.
    if (!ok) throw new PmdEngineError("refused", decoder.decode(bytes).slice(0, 500));
    return bytes.slice();
  }

  #result(fn: () => number): { ok: number; bytes: Uint8Array } {
    const ok = this.#call(fn);
    const len = this.#x.pmd_result_len();
    if (len > MAX_ENGINE_ANSWER_BYTES)
      throw new PmdEngineError("too-large", "The answer is too large.");
    // The memory may have grown during the call, so its buffer is read after it.
    return { ok, bytes: new Uint8Array(this.#x.memory.buffer, this.#x.pmd_result(), len) };
  }
}

/** The fields Tandem uses from `pmd_open`'s JSON, each checked for its type. */
export function readInfo(json: string): PmdLayoutInfo {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new PmdEngineError("bad-output", "The module's answer is not JSON.");
  }
  if (parsed === null || typeof parsed !== "object")
    throw new PmdEngineError("bad-output", "The module's answer is not an object.");
  const raw = parsed as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const pages = Number.isInteger(raw.pages) ? (raw.pages as number) : 0;
  const labels = Array.isArray(raw.labels)
    ? raw.labels.filter((l): l is string => typeof l === "string").slice(0, pages)
    : [];
  const problems = Array.isArray(raw.problems)
    ? raw.problems.slice(0, 100).flatMap(readProblem)
    : [];
  return { pages, width: num(raw.width), height: num(raw.height), labels, problems };
}

function readProblem(p: unknown): PmdLayoutProblem[] {
  const x = p as Partial<PmdLayoutProblem> | null;
  if (typeof x !== "object" || x === null || typeof x.code !== "string") return [];
  const message = typeof x.message === "string" ? x.message.slice(0, 500) : "";
  return [
    {
      line: Number.isInteger(x.line) && (x.line as number) >= 0 ? (x.line as number) : 0,
      code: x.code.slice(0, 64),
      // The engine spells out hidden text (SPEC 4) in its message, and quotes the
      // file in others: what can't be seen stops here.
      message: x.code === "hidden-text" || holdsUnseen(message) ? "" : message,
      warning: x.warning === true,
    },
  ];
}
