/**
 * A new `.pmd` from a converted document: meta, body, look, fonts, pictures.
 * The body is written by `savePmd`, the one writer of `.pmd` bodies, which
 * reads back what it wrote and refuses (`PmdSaveError`) if a word changed.
 */
import type { Root } from "mdast";
import type { CopyReport, PageSize, PictureReason } from "../../../../shared/pmd/copy.js";
import {
  bodyText,
  type PmdContainer,
  type PmdSection,
  parseContainer,
  serializeContainer,
  withSection,
} from "../container.js";
import { savePmd } from "../file.js";
import { base64Lines } from "../font-assets.js";
import { PmdSaveError } from "../save-error.js";
import { clearHiddenLines } from "./characters.js";
import { type Draft, isEmpty, type PictureAnswer, placePictures } from "./convert.js";
import { dropBadMarks } from "./marks.js";
import { count } from "./report.js";
import { starterFor } from "./starter.js";

/** A picture the caller read, already reduced to what a page needs of it. */
export type CopyPicture =
  | { url: string; type: "image/png" | "image/jpeg"; base64: string }
  | { url: string; reason: PictureReason };

export interface WrittenCopy {
  text: string;
  report: CopyReport;
}

const PICTURE_TYPES = ["image/png", "image/jpeg"];

/** Anything else here could end the asset and start a section of its own. */
const isPicture = (type: string, base64: string): boolean =>
  PICTURE_TYPES.includes(type) &&
  base64.length % 4 === 0 &&
  /^[A-Za-z0-9+/]+={0,2}$/.test(base64) &&
  !base64.endsWith("\n");

const assetSection = (id: string, type: string, base64: string): PmdSection => ({
  name: "asset",
  marker: `%PMD:asset ${id} ${type} base64`,
  lines: base64Lines(base64),
});

function metaLines({ meta }: Draft): string[] {
  return [
    `title: ${meta.title}`,
    ...meta.authors.map((a) => `author: ${a}`),
    ...(meta.date ? [`date: ${meta.date}`] : []),
    ...(meta.lang ? [`lang: ${meta.lang}`] : []),
  ];
}

function save(skeleton: string, tree: Root, report: CopyReport): string {
  const write = () => {
    const { text, notices } = savePmd(skeleton, tree);
    // Marks the writer itself leaves off, such as code with a `|` in a table.
    if (notices.some((n) => n.kind === "marks-dropped")) count(report, "mark");
    return text;
  };
  try {
    return write();
  } catch (err) {
    if (!(err instanceof PmdSaveError)) throw err;
    dropBadMarks(tree, report);
    return write();
  }
}

/** The body alone, as a container `savePmd` wrote. */
function writeBody(draft: Draft, tree: Root): PmdContainer {
  const skeleton = serializeContainer({
    header: "%PMD-0.1",
    version: "0.1",
    sections: [
      { name: "meta", marker: "%PMD:meta", lines: metaLines(draft) },
      { name: "body", marker: "%PMD:body", lines: [] },
    ],
  });
  const parsed = parseContainer(save(skeleton, tree, draft.report));
  if (!parsed.ok) throw new Error("The new file does not read back");
  return parsed.container;
}

/** The new file, or null when the document has nothing to put on a page. */
export function writeCopy(
  draft: Draft,
  pictures: readonly CopyPicture[],
  pageSize: PageSize,
): WrittenCopy | null {
  const answers = new Map<string, PictureAnswer>();
  // The same bytes under two addresses are packed once.
  const ids = new Map<string, string>();
  const packed: PmdSection[] = [];
  for (const p of pictures) {
    if ("reason" in p) {
      answers.set(p.url, p);
      continue;
    }
    if (!isPicture(p.type, p.base64)) {
      answers.set(p.url, { reason: "unreadable" });
      continue;
    }
    let id = ids.get(p.base64);
    if (!id) {
      id = `picture-${packed.length + 1}`;
      ids.set(p.base64, id);
      packed.push(assetSection(id, p.type, p.base64));
    }
    answers.set(p.url, { id });
  }
  const tree = placePictures(draft, answers);
  clearHiddenLines(tree, draft.report);
  if (isEmpty(tree)) return null;
  const container = writeBody(draft, tree);
  const { style, fonts, boxes } = starterFor(bodyText(container), pageSize);
  draft.report.boxes = boxes;
  const { sections, ...rest } = withSection(container, "style", style);
  const assets = [...fonts.map((f) => assetSection(f.id, "font/ttf", f.base64)), ...packed];
  return {
    text: serializeContainer({ ...rest, sections: [...sections, ...assets] }),
    report: draft.report,
  };
}
