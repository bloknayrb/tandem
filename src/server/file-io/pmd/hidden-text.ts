/**
 * Does a `.pmd` file hold hidden text (SPEC 4)? Only yes or no: the text
 * itself is what someone may have hidden for a program to read, so it goes into
 * no notice, log or error.
 */
import { matchEntity } from "../../../shared/pmd/entities.js";
import { holdsHiddenText, holdsInvisible } from "../../../shared/pmd/hidden.js";
import { parseBody } from "./blocks.js";
import { bodyText, getSection, parseContainer } from "./container.js";

/** The notice that a file holds hidden text, which `start` begins: "This file holds". */
export const hiddenTextNotice = (start: string): string =>
  `${start} characters that can't be seen. Programs that read the file, an AI included, can still read them. Tandem can't show the file's pages while they are there.`;

/**
 * Is there an invisible character in `source`, as written or as an entity? If
 * not, nothing read from it is hidden text, and it need not be parsed.
 */
function mayHide(source: string): boolean {
  if (holdsInvisible(source)) return true;
  for (let i = source.indexOf("&"); i !== -1; i = source.indexOf("&", i + 1)) {
    if (holdsInvisible(matchEntity(source, i)?.value ?? "")) return true;
  }
  return false;
}

/** Is there hidden text in a body or a comments section, as written or as read? */
export function readsHidden(source: string, reads?: readonly string[]): boolean {
  if (holdsHiddenText(source)) return true;
  return mayHide(source) && (reads ?? parseBody(source).reads).some(holdsHiddenText);
}

/**
 * The rule holds for the file as written, and for the body and the comments as
 * they are read (`ParseBodyResult.reads`), where `&#x200B;` is a character and
 * markup does not part two. `bodyReads`: the body's, from a parse already made.
 */
export function fileHoldsHiddenText(text: string, bodyReads?: readonly string[]): boolean {
  // A line end is visible to the rule, so one scan reads every line apart.
  if (holdsHiddenText(text)) return true;
  const parsed = parseContainer(text);
  if (!parsed.ok) return false;
  const body = bodyText(parsed.container);
  const comments = getSection(parsed.container, "comments")?.lines.join("\n") ?? "";
  return readsHidden(body, bodyReads) || readsHidden(comments);
}

/**
 * Did a save put hidden text into a file that had none? It is neither refused
 * nor taken out, since it is what the user pasted, and a file that had some
 * already said so when it was opened.
 */
export function addsHiddenText(before: string, after: string): boolean {
  return before !== after && fileHoldsHiddenText(after) && !fileHoldsHiddenText(before);
}
