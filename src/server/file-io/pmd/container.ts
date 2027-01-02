/**
 * The PMD container (SPEC 2): a header line `%PMD-<major>.<minor>`, then
 * sections, each opened by a line beginning `%PMD:`, closed by `%PMD:end`.
 *
 * Sections are found by their marker lines alone, without parsing what is
 * inside them, as the spec intends. Only the body is ever handed to an editor;
 * every other section is carried as its lines and written back unchanged, so a
 * font, an image, a form value or a recorded layout is never re-encoded.
 *
 * Linear in the file: one split, one pass.
 */

import { pushAll } from "./push-all.js";

export const PMD_SUPPORTED_VERSION = "0.1";

/**
 * The commit of github.com/portable-markdown/spec this implementation and the
 * vendored samples in tests/fixtures/pmd/ follow. A scheduled Claude task kept
 * outside this repository (not a GitHub workflow) compares it with the spec's
 * main branch on weekdays and opens a "PMD spec:" PR that moves it; it never
 * merges one.
 */
export const PMD_SPEC_COMMIT = "f9eb62ba6b1797c403675a2c0bd06a3ba322ded2";

/** Section names in the order the spec requires them. */
const ORDER = [
  "meta",
  "body",
  "style",
  "asset",
  "layout",
  "form",
  "comments",
  "signature",
] as const;
type SectionName = (typeof ORDER)[number];
const REPEATABLE = new Set<SectionName>(["asset"]);
const REQUIRED: SectionName[] = ["meta", "body"];

export interface PmdSection {
  name: SectionName;
  /** The full marker line, e.g. `%PMD:asset logo image/png base64`. */
  marker: string;
  /** The section's content lines, without their line feeds. */
  lines: string[];
  /** Line number of the marker in the file read (absent for a new section). */
  line?: number;
}

export interface PmdContainer {
  /** The header line, e.g. `%PMD-0.1`. */
  header: string;
  version: string;
  sections: PmdSection[];
}

export type PmdContainerError =
  | { code: "not-pmd" }
  | { code: "unsupported-version"; version: string }
  | { code: "bad-container"; line: number; reason: string };

/**
 * Conditions that make a file invalid PMD but still readable. Tandem opens such
 * a file and refuses to save into it rather than refusing to open it: Git's
 * `core.autocrlf` produces CR line ends on Windows, and a save would otherwise
 * "fix" bytes the user never touched.
 */
export interface PmdConditions {
  bom: boolean;
  cr: boolean;
  /** The file does not end with `%PMD:end` and a newline. */
  unterminated: boolean;
}

export type ParseContainerResult =
  | { ok: true; container: PmdContainer; conditions: PmdConditions }
  | { ok: false; error: PmdContainerError };

const HEADER = /^%PMD-(\d+)\.(\d+)$/;
export const MARKER_PREFIX = "%PMD:";

function sectionNameOf(marker: string): string {
  const rest = marker.slice(MARKER_PREFIX.length);
  const space = rest.indexOf(" ");
  return space === -1 ? rest : rest.slice(0, space);
}

/** Is this the first line of a PMD file? Cheap: reads the header only. */
export function looksLikePmd(text: string): boolean {
  const start = text.startsWith("\uFEFF") ? 1 : 0;
  const nl = text.indexOf("\n", start);
  const first = text.slice(start, nl === -1 ? text.length : nl).replace(/\r$/, "");
  return HEADER.test(first);
}

function checkOrder(sections: PmdSection[], endLine: number): PmdContainerError | null {
  let rank = -1;
  const seen = new Set<SectionName>();
  for (const s of sections) {
    const r = ORDER.indexOf(s.name);
    const repeated = seen.has(s.name) && !REPEATABLE.has(s.name);
    if (r < rank || repeated) {
      return {
        code: "bad-container",
        line: s.line ?? endLine,
        reason: repeated ? `section ${s.name} repeated` : `section ${s.name} out of order`,
      };
    }
    rank = r;
    seen.add(s.name);
  }
  for (const name of REQUIRED) {
    if (!seen.has(name)) {
      return { code: "bad-container", line: endLine, reason: `missing section ${name}` };
    }
  }
  return null;
}

function splitSections(
  lines: string[],
): { sections: PmdSection[]; endIndex: number } | PmdContainerError {
  const sections: PmdSection[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith(MARKER_PREFIX)) {
      if (sections.length === 0) {
        return { code: "bad-container", line: i + 1, reason: "content before the first section" };
      }
      sections[sections.length - 1].lines.push(line);
      continue;
    }
    const name = sectionNameOf(line);
    if (name === "end") return { sections, endIndex: i };
    if (!(ORDER as readonly string[]).includes(name)) {
      // The name is file text, perhaps from a section that never reaches a
      // reader (comments), and this message can reach Claude: never echoed.
      return { code: "bad-container", line: i + 1, reason: "unknown section" };
    }
    sections.push({ name: name as SectionName, marker: line, lines: [], line: i + 1 });
  }
  // A final line end leaves an empty last element that is no line of the file.
  const last = lines.length - (lines.length > 1 && lines[lines.length - 1] === "" ? 1 : 0);
  return { code: "bad-container", line: last, reason: "no %PMD:end" };
}

export function parseContainer(input: string): ParseContainerResult {
  const bom = input.startsWith("\uFEFF");
  const cr = input.includes("\r");
  let text = bom ? input.slice(1) : input;
  // A CRLF line end (Git's autocrlf) reads as LF. A lone CR is no line end:
  // splitting there would renumber every later line, so it stays a character
  // (the file is still refused for overwrite, as `cr` reports).
  if (cr) text = text.replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const header = HEADER.exec(lines[0]);
  if (!header) return { ok: false, error: { code: "not-pmd" } };
  const version = `${header[1]}.${header[2]}`;
  if (version !== PMD_SUPPORTED_VERSION) {
    return { ok: false, error: { code: "unsupported-version", version } };
  }
  const split = splitSections(lines);
  if ("code" in split) return { ok: false, error: split };
  const orderError = checkOrder(split.sections, split.endIndex + 1);
  if (orderError) return { ok: false, error: orderError };
  // The end line must be exactly `%PMD:end` (a save writes it so, which
  // would change a line the user never touched), and after it there must be
  // exactly the one newline, i.e. one empty string left by the split.
  const tail = lines.slice(split.endIndex + 1);
  const exactEnd = lines[split.endIndex] === "%PMD:end";
  const unterminated = !(exactEnd && tail.length === 1 && tail[0] === "");
  return {
    ok: true,
    container: { header: lines[0], version, sections: split.sections },
    conditions: { bom, cr, unterminated },
  };
}

/** Write a container back: LF line ends, no BOM, terminated by `%PMD:end\n`. */
export function serializeContainer(c: PmdContainer): string {
  const out: string[] = [c.header];
  for (const s of c.sections) {
    out.push(s.marker);
    pushAll(out, s.lines);
  }
  out.push("%PMD:end");
  return `${out.join("\n")}\n`;
}

export function getSection(c: PmdContainer, name: SectionName): PmdSection | undefined {
  return c.sections.find((s) => s.name === name);
}

/** The index of the first line only the file's own sections may have, or -1. */
export const reservedLineAt = (lines: readonly string[]): number =>
  lines.findIndex((l) => l.startsWith(MARKER_PREFIX));

/**
 * Where a file's `name` section first stands, marker and line ends included,
 * without splitting the file: it can be megabytes, and this runs on the main
 * thread. No line inside another section starts with `%PMD:`. For LF line ends.
 */
export function sectionSpan(
  text: string,
  name: SectionName,
): { from: number; to: number; firstLine: string } | undefined {
  const lineAt = (from: number) => text.slice(from, text.indexOf("\n", from));
  const opener = `\n${MARKER_PREFIX}${name}`;
  let at = text.indexOf(opener);
  while (at !== -1 && sectionNameOf(lineAt(at + 1)) !== name) {
    at = text.indexOf(opener, at + 1);
  }
  if (at === -1) return undefined;
  const end = text.indexOf(`\n${MARKER_PREFIX}`, at + 1);
  if (end === -1) return undefined;
  const marker = text.indexOf("\n", at + 1);
  const firstEnd = text.indexOf("\n", marker + 1);
  const firstLine = marker === end ? "" : text.slice(marker + 1, firstEnd);
  return { from: at + 1, to: end + 1, firstLine };
}

export const layoutSpan = (text: string) => sectionSpan(text, "layout");

/** The body of a whole file, as `bodyText` gives it. */
export function bodyOfFile(text: string): string | undefined {
  const span = sectionSpan(text, "body");
  if (!span) return undefined;
  const first = text.indexOf("\n", span.from) + 1;
  return first === span.to ? "" : text.slice(first, span.to - 1);
}

/** The file without its `%PMD:layout` section, to the byte. */
export function withoutLayout(text: string): string {
  const span = layoutSpan(text);
  return span ? text.slice(0, span.from) + text.slice(span.to) : text;
}

/** The body as text: its lines joined by LF, with no trailing newline added. */
export function bodyText(c: PmdContainer): string {
  return (getSection(c, "body")?.lines ?? []).join("\n");
}

/**
 * Replace one section's lines, or remove it (`null`), or insert it in its
 * ordered place when absent. Returns a new container; the input is not mutated.
 */
export function withSection(
  c: PmdContainer,
  name: SectionName,
  lines: string[] | null,
): PmdContainer {
  const sections = c.sections.filter((s) => s.name !== name || lines !== null);
  const existing = sections.find((s) => s.name === name);
  if (lines === null) return { ...c, sections };
  if (existing) {
    return { ...c, sections: sections.map((s) => (s === existing ? { ...s, lines } : s)) };
  }
  const rank = ORDER.indexOf(name);
  const at = sections.findIndex((s) => ORDER.indexOf(s.name) > rank);
  const section: PmdSection = { name, marker: `${MARKER_PREFIX}${name}`, lines };
  const next = [...sections];
  next.splice(at === -1 ? next.length : at, 0, section);
  return { ...c, sections: next };
}

/** What a change to the file did to the sections that vouch for the whole of it. */
export type StaleNotice = { kind: "layout-dropped" } | { kind: "signature-kept" };

/** A changed file: a recorded layout is stale (LAYOUT 10.3) and goes, a signature stays. */
export function withoutStale(c: PmdContainer): { container: PmdContainer; notices: StaleNotice[] } {
  const notices: StaleNotice[] = [];
  if (getSection(c, "layout")) notices.push({ kind: "layout-dropped" });
  if (getSection(c, "signature")) notices.push({ kind: "signature-kept" });
  return { container: withSection(c, "layout", null), notices };
}
