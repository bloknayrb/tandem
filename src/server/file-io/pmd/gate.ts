/**
 * The last check of a PMD save, on the exact text about to be written.
 *
 * The body was verified by reading it back (`saveBody`), but the
 * directive-closer passes, the comment remap, the layout drop and the
 * serializer all run after that. This reads the final text once more and
 * refuses the save (`PmdSaveError`) unless:
 * - it is a container Tandem would overwrite next time (no byte-order mark,
 *   carriage return or missing `%PMD:end`), whose every section reads back
 *   as the one that was serialized;
 * - its body reads as the same blocks as the verified edit, directive closers
 *   aside (a put-back closer must not split, join or swallow a block), or,
 *   for a save already accepted as `reshaped`, the same text;
 * - it leaves no directive open to the end of the body that the disk body
 *   did not already hold open (one the file already had is carried as it is).
 */
import type { RootContent } from "mdast";
import { isCloserLine, isDirectiveOpen, parseBody } from "./blocks.js";
import { keyOf } from "./canon.js";
import { bodyText, type PmdContainer, parseContainer } from "./container.js";
import type { DiskReads } from "./disk-runs.js";
import { readBack } from "./normalize.js";
import { PmdSaveError } from "./save.js";
import { textSignature } from "./signature.js";

function isTableOpener(text: string): boolean {
  return isDirectiveOpen(text)?.name === "table";
}

/**
 * Opening lines (1-based) of directives left open at the top level, which run
 * to the end of the body. A `table` directive is one raw block with no closer
 * marker to put back, so it is carried as it is and not counted.
 */
export function openersAtTop(body: string): number[] {
  const parsed = parseBody(body);
  // Openers that are blocks of the body itself: one inside a list item or a
  // quote (indented, or after `>`) closes at its container's end instead.
  const top = new Set<number>();
  for (const b of parsed.blocks) {
    if (b.kind === "leaf" && b.marker === "open" && !isTableOpener(b.lines[0].text)) {
      top.add(b.lines[0].abs);
    }
  }
  return parsed.issues
    .filter((i) => i.code === "unclosed-directive" && top.has(i.line))
    .map((i) => i.line);
}

/**
 * The nodes with every directive closer taken out, at any depth. A quote or
 * list item that held nothing else reads back with an empty paragraph.
 */
function withoutClosers(nodes: RootContent[]): RootContent[] {
  const inside = (children: RootContent[]) => {
    const left = withoutClosers(children);
    return left.length > 0 ? left : [{ type: "paragraph", children: [] }];
  };
  return nodes
    .filter((n) => !(n.type === "html" && isCloserLine(n.value)))
    .map((n) =>
      "children" in n && (n.type === "blockquote" || n.type === "list" || n.type === "listItem")
        ? ({ ...n, children: inside(n.children as RootContent[]) } as RootContent)
        : n,
    );
}

export interface WrittenExpectation {
  /** The container that was serialized. */
  container: PmdContainer;
  diskBody: string;
  /** Disk body line → final body line. */
  lineMap: Map<number, number>;
  /** What the save verified the body against: canonical nodes of the edit. */
  verified: RootContent[];
  /** What the disk body read as (`savedReads`). */
  reads?: DiskReads;
  /** The save was accepted with the same text in a different block structure. */
  reshaped: boolean;
}

/** Does `text` read back as `container`, in a file Tandem can save into? */
export function sameSections(text: string, container: PmdContainer): boolean {
  const parsed = parseContainer(text);
  if (!parsed.ok) return false;
  const { bom, cr, unterminated } = parsed.conditions;
  if (bom || cr || unterminated) return false;
  const a = parsed.container.sections;
  const b = container.sections;
  return (
    a.length === b.length &&
    a.every(
      (s, k) =>
        s.marker === b[k].marker &&
        s.lines.length === b[k].lines.length &&
        s.lines.every((l, j) => l === b[k].lines[j]),
    )
  );
}

function sameBlocks(body: string, w: WrittenExpectation): boolean {
  const back = withoutClosers(readBack(body, w.reads));
  const verified = withoutClosers(w.verified);
  if (w.reshaped) return textSignature(back) === textSignature(verified);
  const a = back.map(keyOf);
  const b = verified.map(keyOf);
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

function noNewOpenDirective(body: string, w: WrittenExpectation): boolean {
  const carried = new Set(openersAtTop(w.diskBody).map((l) => w.lineMap.get(l)));
  return openersAtTop(body).every((l) => carried.has(l));
}

/** Refuses the save unless `text` is what the save verified (see the header). */
export function verifyWritten(text: string, w: WrittenExpectation): void {
  if (!sameSections(text, w.container)) throw new PmdSaveError();
  const body = bodyText(w.container);
  if (!sameBlocks(body, w) || !noNewOpenDirective(body, w)) throw new PmdSaveError();
}
