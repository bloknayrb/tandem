/**
 * A paragraph's leading label, kept from reading as a definition when the
 * editor's runs put `[s]:` at its start (split out of normalize.ts).
 */
import type { PhrasingContent } from "mdast";
import { matchLabel, parseDefinitions, type RefMap } from "../../../shared/pmd/refs.js";
import { endsWithShortcut } from "./disk-runs.js";

/**
 * A paragraph whose first line would read as a definition, from a raw run
 * `[s]:…` or `[s]` then a `:` run, has the label written `[s][]`, which
 * reads the same and defines nothing (both may apply to a run the editor
 * merged). Run on the trimmed children, so the first node is the one written
 * first.
 */
export function breakLeadingLabel(nodes: PhrasingContent[], maps: RefMap[]): PhrasingContent[] {
  const [first, next] = nodes;
  if (first?.type !== "html" || !firstLineDefines(nodes)) return nodes;
  const value = labelBreak(first.value);
  const collapse =
    next?.type === "html" && next.value.startsWith(":") && endsWithShortcut(first, maps);
  if (value === first.value && !collapse) return nodes;
  return [{ type: "html", value: collapse ? `${value}[]` : value }, ...nodes.slice(1)];
}

/** `[s]:…` as `[s][]:…`, so a leading label is no definition's. */
function labelBreak(value: string): string {
  const label = matchLabel(value, 0);
  return label > 0 && value[label] === ":"
    ? `${value.slice(0, label)}[]${value.slice(label)}`
    : value;
}

/**
 * Roughly the source a node is written as, for `firstLineDefines`: a break
 * ends the line, and a mark or link is written with its delimiters, so a
 * destination it follows does not look ended early.
 */
function roughSource(n: PhrasingContent): string {
  if ("value" in n) return n.value;
  const inner = "children" in n ? (n.children as PhrasingContent[]).map(roughSource).join("") : "";
  switch (n.type) {
    case "break":
      return "\n";
    case "emphasis":
      return `*${inner}*`;
    case "strong":
      return `**${inner}**`;
    case "delete":
      return `~~${inner}~~`;
    case "link":
      return `[${inner}](${n.url})`;
    case "image":
      return `![${n.alt ?? ""}](${n.url})`;
    default:
      return inner;
  }
}

/** Does a paragraph of these nodes start with a line that reads as a definition? */
function firstLineDefines(out: PhrasingContent[]): boolean {
  const line = out.map(roughSource).join("");
  return parseDefinitions(line.split("\n")[0]).defs.length > 0;
}
