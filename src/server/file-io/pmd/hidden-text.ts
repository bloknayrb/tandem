/**
 * Does a `.pmd` file hold hidden text (SPEC 4)? Only yes or no: the text
 * itself is what someone may have hidden for a program to read, so it goes into
 * no notice, log or error.
 */
import { matchEntity } from "../../../shared/pmd/entities.js";
import { holdsControl, holdsHiddenText, holdsInvisible } from "../../../shared/pmd/hidden.js";
import { toLf } from "../line-endings.js";
import { parseBody } from "./blocks.js";
import { bodyText, getSection, parseContainer } from "./container.js";

/** The notice that a file holds hidden text, which `start` begins: "This file holds". */
export const hiddenTextNotice = (start: string): string =>
  `${start} characters that can't be seen. Programs that read the file, an AI included, can still read them. Tandem can't show the file's pages while they are there.`;

const unseen = (s: string): boolean => holdsInvisible(s) || holdsControl(s);

/**
 * Is there an invisible or a control character in `source`, as written or as an
 * entity? If not, nothing read from it is hidden text, and it need not be parsed.
 */
export function mayHide(source: string): boolean {
  if (unseen(toLf(source))) return true;
  for (let i = source.indexOf("&"); i !== -1; i = source.indexOf("&", i + 1)) {
    if (unseen(matchEntity(source, i)?.value ?? "")) return true;
  }
  return false;
}

/** Is there hidden text in a body or a comments section, as written or as read? */
export function readsHidden(source: string, reads?: readonly string[]): boolean {
  if (holdsHiddenText(source)) return true;
  if (!mayHide(source)) return false;
  // Once each: a definition's target is there for every use, and can be as long as the file.
  return [...new Set(reads ?? parseBody(source).reads)].some(holdsHiddenText);
}

/**
 * The rule holds for the file as written, and for the body and the comments as
 * they are read (`ParseBodyResult.reads`), where `&#x200B;` is a character and
 * markup does not part two. `bodyReads`: the body's, from a parse already made.
 */
export function fileHoldsHiddenText(source: string, bodyReads?: readonly string[]): boolean {
  // A carriage return in the file has a notice of its own (`PmdConditions`), and
  // one that ends no line is in what was read, which is then read again without it.
  const text = toLf(source);
  const reads = text === source ? bodyReads : undefined;
  // A line end is visible to the rule, so one scan reads every line apart.
  if (holdsHiddenText(text)) return true;
  const parsed = parseContainer(text);
  if (!parsed.ok) return false;
  const body = bodyText(parsed.container);
  const comments = getSection(parsed.container, "comments")?.lines.join("\n") ?? "";
  return readsHidden(body, reads) || readsHidden(comments);
}
