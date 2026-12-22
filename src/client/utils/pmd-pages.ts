import { API_PMD_PAGE, API_PMD_PAGES } from "../../shared/api-paths.js";
import { API_BASE } from "./fileUpload.js";

/**
 * The Pages view's reads (pmd-render page-layout plan, PR 2): an open `.pmd`
 * laid out into real pages by the server, from the file as last saved.
 */

export interface PmdPagesProblem {
  line: number;
  code: string;
  message: string;
  warning: boolean;
}

export interface PmdPages {
  key: string;
  pages: number;
  /** Page size in points (1/72 inch). */
  width: number;
  height: number;
  labels: string[];
  problems: PmdPagesProblem[];
  /** Images left out of the pages (an SVG, or one that failed Tandem's checks). */
  replacedImages: number;
}

/** Why the pages are not shown: the file's own failure, its size, or the server. */
export type PmdPagesRefusal = "cannot-lay-out" | "too-large" | "unavailable";

const KEY = /^[0-9a-f]{64}:[0-9a-f]{16}$/;

function isProblem(p: unknown): p is PmdPagesProblem {
  const x = p as Partial<PmdPagesProblem> | null;
  return (
    typeof x === "object" &&
    x !== null &&
    Number.isInteger(x.line) &&
    typeof x.code === "string" &&
    typeof x.message === "string" &&
    typeof x.warning === "boolean"
  );
}

/** Read the server's answer, keeping only what has the expected shape. */
export function readPages(data: unknown): PmdPages | null {
  const d = data as Partial<PmdPages> | null;
  if (typeof d !== "object" || d === null) return null;
  if (typeof d.key !== "string" || !KEY.test(d.key)) return null;
  const pages = d.pages;
  if (!Number.isInteger(pages) || (pages as number) < 0) return null;
  const size = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0;
  if ((pages as number) > 0 && (!size(d.width) || !size(d.height))) return null;
  const labels = Array.isArray(d.labels) ? d.labels.map((l) => String(l)) : [];
  return {
    key: d.key,
    pages: pages as number,
    width: size(d.width) ? (d.width as number) : 0,
    height: size(d.height) ? (d.height as number) : 0,
    labels,
    problems: Array.isArray(d.problems) ? d.problems.filter(isProblem) : [],
    replacedImages: Number.isInteger(d.replacedImages) ? (d.replacedImages as number) : 0,
  };
}

function refusal(status: number): PmdPagesRefusal {
  if (status === 413) return "too-large";
  if (status === 422) return "cannot-lay-out";
  return "unavailable";
}

export async function fetchPmdPages(
  documentId: string,
): Promise<{ ok: true; pages: PmdPages } | { ok: false; refusal: PmdPagesRefusal }> {
  try {
    const res = await fetch(
      `${API_BASE}${API_PMD_PAGES}?documentId=${encodeURIComponent(documentId)}`,
    );
    if (!res.ok) return { ok: false, refusal: refusal(res.status) };
    const pages = readPages(await res.json());
    return pages ? { ok: true, pages } : { ok: false, refusal: "unavailable" };
  } catch {
    return { ok: false, refusal: "unavailable" };
  }
}

/**
 * One page as an SVG blob URL for an `<img>` (which runs no script and loads
 * nothing), or "stale" when the file changed since `key` was laid out.
 * The caller revokes the URL.
 */
export async function fetchPmdPage(
  documentId: string,
  key: string,
  n: number,
): Promise<string | "stale" | null> {
  try {
    const q = `documentId=${encodeURIComponent(documentId)}&key=${encodeURIComponent(key)}&n=${n}`;
    const res = await fetch(`${API_BASE}${API_PMD_PAGE}?${q}`);
    if (res.status === 409) return "stale";
    if (!res.ok) return null;
    const { svg } = (await res.json()) as { svg?: unknown };
    if (typeof svg !== "string" || !svg.startsWith("<svg ")) return null;
    return URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  } catch {
    return null;
  }
}

/** What the banner over the pages says, in order; empty when there is nothing to say. */
export function pagesNotices(p: PmdPages): string[] {
  const notes: string[] = [];
  if (p.pages === 0) {
    const noFont = p.problems.some((x) => x.code === "no-font");
    notes.push(
      noFont
        ? "This file has no fonts of its own, so it has no pages to show. Portable Markdown lays pages out only with the fonts a file carries."
        : "This file has no pages to show.",
    );
  }
  if (p.replacedImages > 0) {
    notes.push(
      p.replacedImages === 1
        ? "One image is shown as a grey box: Tandem shows only PNG and JPEG images it has checked."
        : `${p.replacedImages} images are shown as grey boxes: Tandem shows only PNG and JPEG images it has checked.`,
    );
  }
  const errors = p.problems.filter((x) => !x.warning && x.code !== "no-font").length;
  if (errors > 0) {
    notes.push(
      errors === 1
        ? "The layout found one problem in this file, so some of it may not look as its author meant."
        : `The layout found ${errors} problems in this file, so some of it may not look as its author meant.`,
    );
  }
  return notes;
}

export const REFUSAL_TEXT: Record<PmdPagesRefusal, string> = {
  "cannot-lay-out": "This file couldn't be laid out into pages.",
  "too-large": "This file is too large to lay out into pages.",
  unavailable: "Pages aren't available right now. Try again in a moment.",
};
