/**
 * The shared half of Tandem's walker over the three layout tables (GSUB,
 * GPOS, GDEF) that HarfBuzz re-serializes for the font rebuild (ADR-063 rule
 * 5): bounds-checked access to one table, Coverage and ClassDef, the script,
 * feature and lookup lists, and the lookup records of contextual rules.
 *
 * The walker checks values, not only offsets: every format is a known one,
 * every glyph id is below the face's glyph count, every count agrees with the
 * array or coverage it describes, every index is below what it indexes.
 * A few fields are cleaned in place rather than refused (feature parameters,
 * a LangSys's reserved lookup order); the table-specific walkers clean
 * device tables and hinting anchors the same way. Anything else unexpected
 * refuses the face.
 *
 * Work is bounded: each object is walked once per constraint it is checked
 * against (`once`), every record read is counted (`tick`), and the count is
 * capped by the table's size, so a crafted offset graph cannot make the walk
 * cost more than a few passes over the bytes.
 */

import { refuse } from "./sfnt.js";

/** LookupFlag bits 5-7 are reserved. */
const LOOKUP_FLAG_RESERVED = 0x00e0;
const USE_MARK_FILTERING_SET = 0x0010;
/**
 * How deep contextual lookups may call each other: the engine's own limit
 * (harfrust's `MAX_NESTING_LEVEL`). A cycle is still refused, although the
 * engine would stop it at that depth, because no face seen needs one.
 */
const MAX_NESTING = 64;

/** One layout table, mutable, with its walk's state. */
export class LayoutTable {
  private readonly view: DataView;
  private readonly seen = new Map<string, number>();
  /** Each Coverage's glyphs, listed once however many subtables share it. */
  readonly coverageLists = new Map<number, number[]>();
  private work = 0;
  private readonly maxWork: number;
  /** Lookup index to the lookups its contextual rules call. */
  readonly calls = new Map<number, Set<number>>();
  /** The lookup whose subtables are being walked. */
  current = -1;
  lookupCount = 0;

  constructor(
    readonly bytes: Uint8Array,
    readonly tag: string,
    readonly numGlyphs: number,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.maxWork = 4 * bytes.length + 65_536;
  }

  need(at: number, size: number): void {
    if (!Number.isInteger(at) || at < 0 || at + size > this.bytes.length) {
      refuse("layout-bounds", `${this.tag} at ${at}+${size}`);
    }
  }
  u16(at: number): number {
    this.need(at, 2);
    return this.view.getUint16(at);
  }
  i16(at: number): number {
    this.need(at, 2);
    return this.view.getInt16(at);
  }
  u32(at: number): number {
    this.need(at, 4);
    return this.view.getUint32(at);
  }
  set16(at: number, value: number): void {
    this.need(at, 2);
    this.view.setUint16(at, value);
  }
  /** The object a 16-bit offset at `at` points to from `base`, or 0 for a null offset. */
  off16(base: number, at: number): number {
    const o = this.u16(at);
    return o === 0 ? 0 : this.target(base + o);
  }
  /** As `off16`, but a null offset refuses. */
  req16(base: number, at: number): number {
    const o = this.off16(base, at);
    if (o === 0) refuse("layout-null-offset", `${this.tag} at ${at}`);
    return o;
  }
  off32(base: number, at: number): number {
    const o = this.u32(at);
    return o === 0 ? 0 : this.target(base + o);
  }
  private target(at: number): number {
    this.need(at, 2);
    return at;
  }
  /** Counts `n` records read; past the table's budget the face is refused. */
  tick(n = 1): void {
    this.work += n;
    if (this.work > this.maxWork) refuse("layout-work", this.tag);
  }
  /**
   * The cached result of checking the object at `key`, or `undefined` the
   * first time (the caller then checks it and calls `remember`).
   */
  recall(key: string): number | undefined {
    return this.seen.get(key);
  }
  remember(key: string, value: number): number {
    this.seen.set(key, value);
    return value;
  }
  glyph(at: number): number {
    const g = this.u16(at);
    if (g >= this.numGlyphs) refuse("layout-glyph", `${this.tag} at ${at}`);
    return g;
  }
  /** `count` glyph ids from `at`, each checked. */
  glyphs(at: number, count: number): void {
    this.need(at, 2 * count);
    this.tick(count);
    for (let i = 0; i < count; i++) this.glyph(at + 2 * i);
  }
}

/** A Coverage table's glyph count; glyphs sorted, unique and in range. */
export function coverage(t: LayoutTable, at: number): number {
  const known = t.recall(`cov:${at}`);
  if (known !== undefined) return known;
  const format = t.u16(at);
  let count = 0;
  if (format === 1) count = coverage1(t, at);
  else if (format === 2) count = coverage2(t, at);
  else refuse("layout-coverage-format", String(format));
  return t.remember(`cov:${at}`, count);
}

function coverage1(t: LayoutTable, at: number): number {
  const count = t.u16(at + 2);
  t.need(at + 4, 2 * count);
  t.tick(count);
  let previous = -1;
  for (let i = 0; i < count; i++) {
    const g = t.glyph(at + 4 + 2 * i);
    if (g <= previous) refuse("layout-coverage-order");
    previous = g;
  }
  return count;
}

function coverage2(t: LayoutTable, at: number): number {
  const ranges = t.u16(at + 2);
  t.need(at + 4, 6 * ranges);
  t.tick(ranges);
  let previous = -1;
  let total = 0;
  for (let i = 0; i < ranges; i++) {
    const r = at + 4 + 6 * i;
    const start = t.glyph(r);
    const end = t.glyph(r + 2);
    if (start > end || start <= previous) refuse("layout-coverage-order");
    if (t.u16(r + 4) !== total) refuse("layout-coverage-index");
    total += end - start + 1;
    previous = end;
  }
  return total;
}

/** Every glyph a Coverage table covers, in coverage order (after `coverage` checked it). */
export function coveredGlyphs(t: LayoutTable, at: number): number[] {
  const out: number[] = [];
  if (t.u16(at) === 1) {
    for (let i = 0; i < t.u16(at + 2); i++) out.push(t.u16(at + 4 + 2 * i));
    t.tick(out.length);
    return out;
  }
  for (let i = 0; i < t.u16(at + 2); i++) {
    const r = at + 4 + 6 * i;
    for (let g = t.u16(r); g <= t.u16(r + 2); g++) out.push(g);
  }
  t.tick(out.length);
  return out;
}

/**
 * A checked Coverage's glyphs (sorted and unique), read and counted against
 * the budget once per table however many subtables share the Coverage.
 */
export function coverageList(t: LayoutTable, at: number): number[] {
  let list = t.coverageLists.get(at);
  if (!list) {
    list = coveredGlyphs(t, at);
    t.coverageLists.set(at, list);
  }
  return list;
}

/** How many of sorted `list`'s values lie in [lo, hi]. */
export function countInRange(list: number[], lo: number, hi: number): number {
  const first = (v: number) => {
    let a = 0;
    let b = list.length;
    while (a < b) {
      const m = (a + b) >> 1;
      if (list[m] < v) a = m + 1;
      else b = m;
    }
    return a;
  };
  return lo > hi ? 0 : first(hi + 1) - first(lo);
}

/** No bound on a ClassDef's class values (beyond 16 bits). */
export const ANY_CLASS = 0x10000;

/** A ClassDef table: glyphs in range, ranges sorted and disjoint, every class below `bound`. */
export function classDef(t: LayoutTable, at: number, bound: number): void {
  const key = `cd:${at}:${bound}`;
  if (t.recall(key) !== undefined) return;
  const format = t.u16(at);
  if (format === 1) classDef1(t, at, bound);
  else if (format === 2) classDef2(t, at, bound);
  else refuse("layout-classdef-format", String(format));
  t.remember(key, 0);
}

function classDef1(t: LayoutTable, at: number, bound: number): void {
  const start = t.u16(at + 2);
  const count = t.u16(at + 4);
  if (start + count > t.numGlyphs) refuse("layout-glyph", "classdef");
  t.need(at + 6, 2 * count);
  t.tick(count);
  for (let i = 0; i < count; i++) {
    if (t.u16(at + 6 + 2 * i) >= bound)
      refuse("layout-class", `${t.tag} classdef ${at} bound ${bound}`);
  }
}

function classDef2(t: LayoutTable, at: number, bound: number): void {
  const ranges = t.u16(at + 2);
  t.need(at + 4, 6 * ranges);
  t.tick(ranges);
  let previous = -1;
  for (let i = 0; i < ranges; i++) {
    const r = at + 4 + 6 * i;
    const start = t.glyph(r);
    const end = t.glyph(r + 2);
    if (start > end || start <= previous) refuse("layout-classdef-order");
    if (t.u16(r + 4) >= bound) refuse("layout-class", `${t.tag} classdef ${at} bound ${bound}`);
    previous = end;
  }
}

/** `count` 16-bit values from `at`, each below `bound`. */
export function indices(t: LayoutTable, at: number, count: number, bound: number): void {
  t.need(at, 2 * count);
  t.tick(count);
  for (let i = 0; i < count; i++) {
    if (t.u16(at + 2 * i) >= bound) refuse("layout-index", `${t.tag} at ${at} bound ${bound}`);
  }
}

/**
 * The SequenceLookupRecords of a contextual rule: each position inside the
 * rule's input and each lookup index in range, recorded as a call from the
 * current lookup.
 */
export function lookupRecords(t: LayoutTable, at: number, count: number, inputLength: number) {
  t.need(at, 4 * count);
  t.tick(count);
  let calls = t.calls.get(t.current);
  if (!calls) {
    calls = new Set();
    t.calls.set(t.current, calls);
  }
  for (let i = 0; i < count; i++) {
    if (t.u16(at + 4 * i) >= inputLength) refuse("layout-sequence-index");
    const lookup = t.u16(at + 4 * i + 2);
    if (lookup >= t.lookupCount) refuse("layout-lookup-index");
    calls.add(lookup);
  }
}

/** A subtable walker for one lookup type; `type` lets Extension pass the inner one. */
export type SubtableWalker = (t: LayoutTable, at: number, type: number) => void;

export interface LayoutSpec {
  /** Lookup types the engine supports, each with its walker. */
  walkers: Map<number, SubtableWalker>;
  /** The Extension lookup type (GSUB 7, GPOS 9). */
  extension: number;
  /** The contextual types, whose subtables record the lookups they call. */
  contextual: ReadonlySet<number>;
}

/**
 * A GSUB or GPOS table: version 1.0 (1.1 carries FeatureVariations, which a
 * rebuilt face never has), its three lists, and the call graph between its
 * contextual lookups, acyclic and at most `MAX_NESTING` deep.
 */
export function walkGsubGpos(t: LayoutTable, spec: LayoutSpec, markSets: number): void {
  if (t.u32(0) !== 0x00010000) refuse("layout-version", t.tag);
  const scripts = t.req16(0, 4);
  const features = t.req16(0, 6);
  const lookups = t.req16(0, 8);
  t.lookupCount = t.u16(lookups);
  const featureCount = t.u16(features);
  lookupList(t, lookups, spec, markSets);
  featureList(t, features);
  scriptList(t, scripts, featureCount);
  checkCalls(t);
}

function scriptList(t: LayoutTable, at: number, featureCount: number): void {
  const count = t.u16(at);
  t.need(at + 2, 6 * count);
  t.tick(count);
  for (let i = 0; i < count; i++) {
    const script = t.req16(at, at + 2 + 6 * i + 4);
    const langSysCount = t.u16(script + 2);
    t.need(script + 4, 6 * langSysCount);
    t.tick(langSysCount);
    const defaultLangSys = t.off16(script, script);
    if (defaultLangSys) langSys(t, defaultLangSys, featureCount);
    for (let j = 0; j < langSysCount; j++) {
      langSys(t, t.req16(script, script + 4 + 6 * j + 4), featureCount);
    }
  }
}

function langSys(t: LayoutTable, at: number, featureCount: number): void {
  if (t.recall(`ls:${at}`) !== undefined) return;
  t.set16(at, 0); // lookupOrderOffset, reserved
  const required = t.u16(at + 2);
  if (required !== 0xffff && required >= featureCount) refuse("layout-feature-index");
  indices(t, at + 6, t.u16(at + 4), featureCount);
  t.remember(`ls:${at}`, 0);
}

function featureList(t: LayoutTable, at: number): void {
  const count = t.u16(at);
  t.need(at + 2, 6 * count);
  t.tick(count);
  for (let i = 0; i < count; i++) {
    const feature = t.req16(at, at + 2 + 6 * i + 4);
    if (t.recall(`ft:${feature}`) !== undefined) continue;
    // Feature parameters (`size`, `ssXX`, `cvXX`) name strings this face's
    // `name` table does not have; the feature keeps working without them.
    t.set16(feature, 0);
    indices(t, feature + 4, t.u16(feature + 2), t.lookupCount);
    t.remember(`ft:${feature}`, 0);
  }
}

function lookupList(t: LayoutTable, at: number, spec: LayoutSpec, markSets: number): void {
  t.need(at + 2, 2 * t.lookupCount);
  t.tick(t.lookupCount);
  for (let i = 0; i < t.lookupCount; i++) {
    t.current = i;
    lookup(t, t.req16(at, at + 2 + 2 * i), spec, markSets);
  }
}

function lookup(t: LayoutTable, at: number, spec: LayoutSpec, markSets: number): void {
  const type = t.u16(at);
  const flag = t.u16(at + 2);
  const count = t.u16(at + 4);
  if (flag & LOOKUP_FLAG_RESERVED) refuse("layout-lookup-flag");
  if (flag & USE_MARK_FILTERING_SET && t.u16(at + 6 + 2 * count) >= markSets) {
    refuse("layout-mark-set");
  }
  t.need(at + 6, 2 * count);
  t.tick(count);
  if (type === spec.extension) {
    extension(t, at, count, spec);
    return;
  }
  const walk = spec.walkers.get(type) ?? refuse("layout-lookup-type", `${t.tag} ${type}`);
  const perLookup = spec.contextual.has(type);
  for (let i = 0; i < count; i++) walkOnce(t, t.req16(at, at + 6 + 2 * i), type, walk, perLookup);
}

/** Extension subtables: format 1, one inner type for the whole lookup, never Extension. */
function extension(t: LayoutTable, at: number, count: number, spec: LayoutSpec): void {
  let inner = -1;
  for (let i = 0; i < count; i++) {
    const ext = t.req16(at, at + 6 + 2 * i);
    if (t.u16(ext) !== 1) refuse("layout-extension-format");
    const type = t.u16(ext + 2);
    if (inner !== -1 && type !== inner) refuse("layout-extension-type");
    inner = type;
    const walk =
      type === spec.extension
        ? refuse("layout-extension-nested")
        : (spec.walkers.get(type) ?? refuse("layout-lookup-type", `${t.tag} ${type}`));
    const target = t.off32(ext, ext + 4);
    if (target === 0) refuse("layout-null-offset", "extension");
    walkOnce(t, target, type, walk, spec.contextual.has(type));
  }
}

/**
 * A subtable walked once, however many lookups share it (HarfBuzz stores
 * identical subtables once). Its checks do not depend on the lookup, but a
 * contextual subtable's recorded calls do, so that kind is walked once per
 * lookup that holds it.
 */
function walkOnce(
  t: LayoutTable,
  at: number,
  type: number,
  walk: SubtableWalker,
  perLookup: boolean,
): void {
  const key = `st:${at}:${type}:${perLookup ? t.current : ""}`;
  if (t.recall(key) !== undefined) return;
  t.remember(key, 0);
  walk(t, at, type);
}

/** The lookups contextual rules call form no cycle, and nest at most `MAX_NESTING` deep. */
function checkCalls(t: LayoutTable): void {
  const depth = new Map<number, number>();
  const visiting = new Set<number>();
  const visit = (lookup: number): number => {
    const known = depth.get(lookup);
    if (known !== undefined) return known;
    if (visiting.has(lookup)) refuse("layout-lookup-cycle", String(lookup));
    if (visiting.size > MAX_NESTING) refuse("layout-lookup-depth");
    visiting.add(lookup);
    let d = 0;
    for (const callee of t.calls.get(lookup) ?? []) d = Math.max(d, visit(callee) + 1);
    visiting.delete(lookup);
    if (d > MAX_NESTING) refuse("layout-lookup-depth");
    depth.set(lookup, d);
    return d;
  };
  for (const lookup of t.calls.keys()) visit(lookup);
}
