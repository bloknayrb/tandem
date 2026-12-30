/**
 * Links to headings (`[x](#some-heading)`). In Markdown a heading's address is
 * its text, worked out by whatever shows the page; in a `.pmd` it is an id
 * written on the heading, and a link to an id that isn't there leaves the file
 * without pages. So a heading that is linked to gets an id, in the letters ids
 * allow (SPEC 3.2: ASCII), and the link is pointed at it.
 *
 * Addresses are GitHub's: the text in lower case, without punctuation, a
 * hyphen for each space, and `-1`, `-2` on a repeat.
 */
import type { Heading, Nodes, Root } from "mdast";

const DROPPED = /[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu;

/** The text of a node as GitHub's addresses read it: code included, pictures and HTML not. */
export function plainText(node: Nodes): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  if (node.type === "break") return " ";
  return "children" in node ? node.children.map(plainText).join("") : "";
}

export function headingsOf(root: Root): Heading[] {
  const out: Heading[] = [];
  const visit = (node: Nodes) => {
    if (node.type === "heading") out.push(node);
    else if ("children" in node) for (const c of node.children) visit(c);
  };
  visit(root);
  return out;
}

export class HeadingLinks {
  #bySlug = new Map<string, Heading>();
  #ids = new Map<Heading, string>();
  #taken = new Set<string>();
  /** The number to try next for an id already taken. */
  #next = new Map<string, number>();

  constructor(root: Root) {
    const repeats = new Map<string, number>();
    for (const h of headingsOf(root)) {
      const base = plainText(h).trim().toLowerCase().replace(DROPPED, "").replace(/ /g, "-");
      let slug = base;
      let n = repeats.get(base) ?? 0;
      // "Foo", "Foo 1", "Foo": the third is `foo-2`, as `foo-1` is taken.
      while (this.#bySlug.has(slug)) slug = `${base}-${++n}`;
      repeats.set(base, n);
      if (slug !== "") this.#bySlug.set(slug, h);
    }
  }

  /** The id of the heading `fragment` (without its `#`) names, making one; null when none does. */
  idFor(fragment: string): string | null {
    let name = fragment;
    try {
      name = decodeURIComponent(fragment);
    } catch {
      // Not percent-encoded text: it is looked up as it stands.
    }
    const heading = this.#bySlug.get(name) ?? this.#bySlug.get(name.toLowerCase());
    if (!heading) return null;
    const had = this.#ids.get(heading);
    if (had) return had;
    const ascii = name
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    const base = (/^[a-z]/.test(ascii) ? ascii : `section-${ascii}`)
      .slice(0, 80)
      .replace(/-+$/, "");
    let id = base;
    let n = this.#next.get(base) ?? 2;
    while (this.#taken.has(id)) id = `${base}-${n++}`;
    this.#next.set(base, n);
    this.#taken.add(id);
    this.#ids.set(heading, id);
    return id;
  }

  /** The id a heading was given, if a link asked for one. */
  givenTo(heading: Heading): string | undefined {
    return this.#ids.get(heading);
  }
}
