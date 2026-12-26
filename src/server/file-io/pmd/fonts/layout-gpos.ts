/**
 * GPOS's lookup types for the layout walker (see `layout-common.ts`): every
 * type the engine supports, 1 to 9, with 9 (Extension) handled by the common
 * lookup walk.
 *
 * Hinting is cleaned in place, never passed on: every device-table offset in a
 * value record is set to 0 (the value record keeps its size and format), and
 * an anchor of format 2 (a contour point) or 3 (device tables) is rewritten
 * as format 1, its plain coordinates.
 */

import { classDef, coverage, type LayoutSpec, type LayoutTable } from "./layout-common.js";
import { chainContext, context } from "./layout-context.js";
import { refuse } from "./sfnt.js";

const VALUE_RESERVED = 0xff00;
const DEVICE_BITS = 0x00f0;

/** The byte size of a value record of `format`; reserved bits refuse. */
function valueSize(format: number): number {
  if (format & VALUE_RESERVED) refuse("layout-value-format");
  let bits = 0;
  for (let f = format; f; f >>= 1) bits += f & 1;
  return 2 * bits;
}

/** Sets the device offsets of the value record at `at` to 0. */
function clearDevices(t: LayoutTable, at: number, format: number): void {
  if (!(format & DEVICE_BITS)) return;
  let p = at;
  for (let bit = 1; bit <= 0x80; bit <<= 1) {
    if (!(format & bit)) continue;
    if (bit & DEVICE_BITS) t.set16(p, 0);
    p += 2;
  }
}

/** `count` value records of `format` from `at`, each `stride` bytes apart. */
function valueRecords(t: LayoutTable, at: number, count: number, format: number, stride = 0) {
  const size = valueSize(format);
  const step = stride || size;
  if (count > 0) t.need(at, step * (count - 1) + size);
  if (!(format & DEVICE_BITS)) return;
  t.tick(count);
  for (let i = 0; i < count; i++) clearDevices(t, at + step * i, format);
}

function format1(t: LayoutTable, at: number, what: string): void {
  if (t.u16(at) !== 1) refuse("layout-format", what);
}

function single(t: LayoutTable, at: number): void {
  const format = t.u16(at);
  const count = coverage(t, t.req16(at, at + 2));
  const values = t.u16(at + 4);
  if (format === 1) valueRecords(t, at + 6, 1, values);
  else if (format === 2) {
    if (t.u16(at + 6) !== count) refuse("layout-count", "single pos");
    valueRecords(t, at + 8, count, values);
  } else refuse("layout-format", "single pos");
}

function pair(t: LayoutTable, at: number): void {
  const format = t.u16(at);
  if (format === 1) pair1(t, at);
  else if (format === 2) pair2(t, at);
  else refuse("layout-format", "pair pos");
}

function pair1(t: LayoutTable, at: number): void {
  const count = coverage(t, t.req16(at, at + 2));
  const f1 = t.u16(at + 4);
  const f2 = t.u16(at + 6);
  const s1 = valueSize(f1);
  const record = 2 + s1 + valueSize(f2);
  if (t.u16(at + 8) !== count) refuse("layout-count", "pair sets");
  t.need(at + 10, 2 * count);
  t.tick(count);
  for (let i = 0; i < count; i++) {
    const set = t.req16(at, at + 10 + 2 * i);
    if (t.recall(`ps:${set}:${f1}:${f2}`) !== undefined) continue;
    const pairs = t.u16(set);
    t.need(set + 2, record * pairs);
    t.tick(pairs);
    for (let j = 0; j < pairs; j++) t.glyph(set + 2 + record * j);
    valueRecords(t, set + 4, pairs, f1, record);
    valueRecords(t, set + 4 + s1, pairs, f2, record);
    t.remember(`ps:${set}:${f1}:${f2}`, 0);
  }
}

function pair2(t: LayoutTable, at: number): void {
  const covered = coverage(t, t.req16(at, at + 2));
  const f1 = t.u16(at + 4);
  const f2 = t.u16(at + 6);
  const class1 = t.u16(at + 12);
  const class2 = t.u16(at + 14);
  // A glyph no ClassDef names is class 0, so class 0 must have records too.
  if (covered > 0 && (class1 === 0 || class2 === 0)) refuse("layout-count", "pair 2 classes");
  classDef(t, t.req16(at, at + 8), class1);
  classDef(t, t.req16(at, at + 10), class2);
  const s1 = valueSize(f1);
  const record = s1 + valueSize(f2);
  const count = class1 * class2;
  valueRecords(t, at + 16, count, f1, record);
  valueRecords(t, at + 16 + s1, count, f2, record);
}

/** An anchor; formats 2 and 3 are rewritten as format 1. */
function anchor(t: LayoutTable, at: number): void {
  if (t.recall(`an:${at}`) !== undefined) return;
  const format = t.u16(at);
  if (format < 1 || format > 3) refuse("layout-anchor-format", String(format));
  t.need(at, 6);
  t.set16(at, 1);
  t.remember(`an:${at}`, 0);
}

/** `count` nullable anchor offsets from `base`, starting at `at`, `stride` bytes apart. */
function anchors(t: LayoutTable, base: number, at: number, count: number, stride = 2): void {
  if (count > 0) t.need(at, stride * (count - 1) + 2);
  t.tick(count);
  for (let i = 0; i < count; i++) {
    const a = t.off16(base, at + stride * i);
    if (a) anchor(t, a);
  }
}

function cursive(t: LayoutTable, at: number): void {
  format1(t, at, "cursive");
  const count = coverage(t, t.req16(at, at + 2));
  if (t.u16(at + 4) !== count) refuse("layout-count", "cursive");
  anchors(t, at, at + 6, count, 4);
  anchors(t, at, at + 8, count, 4);
}

/** A MarkArray: one record per covered mark, each class below `classes`. */
function markArray(t: LayoutTable, at: number, marks: number, classes: number): void {
  if (t.u16(at) !== marks) refuse("layout-count", "mark array");
  t.need(at + 2, 4 * marks);
  t.tick(marks);
  for (let i = 0; i < marks; i++) {
    if (t.u16(at + 2 + 4 * i) >= classes) refuse("layout-class", "mark");
    anchor(t, t.req16(at, at + 4 + 4 * i));
  }
}

/** A BaseArray or Mark2Array: `rows` rows of `classes` nullable anchors. */
function anchorMatrix(t: LayoutTable, at: number, rows: number, classes: number): void {
  if (t.u16(at) !== rows) refuse("layout-count", "anchor rows");
  anchors(t, at, at + 2, rows * classes);
}

/** MarkBase (4) and MarkMark (6), which share one layout. */
function markAttach(t: LayoutTable, at: number): void {
  format1(t, at, "mark attachment");
  const marks = coverage(t, t.req16(at, at + 2));
  const bases = coverage(t, t.req16(at, at + 4));
  const classes = t.u16(at + 6);
  markArray(t, t.req16(at, at + 8), marks, classes);
  anchorMatrix(t, t.req16(at, at + 10), bases, classes);
}

function markLigature(t: LayoutTable, at: number): void {
  format1(t, at, "mark ligature");
  const marks = coverage(t, t.req16(at, at + 2));
  const ligatures = coverage(t, t.req16(at, at + 4));
  const classes = t.u16(at + 6);
  markArray(t, t.req16(at, at + 8), marks, classes);
  const array = t.req16(at, at + 10);
  if (t.u16(array) !== ligatures) refuse("layout-count", "ligature array");
  t.need(array + 2, 2 * ligatures);
  t.tick(ligatures);
  for (let i = 0; i < ligatures; i++) {
    const attach = t.req16(array, array + 2 + 2 * i);
    // Many ligatures may share one LigatureAttach: check it once.
    if (t.recall(`la:${attach}:${classes}`) !== undefined) continue;
    anchors(t, attach, attach + 2, t.u16(attach) * classes);
    t.remember(`la:${attach}:${classes}`, 0);
  }
}

export const GPOS: LayoutSpec = {
  extension: 9,
  contextual: new Set([7, 8]),
  walkers: new Map([
    [1, single],
    [2, pair],
    [3, cursive],
    [4, markAttach],
    [5, markLigature],
    [6, markAttach],
    [7, context],
    [8, chainContext],
  ]),
};
