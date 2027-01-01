import type { Link, Nodes, Parents, RootContent, Text } from "mdast";
import { visit } from "unist-util-visit";

/**
 * `[[logo@2x.png]]` and `[[www.example.com]]`: the name of a note or a picture, in
 * Obsidian and other note apps. To Markdown the brackets are text and what is in
 * them a bare address, so a save wrote `[[<logo@2x.png>]]`, which names no file.
 * The load and the save both make that address plain text again. Any other link,
 * a reference or a footnote in brackets is none of this module's business.
 *
 * Known limit: a name with bold, italics, code or an escaped dollar inside it is not
 * seen as one, and its address is still written `<...>`. It does not grow on a save.
 */

/** A name holds no bracket and no line end. One with `://` is a web address. */
const NAME = /\[\[([^[\]\n]+)\]\]/g;
const isName = (label: string): boolean => !/[[\]\n]|:\/\//.test(label);

/** A link GFM makes by itself of `a@b.example` or `www.b.example`, or would if it were typed bare. */
function bareAddress(node: Nodes): string | undefined {
  if (node.type !== "link" || node.title || node.children.length !== 1) return undefined;
  const [child] = node.children;
  if (child.type !== "text") return undefined;
  const { value } = child;
  const made =
    node.url === `mailto:${value}` ||
    (node.url === `http://${value}` && /^www(?:\.|$)/i.test(value)) ||
    (node.url === value && /^(?:mailto|xmpp):/i.test(value));
  // One that took a backslash in is not what the file says: the next save would add another.
  return made && !/\\(?!\|)/.test(value) ? value : undefined;
}

/**
 * Turn each bare address that starts inside a `[[name]]` into text, in place. Files
 * an earlier version damaged, and links the editor made while a name was typed or
 * pasted, come right the same way. Doing it twice changes nothing. What Claude adds to
 * an open file keeps such a link on screen until the file is read again.
 */
export function plainNames(tree: Nodes): void {
  visit(tree, (node) => {
    if (!("children" in node) || node.children.length < 3) return;
    if (!node.children.some((child) => bareAddress(child) !== undefined)) return;
    node.children = plainRuns(node.children as RootContent[]) as typeof node.children;
  });
}

function plainRuns(children: RootContent[]): RootContent[] {
  const out: RootContent[] = [];
  let run: { node: Text | Link; value: string }[] = [];
  const flush = (): void => {
    out.push(...plainRun(run));
    run = [];
  };
  for (const node of children) {
    const value = node.type === "text" ? node.value : bareAddress(node);
    if (value !== undefined) run.push({ node: node as Text | Link, value });
    else {
      flush();
      out.push(node);
    }
  }
  flush();
  return out;
}

/** `plainRuns` for texts and bare addresses with nothing between them. */
function plainRun(run: { node: Text | Link; value: string }[]): (Text | Link)[] {
  const names = [
    ...run
      .map((r) => r.value)
      .join("")
      .matchAll(NAME),
  ]
    .filter((m) => !m[1].includes("://"))
    .map((m) => ({ from: m.index, to: m.index + m[0].length }));
  const out: (Text | Link)[] = [];
  let at = 0;
  let k = 0;
  let joins = false;
  for (const { node, value } of run) {
    while (names[k] && names[k].to <= at) k++;
    const freed = node.type === "link" && names[k] !== undefined && names[k].from < at;
    const tail = out.at(-1);
    if ((freed || (joins && node.type === "text")) && tail?.type === "text") {
      out[out.length - 1] = { type: "text", value: tail.value + value };
    } else out.push(freed ? { type: "text", value } : node);
    joins = freed;
    at += value.length;
  }
  return out;
}

/**
 * `escaped`, text on its way to the file, without the backslashes that keep an
 * address in a `[[name]]` from being one: `plainNames` sees to that when the file is
 * read again, and to a note app they are part of the name. Not where the label would
 * then be a defined one, and its inner brackets a link. `restore` puts a formula back.
 */
export function freeNames(
  escaped: string,
  restore: (label: string) => string,
  isDefined: (label: string) => boolean,
): string {
  if (!escaped.includes("[[")) return escaped;
  // A pair at a time: in `\\.` the backslash is text, and `\[[` opens no name.
  return escaped.replace(
    /\[\[((?:\\[^\n[\]]|[^\\[\]\n])+)\]\]|\\[\s\S]/g,
    (match, label: string | undefined) => {
      if (label === undefined || !isName(restore(label).replaceAll("\\", ""))) return match;
      const freed = label.replace(/\\([\s\S])/g, (pair, c: string) => (/[@.:]/.test(c) ? c : pair));
      // But `www.` and `mailto:` take the word that follows as it stands, backslashes
      // too (a cell's `\|` aside, which the table has read by then), so there one stays.
      const kept = freed.replace(/\S+/g, (word) =>
        /\\[^|]|&/.test(word) ? word.replace(/www(?=\.)|(?:mailto|xmpp)(?=:)/gi, "$&\\") : word,
      );
      return isDefined(kept) ? match : `[[${kept}]]`;
    },
  );
}

/** What `<...>` can hold of an email address (CommonMark). GFM also links `a@b.example_c`. */
const IN_ANGLES =
  /^[\w.!#$%&'*+/=?^`{|}~-]+@[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)*$/i;
/** Typed bare it is found whole: its `_` all stand inside words, so none of them is emphasis. */
const GFM_EMAIL = /^(?!_|.*(?:\W_|_\W))[-.\w+]+@[-\w]+(?:\.[-\w]+)+(?<![-\d_])$/;

/**
 * How to write the link of an address that `<...>` cannot hold: written so, it came
 * back as text in angle brackets, and got another pair on every save. `"bare"` as it
 * was typed, where it will be found again and no more with it, else `"full"`.
 * `undefined` for any other link.
 */
export function looseAddress(node: Link, parent?: Parents): "bare" | "full" | undefined {
  const value = bareAddress(node);
  if (value === undefined || node.url !== `mailto:${value}` || IN_ANGLES.test(value)) {
    return undefined;
  }
  // Judged by the text beside it, not by how that is escaped, which the reader looks past.
  const siblings: readonly Nodes[] = parent?.children ?? [];
  const at = placeOf(node, siblings);
  const alone =
    !/(?:[-.\w+/@]|(?:mailto|xmpp):)$/i.test(textOf(siblings[at - 1])) &&
    !/^\.?[-\w@]/.test(textOf(siblings[at + 1]));
  return GFM_EMAIL.test(value) && alone ? "bare" : "full";
}

const places = new WeakMap<readonly Nodes[], Map<Nodes, number>>();
/** `siblings.indexOf(node)`, counted once for them all: a pasted list can hold thousands. */
function placeOf(node: Nodes, siblings: readonly Nodes[]): number {
  const known = places.get(siblings)?.get(node);
  if (known !== undefined && siblings[known] === node) return known;
  const fresh = new Map(siblings.map((sibling, i) => [sibling, i]));
  places.set(siblings, fresh);
  return fresh.get(node) ?? -1;
}

/** What a text, or an address that may be written bare too, puts beside it. */
const textOf = (node: Nodes | undefined): string =>
  node?.type === "text" ? node.value : ((node && bareAddress(node)) ?? "");
