/**
 * Contextual and chained contextual subtables, shared by GSUB (types 5 and 6)
 * and GPOS (types 7 and 8): the three formats of each, every glyph, class and
 * coverage checked, and each rule's lookup records recorded as calls (see
 * `layout-common.ts`).
 */

import {
  ANY_CLASS,
  classDef,
  coverage,
  indices,
  type LayoutTable,
  lookupRecords,
} from "./layout-common.js";
import { refuse } from "./sfnt.js";

export function context(t: LayoutTable, at: number): void {
  const format = t.u16(at);
  if (format === 1) context1(t, at);
  else if (format === 2) context2(t, at);
  else if (format === 3) context3(t, at);
  else refuse("layout-context-format", String(format));
}

export function chainContext(t: LayoutTable, at: number): void {
  const format = t.u16(at);
  if (format === 1) chain1(t, at);
  else if (format === 2) chain2(t, at);
  else if (format === 3) chain3(t, at);
  else refuse("layout-chain-format", String(format));
}

/**
 * The rule sets of a format 1 or 2 subtable: `count` nullable offsets at
 * `at`, each walked by `rule`. A set many indices share (HarfBuzz stores
 * identical objects once) is walked once per lookup and kind of rule, as
 * PairPos sets are, so sharing costs no more than the bytes it saves; per
 * lookup because the walk records the lookups its rules call.
 */
function ruleSets(
  t: LayoutTable,
  kind: string,
  base: number,
  at: number,
  count: number,
  rule: (rule: number) => void,
): void {
  t.need(at, 2 * count);
  t.tick(count);
  for (let i = 0; i < count; i++) {
    const set = t.off16(base, at + 2 * i);
    if (set === 0) continue;
    const key = `rs:${kind}:${t.current}:${set}`;
    if (t.recall(key) !== undefined) continue;
    const rules = t.u16(set);
    t.need(set + 2, 2 * rules);
    t.tick(rules);
    for (let j = 0; j < rules; j++) rule(t.req16(set, set + 2 + 2 * j));
    t.remember(key, 0);
  }
}

/**
 * Glyphs (format 1) or classes (format 2) for a rule's sequence. A class
 * value has no bound: one that no glyph carries never matches, which fonts
 * rely on (DejaVu and FreeFont use classes past the rule-set count).
 */
type Items = (at: number, count: number) => void;

function glyphItems(t: LayoutTable): Items {
  return (at, count) => t.glyphs(at, count);
}

function classItems(t: LayoutTable): Items {
  return (at, count) => indices(t, at, count, ANY_CLASS);
}

/** A Rule or ClassRule: input length, then the input after its first item, then the records. */
function rule(t: LayoutTable, at: number, input: Items): void {
  const length = t.u16(at);
  const records = t.u16(at + 2);
  if (length === 0) refuse("layout-rule-empty");
  input(at + 4, length - 1);
  lookupRecords(t, at + 4 + 2 * (length - 1), records, length);
}

function context1(t: LayoutTable, at: number): void {
  const count = coverage(t, t.req16(at, at + 2));
  if (t.u16(at + 4) !== count) refuse("layout-count", "context 1");
  ruleSets(t, "c1", at, at + 6, count, (r) => rule(t, r, glyphItems(t)));
}

function context2(t: LayoutTable, at: number): void {
  coverage(t, t.req16(at, at + 2));
  const sets = t.u16(at + 6);
  // A class with no rule set (at or past `sets`) is legal and matches nothing.
  classDef(t, t.req16(at, at + 4), ANY_CLASS);
  ruleSets(t, "c2", at, at + 8, sets, (r) => rule(t, r, classItems(t)));
}

function context3(t: LayoutTable, at: number): void {
  const length = t.u16(at + 2);
  const records = t.u16(at + 4);
  if (length === 0) refuse("layout-rule-empty");
  coverages(t, at, at + 6, length);
  lookupRecords(t, at + 6 + 2 * length, records, length);
}

/** `count` non-null Coverage offsets from `base`, each checked. */
function coverages(t: LayoutTable, base: number, at: number, count: number): void {
  t.need(at, 2 * count);
  t.tick(count);
  for (let i = 0; i < count; i++) coverage(t, t.req16(base, at + 2 * i));
}

/** A ChainRule or ChainClassRule: backtrack, input, lookahead, records. */
function chainRule(t: LayoutTable, at: number, context: Items, input: Items): void {
  let p = at;
  const backtrack = t.u16(p);
  context(p + 2, backtrack);
  p += 2 + 2 * backtrack;
  const length = t.u16(p);
  if (length === 0) refuse("layout-rule-empty");
  input(p + 2, length - 1);
  p += 2 + 2 * (length - 1);
  const lookahead = t.u16(p);
  context(p + 2, lookahead);
  p += 2 + 2 * lookahead;
  lookupRecords(t, p + 2, t.u16(p), length);
}

function chain1(t: LayoutTable, at: number): void {
  const count = coverage(t, t.req16(at, at + 2));
  if (t.u16(at + 4) !== count) refuse("layout-count", "chain 1");
  const glyphs = glyphItems(t);
  ruleSets(t, "h1", at, at + 6, count, (r) => chainRule(t, r, glyphs, glyphs));
}

function chain2(t: LayoutTable, at: number): void {
  coverage(t, t.req16(at, at + 2));
  const sets = t.u16(at + 10);
  const backtrack = t.off16(at, at + 4);
  if (backtrack) classDef(t, backtrack, ANY_CLASS);
  classDef(t, t.req16(at, at + 6), ANY_CLASS);
  const lookahead = t.off16(at, at + 8);
  if (lookahead) classDef(t, lookahead, ANY_CLASS);
  const classes = classItems(t);
  ruleSets(t, "h2", at, at + 12, sets, (r) => chainRule(t, r, classes, classes));
}

function chain3(t: LayoutTable, at: number): void {
  let p = at + 2;
  const backtrack = t.u16(p);
  coverages(t, at, p + 2, backtrack);
  p += 2 + 2 * backtrack;
  const length = t.u16(p);
  if (length === 0) refuse("layout-rule-empty");
  coverages(t, at, p + 2, length);
  p += 2 + 2 * length;
  const lookahead = t.u16(p);
  coverages(t, at, p + 2, lookahead);
  p += 2 + 2 * lookahead;
  lookupRecords(t, p + 2, t.u16(p), length);
}
