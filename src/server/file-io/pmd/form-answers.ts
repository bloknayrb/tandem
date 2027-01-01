/**
 * What a save does with the answers in a `.pmd`'s form section (SPEC 2.3).
 *
 * An entry must name a field of the body (SPEC 4, `bad-form`), so an edit that
 * takes a field out leaves its answer behind and the file has no pages any
 * more. Such an entry goes with its field. The answer is nowhere but in the
 * file, so the save hands back what it took out, and puts it in again when the
 * field returns (`documents/pmd-kept-answers.ts` keeps it in between).
 */
import { attrValue, parseAttrBlock } from "../../../shared/pmd/attrs.js";
import { parseInlines } from "../../../shared/pmd/inlines.js";
import { scanRawRun } from "../../../shared/pmd/view.js";
import { MAX_FORM_ENTRIES } from "../../../shared/pmd/view-data.js";
import { type LeafBlock, type PmdBlock, parseBody } from "./blocks.js";
import { getSection, type PmdContainer, sectionSpan, withSection } from "./container.js";
import { readEntry } from "./view-data.js";

/** One line of the form section. Document text: never in a log or a notice. */
export type FormAnswer = [name: string, value: string];

/**
 * The answers in a whole `.pmd` that was read before, a version being restored:
 * the first to each name, as the pages show, and as many as they show. Line by
 * line on the main thread, as the section can be megabytes.
 */
export function answersIn(file: string): FormAnswer[] {
  // A lone CR is no line end (`parseContainer`), and one written into a file
  // would make it one Tandem refuses to save.
  const text = file.includes("\r") ? file.replaceAll("\r\n", "\n").replaceAll("\r", " ") : file;
  const span = sectionSpan(text, "form");
  // What follows the end marker is no part of the file.
  const end = text.indexOf("\n%PMD:end");
  if (!span || (end !== -1 && end < span.from - 1)) return [];
  const answers = new Map<string, string>();
  let at = text.indexOf("\n", span.from) + 1;
  while (at < span.to && answers.size < MAX_FORM_ENTRIES) {
    const next = text.indexOf("\n", at);
    const entry = readEntry(text.slice(at, next));
    if (entry && !answers.has(entry[0])) answers.set(entry[0], entry[1]);
    at = next + 1;
  }
  return [...answers];
}

interface Fields {
  text: Set<string>;
  check: Set<string>;
  /** The values each group of choices offers. */
  choice: Map<string, Set<string>>;
}

const FIELD_NAMES: ReadonlySet<string> = new Set(["field", "check", "choice"]);
const FIELD = /(?<![A-Za-z0-9:]):(field|check|choice)(?=\{)/g;

function noteField(into: Fields, kind: string, name?: string, value = ""): void {
  if (!name) return;
  if (kind === "field") into.text.add(name);
  else if (kind === "check") into.check.add(name);
  else if (kind === "choice") {
    into.choice.set(name, (into.choice.get(name) ?? new Set<string>()).add(value));
  }
}

/**
 * Every field the format reads, and anything else on any line that looks like
 * one: what must be gone before an answer is taken out. One counted here that
 * the format reads as text leaves the answer in the file, as it was; one
 * missed would delete an answer that is in use.
 */
function maybeFields(leaf: LeafBlock, into: Fields): void {
  if (leaf.node.type === "code") return;
  runsOf(leaf, into, true);
  for (const { text } of leaf.lines) {
    for (const m of text.matchAll(FIELD)) {
      const block = parseAttrBlock(text, m.index + m[0].length);
      if (block) noteField(into, m[1], attrValue(block, "name"), attrValue(block, "value"));
    }
  }
}

/** How deep in the brackets of other marks (`:mark[…]`) a field is looked for. */
const MAX_NESTING = 50;

/** The fields in a raw run. `labelled`: those with a `[label]` too, which the format refuses. */
function readRun(run: string, into: Fields, labelled: boolean, depth = 0): void {
  for (const p of scanRawRun(run)) {
    if (p.kind !== "directive") continue;
    const refused = p.content !== undefined && FIELD_NAMES.has(p.name);
    if (refused && !labelled) continue;
    noteField(into, p.name, p.fieldName, p.value);
    if (p.content && depth < MAX_NESTING) {
      readRun(run.slice(p.content.from, p.content.to), into, labelled, depth + 1);
    }
  }
}

function runsOf(leaf: LeafBlock, into: Fields, labelled: boolean): void {
  const visit = (nodes: readonly { type: string }[]) => {
    for (const n of nodes) {
      if ("children" in n) visit(n.children as { type: string }[]);
      if (n.type !== "html") continue;
      readRun((n as unknown as { value: string }).value, into, labelled);
    }
  };
  if (leaf.node.type !== "html") visit([leaf.node]);
  // A table kept raw: its rows were read for what is in them.
  else if (leaf.cells) for (const l of leaf.lines) visit(parseInlines(l.text).nodes);
}

/**
 * The fields the format reads, and not one typed as text or in a code span:
 * what an answer may be put back for, as one with no field makes the file not
 * valid.
 */
const readFields = (leaf: LeafBlock, into: Fields) => runsOf(leaf, into, false);

function fieldsOf(body: string, read: typeof maybeFields): Fields {
  const out: Fields = { text: new Set(), check: new Set(), choice: new Map() };
  const visit = (blocks: readonly PmdBlock[]) => {
    for (const b of blocks) {
      if (b.kind === "quote") visit(b.children);
      else if (b.kind === "list") for (const it of b.items) visit(it.children);
      else read(b, out);
    }
  };
  visit(parseBody(body).blocks);
  return out;
}

function fits([name, value]: FormAnswer, fields: Fields): boolean {
  if (fields.text.has(name)) return true;
  if (fields.check.has(name) && (value === "yes" || value === "no")) return true;
  return fields.choice.get(name)?.has(value) ?? false;
}

export interface AnswersSaved {
  container: PmdContainer;
  /** Taken out with their fields. */
  removed: FormAnswer[];
  /** Put back, of the ones the caller kept. */
  restored: FormAnswer[];
}

/**
 * Fit the form section to the new body. An entry that fitted no field of the
 * body on disk either is left alone: this edit did not break it.
 */
export function saveAnswers(
  container: PmdContainer,
  bodies: { old: string; new: string },
  kept: readonly FormAnswer[] = [],
): AnswersSaved {
  const lines = getSection(container, "form")?.lines ?? [];
  const none = { container, removed: [], restored: [] };
  if (kept.length === 0 && !lines.some((l) => readEntry(l))) return none;
  const now = fieldsOf(bodies.new, maybeFields);
  let before: Fields | undefined;
  const removed: FormAnswer[] = [];
  const names = new Set<string>();
  const out = lines.filter((line) => {
    const entry = readEntry(line);
    if (entry && !fits(entry, now)) {
      before ??= fieldsOf(bodies.old, maybeFields);
      if (fits(entry, before)) {
        removed.push(entry);
        return false;
      }
    }
    if (entry) names.add(entry[0]);
    return true;
  });
  const back = kept.filter((e) => !names.has(e[0]) && fits(e, now));
  const read = back.length > 0 ? fieldsOf(bodies.new, readFields) : now;
  const restored = back.filter((e) => fits(e, read));
  if (removed.length === 0 && restored.length === 0) return none;
  for (const [name, value] of restored) out.push(`${name}: ${value}`);
  return {
    container: withSection(container, "form", out.some((l) => l.trim() !== "") ? out : null),
    removed,
    restored,
  };
}
